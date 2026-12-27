/**
 * The risk monitor: deterministic, independent of any model. For one owner it reads every linked
 * source (credit accounts and grants on Soroban, XOXNO positions, the Base Morpho loan, CCTP
 * transfers), turns what it sees into findings with a next step, and persists them. Each source is
 * read on its own; a failed read becomes a DATA_STALE finding and never reads as zero or "no risk".
 *
 * Recovery here is limited to steps that cannot move money or repeat a payment:
 *   - a payment claim with no hash (the signer stopped before signing) goes back to the owner;
 *   - a submitted or unknown payment is settled from chain;
 *   - a grant the chain shows revoked is marked revoked so the signer cannot use it;
 *   - an intent's mirror takes its terminal state from chain, and a settlement that never landed is
 *     handed back as open (the contract settles each intent at most once either way).
 * It never borrows, repays, sells collateral, signs for the owner or retries a payment.
 */
import { fromRaw } from "./index";
import type { CreditService } from "./service";
import type { FindingRow, PaymentRow } from "./store";
import type { Alert } from "../../risk/src/alerts";
import { ltvBps, xoxnoAlerts, xoxnoStress } from "../../risk/src/xoxno";

export type Finding = FindingRow;
type Severity = Finding["severity"];
export interface SourceStatus { kind: string; scope: string | null; label: string; ok: boolean; error?: string; observedAt: string }
export interface Recovered { kind: "payment" | "grant" | "intent"; id: string; account: string; from: string; to: string; reason: string }

/** Minimal XOXNO surface the monitor reads (see packages/lending/src/xoxno.ts). */
export interface XoxnoReader {
  market(): Promise<{ ledger: number; xlmConfig: { liquidationBps: number }; xlmPrice: PriceOk; usdcPrice: PriceOk }>;
  accounts(owner: string): Promise<{ id: string; collateralXlm: bigint; debtUsdc: bigint; collateralUsdWad: bigint; debtUsdWad: bigint; healthWad: bigint | null; liquidatable: boolean }[]>;
}
type PriceOk = { valid: boolean; stale: boolean; deviation: boolean };
export interface TransferLite { id: string; direction: string; state: string; error: string | null; updatedAt: Date | string; amount: string | null }

export interface MonitorDeps {
  svc: CreditService;
  xoxno?: XoxnoReader;
  /** Equora's cap on debt / collateral value, bps. */
  appLtvBps: bigint;
  /** The Base Morpho loan's rule-based alerts, when the owner has a Base address. */
  morpho?: (base: string) => Promise<{ label: string; alerts: Alert[] }>;
  transfers?: (owner: { stellar: string; base: string }) => Promise<TransferLite[]>;
  now?: () => number;
}

/** An open intent this close to its deadline and not funded is flagged as a shortage. */
export const INTENT_DUE_MS = 2 * 3_600_000;

/** A claim older than this with no hash is treated as an interrupted signer. */
export const SIGNING_STALE_SECS = 120;
const SLOW_TRANSFER_MS = 30 * 60_000;
const DAY_MS = 86_400_000;
const err = (e: unknown) => (e as Error).message.split("\n")[0]!.slice(0, 160);

