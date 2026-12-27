/**
 * The contract-event index. Each pass reads the credit-account contracts' events from Stellar RPC
 * since the last checkpoint, stores each event once, turns intent events into receipts (so a step
 * signed outside the app shows in the receipts list), and wakes the treasury agent of the account
 * so it acts on a confirmed funding, settlement, close or grant change without waiting for its
 * interval. It signs nothing and changes no chain state. The chain is still read live for every
 * decision; the index only records and wakes.
 */
import { rpc, scValToNative, type xdr } from "@stellar/stellar-sdk";
import type { CreditService } from "./service";
import type { AccountRow } from "./store";

/** RPC filters take five contracts each, and five filters per request. */
const PER_FILTER = 5;
const PER_REQUEST = 25;
/** A first pass, or one after a long outage, looks back this far; older events are past retention anyway. */
const LOOKBACK = 2_000;
const MAX_SPAN = 5_000;
const SCOPE = "credit-accounts";

const RECEIPT: Record<string, (d: any) => string | null> = {
  intent_opened: () => "open",
  intent_funded: (d) => (d.deposited ? "deposit" : "reserve"),
  intent_settled: () => "settle",
  intent_closed: (d) => {
    const state = Array.isArray(d.state) ? d.state[0] : d.state;
    return state === "Canceled" ? "cancel" : "release";
  },
};
/** Events that can change what the agent should do next. */
const WAKES = new Set(["intent_opened", "intent_funded", "intent_settled", "intent_closed", "grant_changed", "policy_changed", "deposit", "withdrawal"]);

export interface DecodedEvent { id: string; contract: string; ledger: number; txHash: string; name: string; intentId: bigint | null; data: any }

/** Name from the first topic, intent id from the second when the event is about an intent. */
export function decodeEvent(e: { id: string; ledger: number; txHash: string; contractId?: { contractId(): string } | string; topic: xdr.ScVal[]; value: xdr.ScVal }): DecodedEvent | null {
  const contract = typeof e.contractId === "string" ? e.contractId : e.contractId?.contractId();
  if (!contract || !e.topic.length) return null;
  const name = String(scValToNative(e.topic[0]!));
  const intentId = name.startsWith("intent_") && e.topic[1] ? BigInt(scValToNative(e.topic[1])) : null;
  let data: any = null;
  try { data = scValToNative(e.value); } catch { data = null; }
  return { id: e.id, contract, ledger: e.ledger, txHash: e.txHash, name, intentId, data };
}

export function createIndexer(svc: CreditService) {
  const { store, env } = svc;
  const server = svc.chain.server as rpc.Server;

  async function record(a: AccountRow, ev: DecodedEvent) {
    if (!(await store.addChainEvent({ env, ...ev }))) return { fresh: false, receipt: false };
    let receipt = false;
    const kind = RECEIPT[ev.name]?.(ev.data ?? {});
    if (kind && ev.intentId !== null) {
      const row = await store.intentByChainId(a.id, ev.intentId);
      if (row) {
        const amount = ev.name === "intent_closed" ? ev.data?.released : ev.name === "intent_opened" ? ev.data?.target : ev.data?.amount;
        const by = ev.name === "intent_settled" ? (ev.data?.settled_by === a.owner ? "owner" : "delegate") : "chain";
        // Funding observed while a plan is approved counts against that plan, so its hold shrinks once, not twice.
        const plan = kind === "reserve" || kind === "deposit" ? await store.latestPlan(row.id) : null;
        const r = await store.addReceipt({ intentRow: row.id, kind, txHash: ev.txHash, amount: amount === undefined || amount === null ? null : BigInt(amount), ledger: ev.ledger, by, planId: plan?.status === "approved" ? plan.id : null });
        receipt = (r.rowCount ?? 0) > 0;
      }
    }
    return { fresh: true, receipt };
  }

  /** One pass over every account contract on this network. Returns what it saw. */
  async function pass() {
    const accounts = await store.accountsIn(env);
    const byContract = new Map(accounts.map((a) => [a.contract, a]));
    const latest = (await server.getLatestLedger()).sequence;
    const from = Math.max((await store.cursor(env, SCOPE)) ?? latest - LOOKBACK, latest - MAX_SPAN) + 1;
    const out = { from, to: latest, events: 0, receipts: 0, woke: 0 };
    if (!accounts.length || from > latest) { await store.setCursor(env, SCOPE, latest); return out; }
    const wake = new Map<string, string>();
    const contracts = [...byContract.keys()];
    for (let i = 0; i < contracts.length; i += PER_REQUEST) {
      const group = contracts.slice(i, i + PER_REQUEST);
      const filters = Array.from({ length: Math.ceil(group.length / PER_FILTER) }, (_, j) => ({ type: "contract" as const, contractIds: group.slice(j * PER_FILTER, (j + 1) * PER_FILTER) }));
      let page = await server.getEvents({ filters, startLedger: from, endLedger: latest + 1, limit: 200 });
      for (;;) {
        for (const raw of page.events) {
          const ev = decodeEvent(raw as any);
          const a = ev && byContract.get(ev.contract);
          if (!ev || !a) continue;
          const r = await record(a, ev);
          if (!r.fresh) continue;
          out.events++; if (r.receipt) out.receipts++;
          if (WAKES.has(ev.name)) wake.set(a.id, `chain:${ev.name}`);
        }
        if (page.events.length < 200) break;
        page = await server.getEvents({ filters, cursor: page.cursor, limit: 200 });
      }
    }
    for (const [accountId, reason] of wake) { await store.wakeAgent(accountId, reason); out.woke++; }
    // Only after every event up to `latest` is stored: a crash before this re-reads them, and storage dedupes.
    await store.setCursor(env, SCOPE, latest);
    return out;
  }

  return { pass };
}