export function createMonitor(d: MonitorDeps) {
  const { svc } = d;
  const { store, chain, env } = svc;
  const now = d.now ?? Date.now;

  async function scan(owner: { stellar: string; base?: string | null }, opts: { by: "worker" | "owner"; recover?: boolean }) {
    const started = now();
    const findings: Finding[] = [];
    const sources: SourceStatus[] = [];
    const checked: string[] = [];
    const recovered: Recovered[] = [];
    const positions: { kind: "xoxno"; id: string; collateralXlm: string; debtUsdc: string; healthWad: string | null; ltvBps: string | null; stress: { dropBps: string; healthWad: string | null; liquidatable: boolean; repayToSurvive: string }[] }[] = [];
    const at = () => new Date(now()).toISOString();
    const add = (kind: string, scope: string, code: string, item: string | null, severity: Severity, title: string, detail: string, label: string, action: Finding["action"] = null) =>
      findings.push({ key: [kind, scope, code, ...(item ? [item] : [])].join(":"), severity, code, title, detail, source: { kind, id: item ?? scope, label }, action });
    const stale = (kind: string, scope: string, label: string, e: unknown) => {
      sources.push({ kind, scope: scope === "read" ? null : scope, label, ok: false, error: err(e), observedAt: at() });
      add(kind, scope, "read-failed", null, "caution", `Could not read ${label}`,
        `Nothing is assumed from it (${err(e)}). New borrowing from it is blocked until it reads again; repaying and withdrawing your own funds stay open.`, label);
    };

    // ----- Credit accounts, grants and payments on Soroban -----
    for (const a of await store.accounts(env, owner.stellar)) {
      const label = `credit account "${a.name}"`;
      try {
        const [v, grants, payments] = await Promise.all([chain.account(a.contract), store.grants(a.id), store.payments(a.id, 50)]);
        const scope = a.id;
        if (v.policy.paused) add("credit", scope, "paused", null, "info", `"${a.name}" is paused`,
          "Agents cannot pay from it. You can still withdraw, revoke grants or unpause.", label, { kind: "open", label: "Open the account", target: a.id });

        for (const g of grants.filter((x) => x.status === "active" && x.grantId !== null)) {
          const cg = await chain.grant(a.contract, g.grantId!);
          if (!cg) {
            add("credit", scope, "grant-missing", g.id, "caution", `Grant "${g.label}" not found on chain`,
              "The contract does not return it, so Equora treats it as unusable. Nothing can be paid with it.", label);
          } else if (cg.status === "Revoked") {
            if (opts.recover && (await store.markGrantRevoked(g.id))) recovered.push({ kind: "grant", id: g.id, account: a.id, from: "active", to: "revoked", reason: "REVOKED_ON_CHAIN" });
            add("credit", scope, "grant-revoked-on-chain", g.id, "info", `Grant "${g.label}" was revoked outside the app`,
              "The contract shows it revoked, so its key is no longer used. Payments with it are refused by the contract either way.", label);
          } else if (cg.ledgerTime >= cg.terms.validUntil) {
            add("credit", scope, "grant-expired", g.id, "info", `Grant "${g.label}" has expired`,
              "The contract refuses its payments now. Revoke it to tidy up, or give the agent a new grant.", label, { kind: "revoke", label: "Revoke", target: g.id });
          } else if (Number(cg.terms.validUntil - cg.ledgerTime) * 1000 < DAY_MS) {
            add("credit", scope, "grant-expiring", g.id, "info", `Grant "${g.label}" expires within a day`,
              "After that the contract refuses its payments. Create a new grant if the agent still needs one.", label);
          }
        }

        for (const p0 of payments) {
          let p: PaymentRow = p0;
          const amount = `${fromRaw(p.amount)} USDC`;
          const age = now() - new Date(p.updatedAt).getTime();
          if (p.status === "signing" && !p.txHash && age > SIGNING_STALE_SECS * 1000) {
            const released = opts.recover ? await store.releaseSigning(p.id, SIGNING_STALE_SECS) : null;
            if (released) { recovered.push({ kind: "payment", id: p.id, account: a.id, from: "signing", to: released.status, reason: "SIGNER_INTERRUPTED" }); p = released; }
            else add("credit", scope, "payment-interrupted", p.id, "caution", `Payment of ${amount} stopped before signing`,
              "Nothing was sent. It will be handed back to you to approve again.", label);
          }
          if (["submitted", "unknown"].includes(p.status) && opts.recover) {
            const settled = await svc.reconcile(a.id, p, 1);
            if (settled && settled.status !== p.status) { recovered.push({ kind: "payment", id: p.id, account: a.id, from: p.status, to: settled.status, reason: settled.reason ?? "SETTLED_FROM_CHAIN" }); p = settled; }
          }
          if (["submitted", "unknown"].includes(p.status)) {
            const old = now() - new Date(p.updatedAt).getTime() > 12 * 3_600_000;
            add("credit", scope, "payment-unsettled", p.id, old ? "danger" : "caution", `Payment of ${amount} is not settled`,
              old ? `Its transaction ${p.txHash} is past the RPC's history. Check it on the explorer before doing anything else; do not pay it again.`
                : "It was sent; Equora is waiting for the network to confirm it. Do not pay it again.", label,
              { kind: "reconcile", label: "Check again", target: p.id });
          }
          if (p.status === "awaiting_owner") add("credit", scope, "approval-waiting", p.id, "info", `Payment of ${amount} waits for your approval`,
            p.reason === "SIGNER_INTERRUPTED" ? "The signer stopped before sending it, so nothing moved. Approve to send it once, or decline." : "Approve to send it, or decline.", label,
            { kind: "approve_payment", label: "Approve", target: `${a.id}/${p.id}` });
          if (p.status === "needs_funds") {
            const prop = await store.latestProposal(p.id);
            if (prop?.status === "funded") add("credit", scope, "funded-not-paid", p.id, "caution", `Funds arrived for a ${amount} payment that has not been sent`,
              "The top-up is in the account. Approve the payment to send it after a fresh check, or decline it and withdraw.", label,
              { kind: "approve_payment", label: "Approve", target: `${a.id}/${p.id}` });
            else add("credit", scope, "needs-funds", p.id, "info", `A ${amount} payment is short of funds`,
              prop?.status === "open" && Date.parse(prop.expiresAt) <= now() ? "Its funding quotes expired. Reopen them for fresh figures." : "Review the ways to cover it. Nothing is borrowed unless you sign.", label,
              { kind: "fund_payment", label: "Fund it", target: `${a.id}/${p.id}` });
          }
        }
        // Liquidity intents: shortages against upcoming deadlines, funded ones waiting, ones to release.
        if (v.intents) for (const row of (await store.intents(a.id, 50)).filter((x) => ["open", "settling", "unknown"].includes(x.status) && x.intentId)) {
          let i = row;
          if (opts.recover) {
            const fresh = await svc.intents.get(owner.stellar, a.id, row.id);
            if (fresh.status !== row.status) recovered.push({ kind: "intent", id: row.id, account: a.id, from: row.status, to: fresh.status, reason: fresh.reason ?? "SYNCED_FROM_CHAIN" });
            i = (await store.intent(a.id, row.id))!;
          }
          const c = await chain.intent(a.contract, BigInt(i.intentId!));
          if (!c || c.state !== "Open") continue;
          const what = `${fromRaw(c.target)} USDC intent${i.purpose ? ` for ${i.purpose}` : ""}`;
          const due = Number(c.expiresAt - c.ledgerTime) * 1000;
          const goTo = { kind: "open", label: "Open Liquidity intents", href: "#intents" };
          if (c.ledgerTime >= c.expiresAt || ["GRANT_REVOKED", "STALE_POLICY", "GRANT_EXPIRED"].includes(c.blocker)) {
            add("credit", scope, "intent-releasable", i.id, c.reserved > 0n ? "caution" : "info", `A ${what} can no longer settle`,
              `${c.ledgerTime >= c.expiresAt ? "Its deadline passed" : `Its ${c.blocker === "GRANT_REVOKED" ? "grant was revoked" : c.blocker === "GRANT_EXPIRED" ? "grant expired" : "grant or account rules changed"}`}. ${c.reserved > 0n ? `${fromRaw(c.reserved)} USDC stays reserved until you release it.` : "Release or cancel it to tidy up."} Nothing is paid.`, label,
              { ...goTo, label: "Release it" });
          } else if (c.reserved < c.target) {
            const short = `${fromRaw(c.target - c.reserved)} USDC`;
            add("credit", scope, "intent-short", i.id, due < INTENT_DUE_MS ? "caution" : "info", `A ${what} is ${short} short`,
              `${fromRaw(c.reserved)} of ${fromRaw(c.target)} is reserved; the deadline is in ${Math.max(1, Math.round(due / 60_000))} minutes. Plan its funding: cash, your wallet, or one loan you approve. Nothing is borrowed unless you sign.`, label,
              { ...goTo, label: "Plan funding" });
          } else if (c.blocker === "OK") {
            add("credit", scope, "intent-ready", i.id, "info", `A ${what} is funded and ready to settle`,
              c.grantId !== null ? "Its grant's key can settle it now with no owner signature, or you can cancel it." : "Settle it with your signature, or cancel it.", label, { ...goTo, label: "Settle it" });
          } else {
            add("credit", scope, "intent-blocked", i.id, "caution", `A funded ${what} cannot settle`,
              `The contract would refuse it now (${c.blocker.toLowerCase().replaceAll("_", " ")}). Fix that, or cancel it to free its cash.`, label, goTo);
          }
        }

        checked.push(`credit:${a.id}`);
        sources.push({ kind: "credit", scope: a.id, label, ok: true, observedAt: at() });
      } catch (e) { stale("credit", a.id, label, e); }
    }

    // ----- XOXNO positions on Stellar -----
    if (d.xoxno) {
      try {
        const [m, list] = await Promise.all([d.xoxno.market(), d.xoxno.accounts(owner.stellar)]);
        const wallet = await chain.usdcBalance(owner.stellar).catch(() => null);
        const ok = (p: PriceOk) => p.valid && !p.stale && !p.deviation;
        const ctx = { liquidationBps: BigInt(m.xlmConfig.liquidationBps), appLtvBps: d.appLtvBps, priceOk: ok(m.xlmPrice) && ok(m.usdcPrice), walletUsdc: wallet };
        for (const x of list.filter((p) => p.collateralXlm > 0n || p.debtUsdc > 0n)) {
          const label = `XOXNO account ${x.id}`;
          const pos = { ...x };
          for (const a of xoxnoAlerts(pos, ctx)) {
            const action: Finding["action"] = ["liquidatable", "near-liquidation", "over-cap"].includes(a.code) ? { kind: "xoxno_repay", label: "Repay all", target: x.id }
              : a.code === "idle-collateral" ? { kind: "xoxno_withdraw", label: "Withdraw all XLM", target: x.id } : null;
            add("xoxno", x.id, a.code, null, a.severity, a.title, a.detail, label, action);
          }
          positions.push({
            kind: "xoxno", id: x.id, collateralXlm: x.collateralXlm.toString(), debtUsdc: x.debtUsdc.toString(), healthWad: x.healthWad?.toString() ?? null,
            ltvBps: ltvBps(pos)?.toString() ?? null,
            stress: x.debtUsdc === 0n ? [] : xoxnoStress(pos, ctx).map((s) => ({ dropBps: s.dropBps.toString(), healthWad: s.healthWad?.toString() ?? null, liquidatable: s.liquidatable, repayToSurvive: s.repayToSurvive.toString() })),
          });
        }
        checked.push("xoxno");
        sources.push({ kind: "xoxno", scope: null, label: `XOXNO on Stellar ${env}, ledger ${m.ledger}`, ok: true, observedAt: at() });
      } catch (e) { stale("xoxno", "read", `XOXNO on Stellar ${env}`, e); }
    }

    // ----- Base Morpho loan -----
    if (d.morpho && owner.base) {
      try {
        const r = await d.morpho(owner.base);
        for (const a of r.alerts) add("morpho", "base", a.code, null, a.severity, a.title, a.detail, r.label,
          ["liquidatable", "near-liquidation", "over-cap"].includes(a.code) ? { kind: "open", label: "Open the Base page", href: "/dashboard" } : null);
        checked.push("morpho");
        sources.push({ kind: "morpho", scope: null, label: r.label, ok: true, observedAt: at() });
      } catch (e) { stale("morpho", "read", "the Base Morpho loan", e); }
    }

    // ----- CCTP transfers -----
    if (d.transfers && owner.base) {
      try {
        for (const t of await d.transfers({ stellar: owner.stellar, base: owner.base })) {
          const age = now() - new Date(t.updatedAt).getTime();
          const label = `transfer ${t.id.slice(0, 8)}`;
          const open = { kind: "open", label: "Open Transfers", href: "/transfers" };
          if (t.state === "BLOCKED" && age < 7 * DAY_MS) add("bridge", t.id, "blocked", null, "danger", "A bridge transfer needs recovery",
            `It stopped at ${t.state}${t.error ? ` (${t.error})` : ""}. The burned USDC is still claimable with its attestation: open it and use Receive USDC. Do not burn again.`, label, open);
          else if (!["COMPLETE", "BURN_FAILED", "BLOCKED"].includes(t.state) && age > SLOW_TRANSFER_MS) add("bridge", t.id, "slow", null, "caution", "A bridge transfer is taking longer than usual",
            `It has been at ${t.state} for ${Math.round(age / 60_000)} minutes${t.error ? ` (last error: ${t.error})` : ""}. The worker keeps retrying; once it is attested you can also use Receive USDC yourself. Do not burn again.`, label, open);
        }
        checked.push("bridge");
        sources.push({ kind: "bridge", scope: null, label: "CCTP transfers", ok: true, observedAt: at() });
      } catch (e) { stale("bridge", "read", "CCTP transfers", e); }
    }

    await store.saveFindings(env, owner.stellar, findings, checked);
    await store.addMonitorRun({ env, owner: owner.stellar, by: opts.by, sources, findings: findings.length, recovered, ms: now() - started });
    return { env, owner: owner.stellar, checkedAt: new Date(started).toISOString(), sources, positions, recovered, findings: await store.findings(env, owner.stellar) };
  }

  return {
    scan,
    /** The worker's pass: every owner on this network with a credit account or a verified wallet pair. */
    async sweep(log: (line: string) => void = console.log) {
      for (const owner of await store.owners(env)) {
        try {
          // The Base wallet this owner proved at sign-in, so the Base loan and transfers are watched too.
          const r = await scan({ stellar: owner, base: await store.linkedBase(env, owner) }, { by: "worker", recover: true });
          const open = r.findings.filter((f) => !f.resolvedAt);
          log(`monitor ${owner.slice(0, 6)}…: ${open.length} open (${open.filter((f) => f.severity === "danger").length} danger), ${r.recovered.length} recovered, ${r.sources.filter((s) => !s.ok).length} failed reads`);
        } catch (e) { log(`monitor ${owner.slice(0, 6)}…: ${err(e)}`); }
      }
    },
  };
}
export type Monitor = ReturnType<typeof createMonitor>;
export type Report = Awaited<ReturnType<Monitor["scan"]>>;
