import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";

export type CreditEnv = "testnet" | "mainnet";
export interface AccountRow { id: string; env: CreditEnv; owner: string; contract: string; name: string; deployTx: string; createdAt: string }
export interface GrantRow {
  id: string; accountId: string; label: string; delegate: string; status: "pending" | "active" | "revoked";
  grantId: number | null; createTx: string | null; revokeTx: string | null; createdAt: string;
}
export interface ProposalRow {
  id: string; accountId: string; paymentId: string; shortfall: string; routes: unknown[]; status: "open" | "funded" | "declined" | "expired";
  chosen: string | null; fundTx: string | null; expiresAt: string; createdAt: string;
}
export interface PaymentRow {
  id: string; accountId: string; grantRow: string; idempotencyKey: string; requestedBy: "owner" | "agent";
  recipient: string; amount: string; memo: string | null; status: string; reason: string | null;
  txHash: string | null; sequence: string | null; ledger: number | null; createdAt: string; updatedAt: string;
}

export interface IntentRow {
  id: string; accountId: string; grantRow: string | null; idempotencyKey: string; requestedBy: "owner" | "agent";
  recipient: string; amount: string; purpose: string | null; digest: string; expiresAt: string; intentId: string | null;
  status: "draft" | "open" | "settling" | "settled" | "canceled" | "released" | "unknown" | "abandoned"; reason: string | null;
  openTx: string | null; settleTx: string | null; closeTx: string | null; createdAt: string; updatedAt: string;
}
export interface ReceiptRow { kind: string; txHash: string; amount: string | null; ledger: number | null; by: string; planId: string | null; at: string }
export interface PlanRow {
  id: string; intentRow: string; revision: number; hash: string; quote: any; status: "quoted" | "approved" | "completed" | "superseded" | "declined";
  chosen: string | null; expiresAt: string; approvedAt: string | null; createdAt: string;
}

/**
 * A risk finding as stored. `key` is "<kind>:<scope>:<code>[:<item>]". A successful read of a whole
 * kind ("xoxno") or one scope ("credit:<account id>") clears that part's findings it no longer reports.
 */
export interface FindingRow {
  key: string; severity: "danger" | "caution" | "info"; code: string; title: string; detail: string;
  source: { kind: string; id: string; label: string }; action: { kind: string; label: string; target?: string; href?: string } | null;
}

const account = (r: any): AccountRow => ({ id: r.id, env: r.env, owner: r.owner, contract: r.contract, name: r.name, deployTx: r.deploy_tx, createdAt: r.created_at });
const grant = (r: any): GrantRow => ({
  id: r.id, accountId: r.account_id, label: r.label, delegate: r.delegate, status: r.status, grantId: r.grant_id,
  createTx: r.create_tx, revokeTx: r.revoke_tx, createdAt: r.created_at,
});
const payment = (r: any): PaymentRow => ({
  id: r.id, accountId: r.account_id, grantRow: r.grant_row, idempotencyKey: r.idempotency_key, requestedBy: r.requested_by,
  recipient: r.recipient, amount: String(r.amount), memo: r.memo, status: r.status, reason: r.reason, txHash: r.tx_hash,
  sequence: r.sequence === null ? null : String(r.sequence), ledger: r.ledger, createdAt: r.created_at, updatedAt: r.updated_at,
});

const proposal = (r: any): ProposalRow => ({
  id: r.id, accountId: r.account_id, paymentId: r.payment_id, shortfall: String(r.shortfall), routes: r.routes, status: r.status,
  chosen: r.chosen, fundTx: r.fund_tx, expiresAt: new Date(r.expires_at).toISOString(), createdAt: r.created_at,
});

const intent = (r: any): IntentRow => ({
  id: r.id, accountId: r.account_id, grantRow: r.grant_row, idempotencyKey: r.idempotency_key, requestedBy: r.requested_by,
  recipient: r.recipient, amount: String(r.amount), purpose: r.purpose, digest: r.digest, expiresAt: String(r.expires_at),
  intentId: r.intent_id === null ? null : String(r.intent_id), status: r.status, reason: r.reason, openTx: r.open_tx,
  settleTx: r.settle_tx, closeTx: r.close_tx, createdAt: r.created_at, updatedAt: r.updated_at,
});
const receipt = (r: any): ReceiptRow => ({
  kind: r.kind, txHash: r.tx_hash, amount: r.amount === null ? null : String(r.amount), ledger: r.ledger, by: r.by, planId: r.plan_id,
  at: new Date(r.at).toISOString(),
});
const plan = (r: any): PlanRow => ({
  id: r.id, intentRow: r.intent_row, revision: r.revision, hash: r.hash, quote: r.quote, status: r.status, chosen: r.chosen,
  expiresAt: new Date(r.expires_at).toISOString(), approvedAt: r.approved_at ? new Date(r.approved_at).toISOString() : null, createdAt: r.created_at,
});


export interface AgentPolicyRow { id: string; accountId: string; revision: number; policy: any; message: string; status: "draft" | "active" | "superseded"; createdAt: string; approvedAt: string | null }
export interface ObligationRow {
  id: string; accountId: string; grantRow: string; label: string; recipient: string; amount: string; firstDueAt: string;
  intervalDays: number | null; maxOccurrences: number; leadMinutes: number; graceMinutes: number; message: string;
  /** The amount is a cap; each occurrence carries its own signed amount. */
  variable: boolean;
  status: "draft" | "active" | "paused" | "ended"; createdAt: string; approvedAt: string | null;
}
export interface OccurrenceRow {
  id: string; obligationId: string; seq: number; dueAt: string; key: string; intentRow: string | null;
  status: "scheduled" | "open" | "settled" | "closed" | "blocked" | "skipped"; reason: string | null; updatedAt: string;
  /** A variable bill's owner-signed amount for this occurrence; null until signed, and for fixed bills. */
  amount: string | null; amountSetAt: string | null;
}
export interface AgentStateRow { accountId: string; enabled: boolean; nextRunAt: string | null; wakeReason: string | null; lastRunAt: string | null; lastOutcome: string | null; leaseHolder: string | null; leaseExpiresAt: string | null }
export interface TreasuryRunRow { id: string; accountId: string; trigger: string; outcome: string | null; snapshot: any; steps: any[]; startedAt: string; finishedAt: string | null; ms: number | null }
export interface AlertRow { id: string; accountId: string; key: string; kind: string; severity: "info" | "warning" | "danger"; title: string; detail: string; firstAt: string; lastAt: string; seen: number; resolvedAt: string | null }
export type AlertInput = Pick<AlertRow, "key" | "kind" | "severity" | "title" | "detail">;
export interface ApprovalRow { id: string; accountId: string; intentRow: string; planId: string; status: "open" | "approved" | "rejected" | "superseded" | "closed"; summary: any; createdAt: string; resolvedAt: string | null }

const iso = (v: any) => (v ? new Date(v).toISOString() : null);
const agentPolicy = (r: any): AgentPolicyRow => ({ id: r.id, accountId: r.account_id, revision: r.revision, policy: r.policy, message: r.message, status: r.status, createdAt: iso(r.created_at)!, approvedAt: iso(r.approved_at) });
const obligation = (r: any): ObligationRow => ({
  id: r.id, accountId: r.account_id, grantRow: r.grant_row, label: r.label, recipient: r.recipient, amount: String(r.amount), firstDueAt: iso(r.first_due_at)!,
  intervalDays: r.interval_days, maxOccurrences: r.max_occurrences, leadMinutes: r.lead_minutes, graceMinutes: r.grace_minutes, message: r.message, variable: !!r.variable,
  status: r.status, createdAt: iso(r.created_at)!, approvedAt: iso(r.approved_at),
});
const occurrence = (r: any): OccurrenceRow => ({
  id: r.id, obligationId: r.obligation_id, seq: r.seq, dueAt: iso(r.due_at)!, key: r.occurrence_key, intentRow: r.intent_row, status: r.status, reason: r.reason, updatedAt: iso(r.updated_at)!,
  amount: r.amount === null || r.amount === undefined ? null : String(r.amount), amountSetAt: iso(r.amount_set_at),
});
const agentState = (r: any): AgentStateRow => ({
  accountId: r.account_id, enabled: r.enabled, nextRunAt: iso(r.next_run_at), wakeReason: r.wake_reason, lastRunAt: iso(r.last_run_at), lastOutcome: r.last_outcome,
  leaseHolder: r.lease_holder, leaseExpiresAt: iso(r.lease_expires_at),
});
const treasuryRun = (r: any): TreasuryRunRow => ({ id: r.id, accountId: r.account_id, trigger: r.trigger, outcome: r.outcome, snapshot: r.snapshot, steps: r.steps, startedAt: iso(r.started_at)!, finishedAt: iso(r.finished_at), ms: r.ms });
const alert = (r: any): AlertRow => ({ id: r.id, accountId: r.account_id, key: r.key, kind: r.kind, severity: r.severity, title: r.title, detail: r.detail, firstAt: iso(r.first_at)!, lastAt: iso(r.last_at)!, seen: r.seen, resolvedAt: iso(r.resolved_at) });
const approval = (r: any): ApprovalRow => ({ id: r.id, accountId: r.account_id, intentRow: r.intent_row, planId: r.plan_id, status: r.status, summary: r.summary, createdAt: iso(r.created_at)!, resolvedAt: iso(r.resolved_at) });

export function createCreditStore(connectionString: string, schemaPath = fileURLToPath(new URL("./schema.sql", import.meta.url))) {
  const pool = new pg.Pool({ connectionString, max: 5 });
  const one = async <T>(map: (r: any) => T, sql: string, values: unknown[]) => {
    const r = (await pool.query(sql, values)).rows[0];
    return r ? map(r) : null;
  };
  const many = async <T>(map: (r: any) => T, sql: string, values: unknown[]) => (await pool.query(sql, values)).rows.map(map);

  return {
    migrate: async () => { await pool.query(readFileSync(schemaPath, "utf8")); },
    close: () => pool.end(),

    // ----- Accounts (owner-scoped everywhere) -----
    addAccount: (a: { env: CreditEnv; owner: string; contract: string; name: string; deployTx: string }) => one(account,
      `INSERT INTO credit_accounts (env, owner, contract, name, deploy_tx) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (env, contract) DO UPDATE SET name = credit_accounts.name RETURNING *`, [a.env, a.owner, a.contract, a.name, a.deployTx]),
    accounts: (env: CreditEnv, owner: string) => many(account, "SELECT * FROM credit_accounts WHERE env=$1 AND owner=$2 ORDER BY created_at", [env, owner]),
    account: (env: CreditEnv, owner: string, id: string) => one(account, "SELECT * FROM credit_accounts WHERE env=$1 AND owner=$2 AND id=$3", [env, owner, id]),

    // ----- Grants -----
    addPendingGrant: (accountId: string, label: string, delegate: string, sealedSecret: string) => one(grant,
      "INSERT INTO account_grants (account_id, label, delegate, sealed_secret, status) VALUES ($1,$2,$3,$4,'pending') RETURNING *",
      [accountId, label, delegate, sealedSecret]),
    grants: (accountId: string) => many(grant, "SELECT * FROM account_grants WHERE account_id=$1 AND status <> 'pending' ORDER BY grant_id", [accountId]),
    grant: (accountId: string, id: string) => one(grant, "SELECT * FROM account_grants WHERE account_id=$1 AND id=$2", [accountId, id]),
    /** The sealed key, for the signer only. */
    sealedSecret: async (grantRow: string) => (await pool.query("SELECT sealed_secret FROM account_grants WHERE id=$1 AND status='active'", [grantRow])).rows[0]?.sealed_secret as string | undefined,
    activateGrant: (id: string, grantId: number, tx: string) => one(grant,
      "UPDATE account_grants SET status='active', grant_id=$2, create_tx=$3 WHERE id=$1 AND status='pending' RETURNING *", [id, grantId, tx]),
    revokeGrant: (id: string, tx: string) => one(grant, "UPDATE account_grants SET status='revoked', revoke_tx=$2 WHERE id=$1 RETURNING *", [id, tx]),

    // ----- Recipients -----
    recipients: (env: CreditEnv, owner: string) => many((r) => ({ label: r.label as string, address: r.address as string }),
      "SELECT label, address FROM recipients WHERE env=$1 AND owner=$2 ORDER BY created_at", [env, owner]),
    addRecipient: (env: CreditEnv, owner: string, label: string, address: string) => pool.query(
      "INSERT INTO recipients (env, owner, label, address) VALUES ($1,$2,$3,$4) ON CONFLICT (env, owner, address) DO UPDATE SET label=EXCLUDED.label",
      [env, owner, label, address]),

    // ----- Payment requests -----
    /** The same idempotency key returns the first request, whatever else differs. */
    async addPayment(p: { accountId: string; grantRow: string; key: string; by: "owner" | "agent"; recipient: string; amount: bigint; memo: string | null }) {
      const inserted = await one(payment,
        `INSERT INTO payment_requests (account_id, grant_row, idempotency_key, requested_by, recipient, amount, memo, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'created') ON CONFLICT (account_id, idempotency_key) DO NOTHING RETURNING *`,
        [p.accountId, p.grantRow, p.key, p.by, p.recipient, p.amount.toString(), p.memo]);
      if (inserted) return { row: inserted, created: true };
      return { row: (await one(payment, "SELECT * FROM payment_requests WHERE account_id=$1 AND idempotency_key=$2", [p.accountId, p.key]))!, created: false };
    },
    /** Only one caller can move a request from created to signing. */
    claimPayment: (id: string) => one(payment, "UPDATE payment_requests SET status='signing', updated_at=now() WHERE id=$1 AND status IN ('created', 'awaiting_owner', 'needs_funds') RETURNING *", [id]),
    cancelPayment: (accountId: string, id: string) => one(payment,
      "UPDATE payment_requests SET status='cancelled', reason='OWNER_CANCELLED', updated_at=now() WHERE account_id=$1 AND id=$2 AND status IN ('awaiting_owner', 'needs_funds') RETURNING *", [accountId, id]),
    setPayment: (id: string, patch: { status: string; reason?: string | null; txHash?: string; sequence?: bigint; ledger?: number | null }) => one(payment,
      `UPDATE payment_requests SET status=$2, reason=COALESCE($3, reason), tx_hash=COALESCE($4, tx_hash), sequence=COALESCE($5, sequence),
       ledger=COALESCE($6, ledger), updated_at=now() WHERE id=$1 RETURNING *`,
      [id, patch.status, patch.reason ?? null, patch.txHash ?? null, patch.sequence?.toString() ?? null, patch.ledger ?? null]),
    payments: (accountId: string, limit = 50) => many(payment, "SELECT * FROM payment_requests WHERE account_id=$1 ORDER BY created_at DESC LIMIT $2", [accountId, limit]),
    // ----- Funding proposals -----
    openProposal: (paymentId: string) => one(proposal, "SELECT * FROM funding_proposals WHERE payment_id=$1 AND status='open'", [paymentId]),
    latestProposal: (paymentId: string) => one(proposal, "SELECT * FROM funding_proposals WHERE payment_id=$1 ORDER BY created_at DESC LIMIT 1", [paymentId]),
    proposal: (accountId: string, id: string) => one(proposal, "SELECT * FROM funding_proposals WHERE account_id=$1 AND id=$2", [accountId, id]),
    /** One open proposal per payment: a concurrent duplicate returns the existing one. */
    async addProposal(p: { accountId: string; paymentId: string; shortfall: bigint; routes: unknown[]; expiresAt: Date }) {
      const r = await one(proposal, `INSERT INTO funding_proposals (account_id, payment_id, shortfall, routes, status, expires_at)
        VALUES ($1,$2,$3,$4,'open',$5) ON CONFLICT (payment_id) WHERE status = 'open' DO NOTHING RETURNING *`,
        [p.accountId, p.paymentId, p.shortfall.toString(), JSON.stringify(p.routes), p.expiresAt]);
      return r ?? (await one(proposal, "SELECT * FROM funding_proposals WHERE payment_id=$1 AND status='open'", [p.paymentId]))!;
    },
    setProposal: (id: string, status: ProposalRow["status"], extra: { chosen?: string; fundTx?: string } = {}) => one(proposal,
      "UPDATE funding_proposals SET status=$2, chosen=COALESCE($3, chosen), fund_tx=COALESCE($4, fund_tx), updated_at=now() WHERE id=$1 RETURNING *",
      [id, status, extra.chosen ?? null, extra.fundTx ?? null]),

    // ----- Liquidity intents -----
    /** The same idempotency key returns the first draft, whatever else differs; the caller compares. */
    async addIntent(i: { accountId: string; grantRow: string | null; key: string; by: "owner" | "agent"; recipient: string; amount: bigint; purpose: string | null; digest: string; expiresAt: bigint }) {
      const inserted = await one(intent,
        `INSERT INTO liquidity_intents (account_id, grant_row, idempotency_key, requested_by, recipient, amount, purpose, digest, expires_at, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'draft') ON CONFLICT (account_id, idempotency_key) DO NOTHING RETURNING *`,
        [i.accountId, i.grantRow, i.key, i.by, i.recipient, i.amount.toString(), i.purpose, i.digest, i.expiresAt.toString()]);
      if (inserted) return { row: inserted, created: true };
      return { row: (await one(intent, "SELECT * FROM liquidity_intents WHERE account_id=$1 AND idempotency_key=$2", [i.accountId, i.key]))!, created: false };
    },
    intent: (accountId: string, id: string) => one(intent, "SELECT * FROM liquidity_intents WHERE account_id=$1 AND id=$2", [accountId, id]),
    intents: (accountId: string, limit = 50) => many(intent, "SELECT * FROM liquidity_intents WHERE account_id=$1 ORDER BY created_at DESC LIMIT $2", [accountId, limit]),
    /** Every intent the chain still holds open for this environment, for the monitor. */
    openIntents: (env: CreditEnv, owner: string) => many(intent,
      `SELECT i.* FROM liquidity_intents i JOIN credit_accounts a ON a.id = i.account_id
       WHERE a.env=$1 AND a.owner=$2 AND i.status IN ('open', 'settling', 'unknown') ORDER BY i.expires_at`, [env, owner]),
    setIntent: (id: string, patch: { status?: IntentRow["status"]; reason?: string | null; intentId?: bigint; openTx?: string; settleTx?: string; closeTx?: string }) => one(intent,
      `UPDATE liquidity_intents SET status=COALESCE($2, status), reason=CASE WHEN $3::text = '' THEN NULL ELSE COALESCE($3, reason) END,
       intent_id=COALESCE($4, intent_id), open_tx=COALESCE($5, open_tx), settle_tx=COALESCE($6, settle_tx), close_tx=COALESCE($7, close_tx), updated_at=now()
       WHERE id=$1 RETURNING *`,
      [id, patch.status ?? null, patch.reason === null ? "" : patch.reason ?? null, patch.intentId?.toString() ?? null, patch.openTx ?? null, patch.settleTx ?? null, patch.closeTx ?? null]),
    /** Only one caller moves an open intent to settling. Settlement is also one-shot on chain. */
    claimSettlement: (id: string) => one(intent, "UPDATE liquidity_intents SET status='settling', reason=NULL, updated_at=now() WHERE id=$1 AND status='open' RETURNING *", [id]),
    addReceipt: (r: { intentRow: string; kind: string; txHash: string; amount: bigint | null; ledger: number | null; by: string; planId?: string | null }) => pool.query(
      `INSERT INTO intent_receipts (intent_row, kind, tx_hash, amount, ledger, by, plan_id) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (tx_hash, kind) DO NOTHING`,
      [r.intentRow, r.kind, r.txHash, r.amount?.toString() ?? null, r.ledger, r.by, r.planId ?? null]),
    receipts: (intentRow: string) => many(receipt, "SELECT * FROM intent_receipts WHERE intent_row=$1 ORDER BY id", [intentRow]),

    // ----- Funding plans -----
    latestPlan: (intentRow: string) => one(plan, "SELECT * FROM funding_plans WHERE intent_row=$1 ORDER BY revision DESC LIMIT 1", [intentRow]),
    plan: (intentRow: string, id: string) => one(plan, "SELECT * FROM funding_plans WHERE intent_row=$1 AND id=$2", [intentRow, id]),
    /** A new immutable revision; earlier open ones are superseded in the same transaction. */
    async addPlan(p: { intentRow: string; hash: string; quote: unknown; expiresAt: Date }) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query("SELECT id FROM liquidity_intents WHERE id=$1 FOR UPDATE", [p.intentRow]);
        await c.query("UPDATE funding_plans SET status='superseded' WHERE intent_row=$1 AND status IN ('quoted', 'approved')", [p.intentRow]);
        const r = (await c.query(
          `INSERT INTO funding_plans (intent_row, revision, hash, quote, status, expires_at)
           VALUES ($1, COALESCE((SELECT max(revision) FROM funding_plans WHERE intent_row=$1), 0) + 1, $2, $3, 'quoted', $4) RETURNING *`,
          [p.intentRow, p.hash, JSON.stringify(p.quote), p.expiresAt])).rows[0];
        await c.query("COMMIT");
        return plan(r);
      } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
    },
    approvePlan: (id: string, hash: string, chosen: string) => one(plan,
      "UPDATE funding_plans SET status='approved', chosen=$3, approved_at=now() WHERE id=$1 AND hash=$2 AND status='quoted' AND expires_at > now() RETURNING *", [id, hash, chosen]),
    setPlan: (id: string, status: PlanRow["status"]) => one(plan, "UPDATE funding_plans SET status=$2 WHERE id=$1 RETURNING *", [id, status]),

    // ----- Agent audit -----
    addRun: async (env: CreditEnv, owner: string, runKey: string, model: string) =>
      (await pool.query("INSERT INTO agent_runs (env, owner, run_key, model) VALUES ($1,$2,$3,$4) RETURNING id", [env, owner, runKey, model])).rows[0].id as string,
    finishRun: (id: string, status: string, ms: number, error?: string) =>
      pool.query("UPDATE agent_runs SET status=$2, ms=$3, error=$4 WHERE id=$1", [id, status, ms, error ?? null]),
    addToolEvent: (e: { runId: string; tool: string; argsDigest: string; ok: boolean; summary: string; ms: number }) =>
      pool.query("INSERT INTO tool_events (run_id, tool, args_digest, ok, summary, ms) VALUES ($1,$2,$3,$4,$5,$6)", [e.runId, e.tool, e.argsDigest, e.ok, e.summary.slice(0, 300), e.ms]),
    toolEvents: async (runId: string) => (await pool.query("SELECT tool, ok, summary, ms FROM tool_events WHERE run_id=$1 ORDER BY id", [runId])).rows,

    payment: (accountId: string, id: string) => one(payment, "SELECT * FROM payment_requests WHERE account_id=$1 AND id=$2", [accountId, id]),

    // ----- Risk monitor -----
    /** Every Stellar owner to watch: those with a credit account, and those who signed in with both wallets. */
    owners: async (env: CreditEnv) => (await pool.query(
      "SELECT owner FROM credit_accounts WHERE env=$1 UNION SELECT stellar FROM owner_links WHERE env=$1", [env])).rows.map((r) => r.owner as string),
    /** Record a pair the sign-in proved (both wallets signed one challenge). */
    linkOwner: (env: CreditEnv, stellar: string, base: string) => pool.query(
      "INSERT INTO owner_links (env, stellar, base) VALUES ($1,$2,$3) ON CONFLICT (env, stellar, base) DO UPDATE SET linked_at=now()", [env, stellar, base]),
    /** The Base wallet this owner signed in with most recently, if any. */
    linkedBase: async (env: CreditEnv, stellar: string) =>
      ((await pool.query("SELECT base FROM owner_links WHERE env=$1 AND stellar=$2 ORDER BY linked_at DESC LIMIT 1", [env, stellar])).rows[0]?.base as string | undefined) ?? null,
    /** The chain shows the grant revoked though the app never confirmed it: stop the signer using it. */
    markGrantRevoked: (id: string) => one(grant, "UPDATE account_grants SET status='revoked' WHERE id=$1 AND status='active' RETURNING *", [id]),
    /**
     * A claim with no hash means the signer stopped before signing (the hash is stored before any
     * broadcast), so nothing was sent. Hand the request back to the owner; never retry it silently.
     */
    releaseSigning: (id: string, olderThanSecs: number) => one(payment,
      `UPDATE payment_requests SET status='awaiting_owner', reason='SIGNER_INTERRUPTED', updated_at=now()
       WHERE id=$1 AND status='signing' AND tx_hash IS NULL AND updated_at < now() - make_interval(secs => $2) RETURNING *`, [id, olderThanSecs]),
    async saveFindings(env: CreditEnv, owner: string, findings: FindingRow[], checked: string[]) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        for (const f of findings) await c.query(
          `INSERT INTO risk_findings (env, owner, key, severity, code, title, detail, source, action) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (env, owner, key) DO UPDATE SET severity=EXCLUDED.severity, code=EXCLUDED.code, title=EXCLUDED.title, detail=EXCLUDED.detail,
             source=EXCLUDED.source, action=EXCLUDED.action, last_seen=now(),
             first_seen=CASE WHEN risk_findings.resolved_at IS NULL THEN risk_findings.first_seen ELSE now() END, resolved_at=NULL`,
          [env, owner, f.key, f.severity, f.code, f.title, f.detail, JSON.stringify(f.source), f.action ? JSON.stringify(f.action) : null]);
        // Only sources read successfully this time can clear their old findings.
        if (checked.length) await c.query(
          `UPDATE risk_findings SET resolved_at=now() WHERE env=$1 AND owner=$2 AND resolved_at IS NULL
           AND NOT (key = ANY($3)) AND (split_part(key, ':', 1) = ANY($4) OR split_part(key, ':', 1) || ':' || split_part(key, ':', 2) = ANY($4))`,
          [env, owner, findings.map((f) => f.key), checked]);
        await c.query("COMMIT");
      } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
    },
    findings: async (env: CreditEnv, owner: string) => (await pool.query(
      `SELECT * FROM risk_findings WHERE env=$1 AND owner=$2 AND (resolved_at IS NULL OR resolved_at > now() - interval '1 day')
       ORDER BY resolved_at IS NOT NULL, CASE severity WHEN 'danger' THEN 0 WHEN 'caution' THEN 1 ELSE 2 END, first_seen`, [env, owner])).rows.map((r) => ({
      key: r.key as string, severity: r.severity as FindingRow["severity"], code: r.code as string, title: r.title as string, detail: r.detail as string,
      source: r.source, action: r.action, firstSeen: new Date(r.first_seen).toISOString(), lastSeen: new Date(r.last_seen).toISOString(),
      resolvedAt: r.resolved_at ? new Date(r.resolved_at).toISOString() : null,
    })),
    // ----- Treasury agent -----
    /** The account row by id alone: for the scheduler, which has no session. */
    accountById: (id: string) => one(account, "SELECT * FROM credit_accounts WHERE id=$1", [id]),
    activePolicy: (accountId: string) => one(agentPolicy, "SELECT * FROM agent_policies WHERE account_id=$1 AND status='active'", [accountId]),
    policyRow: (accountId: string, id: string) => one(agentPolicy, "SELECT * FROM agent_policies WHERE account_id=$1 AND id=$2", [accountId, id]),
    addPolicyDraft: (accountId: string, policy: unknown, message: (revision: number) => string) => (async () => {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query("SELECT id FROM credit_accounts WHERE id=$1 FOR UPDATE", [accountId]);
        const rev = Number((await c.query("SELECT COALESCE(max(revision), 0) + 1 AS r FROM agent_policies WHERE account_id=$1", [accountId])).rows[0].r);
        const r = (await c.query("INSERT INTO agent_policies (account_id, revision, policy, message, status) VALUES ($1,$2,$3,$4,'draft') RETURNING *",
          [accountId, rev, JSON.stringify(policy), message(rev)])).rows[0];
        await c.query("COMMIT");
        return agentPolicy(r);
      } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
    })(),
    /** Activates a signed draft and supersedes the previous active revision, atomically. */
    async activatePolicy(accountId: string, id: string, signature: string) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query("UPDATE agent_policies SET status='superseded' WHERE account_id=$1 AND status='active'", [accountId]);
        const r = (await c.query("UPDATE agent_policies SET status='active', signature=$3, approved_at=now() WHERE account_id=$1 AND id=$2 AND status='draft' RETURNING *", [accountId, id, signature])).rows[0];
        if (!r) { await c.query("ROLLBACK"); return null; }
        await c.query("COMMIT");
        return agentPolicy(r);
      } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
    },

    addObligation: (o: { accountId: string; grantRow: string; label: string; recipient: string; amount: bigint; firstDueAt: Date; intervalDays: number | null; maxOccurrences: number; leadMinutes: number; graceMinutes: number; message: string; variable?: boolean }) => one(obligation,
      `INSERT INTO obligations (account_id, grant_row, label, recipient, amount, first_due_at, interval_days, max_occurrences, lead_minutes, grace_minutes, message, variable, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'draft') RETURNING *`,
      [o.accountId, o.grantRow, o.label, o.recipient, o.amount.toString(), o.firstDueAt, o.intervalDays, o.maxOccurrences, o.leadMinutes, o.graceMinutes, o.message, !!o.variable]),
    obligation: (accountId: string, id: string) => one(obligation, "SELECT * FROM obligations WHERE account_id=$1 AND id=$2", [accountId, id]),
    obligations: (accountId: string) => many(obligation, "SELECT * FROM obligations WHERE account_id=$1 AND status <> 'draft' ORDER BY first_due_at", [accountId]),
    activateObligation: (accountId: string, id: string, signature: string) => one(obligation,
      "UPDATE obligations SET status='active', signature=$3, approved_at=now() WHERE account_id=$1 AND id=$2 AND status='draft' RETURNING *", [accountId, id, signature]),
    setObligation: (id: string, status: ObligationRow["status"]) => one(obligation, "UPDATE obligations SET status=$2 WHERE id=$1 RETURNING *", [id, status]),
    /** Idempotent: an occurrence key is inserted once, ever. */
    addOccurrence: (o: { obligationId: string; seq: number; dueAt: Date; key: string }) => pool.query(
      "INSERT INTO obligation_occurrences (obligation_id, seq, due_at, occurrence_key, status) VALUES ($1,$2,$3,$4,'scheduled') ON CONFLICT DO NOTHING",
      [o.obligationId, o.seq, o.dueAt, o.key]),
    occurrences: (obligationId: string) => many(occurrence, "SELECT * FROM obligation_occurrences WHERE obligation_id=$1 ORDER BY seq", [obligationId]),
    /** Occurrences still in play for an account, earliest due first. */
    liveOccurrences: (accountId: string) => many(occurrence,
      `SELECT o.* FROM obligation_occurrences o JOIN obligations b ON b.id = o.obligation_id
       WHERE b.account_id=$1 AND o.status IN ('scheduled', 'open', 'blocked') ORDER BY o.due_at, o.seq`, [accountId]),
    setOccurrence: (id: string, patch: { status?: OccurrenceRow["status"]; reason?: string | null; intentRow?: string }) => one(occurrence,
      `UPDATE obligation_occurrences SET status=COALESCE($2, status), reason=CASE WHEN $3::text = '' THEN NULL ELSE COALESCE($3, reason) END,
       intent_row=COALESCE(intent_row, $4), updated_at=now() WHERE id=$1 RETURNING *`,
      [id, patch.status ?? null, patch.reason === null ? "" : patch.reason ?? null, patch.intentRow ?? null]),

    occurrence: (accountId: string, id: string) => one(occurrence,
      "SELECT o.* FROM obligation_occurrences o JOIN obligations b ON b.id = o.obligation_id WHERE b.account_id=$1 AND o.id=$2", [accountId, id]),
    /** Records the owner's signed amount; only while the occurrence has not opened an intent. */
    setOccurrenceAmount: (id: string, amount: bigint, message: string, signature: string) => one(occurrence,
      `UPDATE obligation_occurrences SET amount=$2, amount_message=$3, amount_signature=$4, amount_set_at=now(), updated_at=now(),
              status=CASE WHEN status='blocked' THEN 'scheduled' ELSE status END, reason=NULL
        WHERE id=$1 AND intent_row IS NULL AND status IN ('scheduled', 'blocked') RETURNING *`, [id, amount.toString(), message, signature]),
    /** Ties a CCTP transfer to an intent's approved plan, once. */
    addIntentBridge: (b: { intentRow: string; planId: string; transferId: string; direction: "to_stellar" | "sol_to_stellar" }) => pool.query(
      "INSERT INTO intent_bridges (intent_row, plan_id, transfer_id, direction) VALUES ($1,$2,$3,$4) ON CONFLICT (transfer_id) DO NOTHING RETURNING id",
      [b.intentRow, b.planId, b.transferId, b.direction]).then((r) => (r.rowCount ?? 0) > 0),
    intentBridges: async (intentRow: string) => (await pool.query("SELECT * FROM intent_bridges WHERE intent_row=$1 ORDER BY created_at", [intentRow])).rows
      .map((r) => ({ id: r.id as string, intentRow: r.intent_row as string, planId: r.plan_id as string, transferId: r.transfer_id as string, direction: r.direction as "to_stellar" | "sol_to_stellar", createdAt: iso(r.created_at)! })),
    agentState: async (accountId: string) =>
      (await one(agentState, "SELECT * FROM agent_state WHERE account_id=$1", [accountId])) ??
      { accountId, enabled: false, nextRunAt: null, wakeReason: null, lastRunAt: null, lastOutcome: null, leaseHolder: null, leaseExpiresAt: null },
    setAgentEnabled: (accountId: string, enabled: boolean) => one(agentState,
      `INSERT INTO agent_state (account_id, enabled, next_run_at, wake_reason) VALUES ($1, $2, CASE WHEN $2 THEN now() END, CASE WHEN $2 THEN 'started' END)
       ON CONFLICT (account_id) DO UPDATE SET enabled=$2, next_run_at=CASE WHEN $2 THEN now() ELSE NULL END, wake_reason=CASE WHEN $2 THEN 'started' ELSE NULL END RETURNING *`,
      [accountId, enabled]),
    /** Brings the next run forward (a confirmed deposit, run-now). Does nothing while the agent is off. */
    /**
     * Own cash promised to the owner's other approved plans and not yet moved: per plan, its chosen
     * option's treasury and wallet legs minus the reservations and deposits already confirmed under it.
     */
    async planHolds(env: CreditEnv, owner: string, accountId: string, exceptIntentRow: string) {
      const plans = (await pool.query(
        `SELECT p.id, p.quote, p.chosen, l.account_id FROM funding_plans p
           JOIN liquidity_intents l ON l.id = p.intent_row JOIN credit_accounts a ON a.id = l.account_id
          WHERE a.env=$1 AND a.owner=$2 AND p.intent_row <> $3 AND p.status='approved' AND l.status='open'`, [env, owner, exceptIntentRow])).rows;
      let treasury = 0n, wallet = 0n;
      for (const p of plans) {
        const legs: { kind: string; amount: string; source?: string }[] = (p.quote.options ?? []).find((o: any) => o.id === p.chosen)?.legs ?? [];
        const done = Object.fromEntries((await pool.query("SELECT kind, COALESCE(sum(amount), 0) AS n FROM intent_receipts WHERE plan_id=$1 GROUP BY kind", [p.id])).rows.map((r) => [r.kind, BigInt(r.n)]));
        const sum = (pred: (l: { kind: string; source?: string }) => boolean) => legs.filter(pred).reduce((t, l) => t + BigInt(l.amount), 0n);
        const left = (planned: bigint, moved: bigint | undefined) => (planned - (moved ?? 0n) > 0n ? planned - (moved ?? 0n) : 0n);
        // Treasury cash is held only within its own account; wallet USDC is the owner's, across accounts.
        if (p.account_id === accountId) treasury += left(sum((l) => l.kind === "reserve_cash"), done.reserve);
        // Bridged USDC is the owner's wallet cash once it lands on Stellar: held for this plan until deposited.
        const bridged = done.bridge ?? 0n, planned = sum((l) => l.kind === "deposit" && !!l.source?.startsWith("bridge:"));
        wallet += left(sum((l) => l.kind === "deposit" && l.source === "wallet") + (bridged < planned ? bridged : planned), done.deposit);
      }
      return { treasury, wallet, plans: plans.length };
    },
    /** Every account contract on a network, for the event index. */
    accountsIn: (env: CreditEnv) => many(account, "SELECT * FROM credit_accounts WHERE env=$1 ORDER BY created_at", [env]),
    intentByChainId: (accountId: string, intentId: bigint) => one(intent, "SELECT * FROM liquidity_intents WHERE account_id=$1 AND intent_id=$2", [accountId, intentId.toString()]),
    cursor: async (env: CreditEnv, scope: string) => ((await pool.query("SELECT ledger FROM chain_cursors WHERE env=$1 AND scope=$2", [env, scope])).rows[0]?.ledger as number | undefined) ?? null,
    setCursor: (env: CreditEnv, scope: string, ledger: number) => pool.query(
      `INSERT INTO chain_cursors (env, scope, ledger) VALUES ($1,$2,$3) ON CONFLICT (env, scope) DO UPDATE SET ledger=GREATEST(chain_cursors.ledger, EXCLUDED.ledger), updated_at=now()`, [env, scope, ledger]),
    /** True only the first time this event is seen. */
    addChainEvent: async (e: { env: CreditEnv; id: string; contract: string; ledger: number; txHash: string; name: string; intentId: bigint | null; data: unknown }) => ((await pool.query(
      `INSERT INTO chain_events (env, id, contract, ledger, tx_hash, name, intent_id, data) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (env, id) DO NOTHING`,
      [e.env, e.id, e.contract, e.ledger, e.txHash, e.name, e.intentId?.toString() ?? null, JSON.stringify(e.data, (_, v) => (typeof v === "bigint" ? v.toString() : v))])).rowCount ?? 0) > 0,
    chainEvents: (env: CreditEnv, contract: string, limit = 50) => pool.query(
      "SELECT id, ledger, tx_hash, name, intent_id, data, observed_at FROM chain_events WHERE env=$1 AND contract=$2 ORDER BY ledger DESC, id DESC LIMIT $3", [env, contract, limit]).then((r) => r.rows),
    wakeAgent: (accountId: string, reason: string) => pool.query(
      "UPDATE agent_state SET next_run_at=now(), wake_reason=$2 WHERE account_id=$1 AND enabled", [accountId, reason]),
    /** Accounts due a run, oldest first. */
    dueAgents: async (env: CreditEnv, limit: number) => (await pool.query(
      `SELECT s.account_id FROM agent_state s JOIN credit_accounts a ON a.id = s.account_id
       WHERE a.env=$1 AND s.enabled AND s.next_run_at <= now() AND (s.lease_expires_at IS NULL OR s.lease_expires_at < now())
       ORDER BY s.next_run_at LIMIT $2`, [env, limit])).rows.map((r) => r.account_id as string),
    /** One holder per account at a time. Returns the new fence, or null if another holder has it. */
    claimLease: async (accountId: string, holder: string, ttlSecs: number) => {
      const r = (await pool.query(
        `UPDATE agent_state SET lease_holder=$2, lease_fence=lease_fence + 1, lease_expires_at=now() + make_interval(secs => $3)
         WHERE account_id=$1 AND (lease_expires_at IS NULL OR lease_expires_at < now() OR lease_holder=$2) RETURNING lease_fence`,
        [accountId, holder, ttlSecs])).rows[0];
      return r ? BigInt(r.lease_fence) : null;
    },
    /** True while this fence still holds the lease; a run checks this before every chain action. */
    holdsLease: async (accountId: string, fence: bigint) => (await pool.query(
      "SELECT 1 FROM agent_state WHERE account_id=$1 AND lease_fence=$2 AND lease_expires_at > now()", [accountId, fence.toString()])).rowCount === 1,
    /** Ends a run. A wake that arrived after `startedAt` (say, a confirmed deposit) keeps its early slot. */
    finishLease: (accountId: string, fence: bigint, outcome: string, nextInSecs: number, startedAt: Date) => pool.query(
      `UPDATE agent_state SET lease_holder=NULL, lease_expires_at=NULL, last_run_at=now(), last_outcome=$3,
       wake_reason=CASE WHEN next_run_at > $5 THEN wake_reason END,
       next_run_at=CASE WHEN NOT enabled THEN NULL WHEN next_run_at > $5 THEN next_run_at ELSE now() + make_interval(secs => $4) END
       WHERE account_id=$1 AND lease_fence=$2`, [accountId, fence.toString(), outcome, nextInSecs, startedAt]),

    addTreasuryRun: (accountId: string, trigger: string, fence: bigint) => one(treasuryRun,
      "INSERT INTO treasury_runs (account_id, trigger, fence) VALUES ($1,$2,$3) RETURNING *", [accountId, trigger, fence.toString()]),
    finishTreasuryRun: (id: string, r: { outcome: string; snapshot: unknown; steps: unknown[]; ms: number }) => pool.query(
      "UPDATE treasury_runs SET outcome=$2, snapshot=$3, steps=$4, ms=$5, finished_at=now() WHERE id=$1",
      [id, r.outcome, JSON.stringify(r.snapshot), JSON.stringify(r.steps), r.ms]),
    treasuryRuns: (accountId: string, limit = 20) => many(treasuryRun, "SELECT * FROM treasury_runs WHERE account_id=$1 ORDER BY started_at DESC LIMIT $2", [accountId, limit]),

    /** One approval per plan revision; a newer revision supersedes the open ones for that intent. */
    async addApproval(a: { accountId: string; intentRow: string; planId: string; summary: unknown }) {
      await pool.query("UPDATE agent_approvals SET status='superseded', resolved_at=now() WHERE intent_row=$1 AND status='open' AND plan_id <> $2", [a.intentRow, a.planId]);
      return (await one(approval, `INSERT INTO agent_approvals (account_id, intent_row, plan_id, status, summary) VALUES ($1,$2,$3,'open',$4)
        ON CONFLICT (plan_id) DO NOTHING RETURNING *`, [a.accountId, a.intentRow, a.planId, JSON.stringify(a.summary)]))
        ?? (await one(approval, "SELECT * FROM agent_approvals WHERE plan_id=$1", [a.planId]))!;
    },
    approvals: (accountId: string, status?: ApprovalRow["status"]) => many(approval,
      "SELECT * FROM agent_approvals WHERE account_id=$1 AND ($2::text IS NULL OR status=$2) ORDER BY created_at DESC LIMIT 20", [accountId, status ?? null]),
    approval: (accountId: string, id: string) => one(approval, "SELECT * FROM agent_approvals WHERE account_id=$1 AND id=$2", [accountId, id]),
    setApproval: (id: string, status: ApprovalRow["status"]) => one(approval,
      "UPDATE agent_approvals SET status=$2, resolved_at=CASE WHEN $2 = 'open' THEN NULL ELSE now() END WHERE id=$1 RETURNING *", [id, status]),
    markApprovalForPlan: (planId: string, status: "approved" | "rejected") => pool.query(
      "UPDATE agent_approvals SET status=$2, resolved_at=now() WHERE plan_id=$1 AND status='open'", [planId, status]),
    closeApprovals: (intentRow: string, status: "closed" | "approved") => pool.query(
      "UPDATE agent_approvals SET status=$2, resolved_at=now() WHERE intent_row=$1 AND status='open'", [intentRow, status]),

    /**
     * The agent's current alerts for one account, deduplicated by key. Present keys are opened or
     * refreshed (a resolved one reopens and counts again); open keys not present are resolved.
     */
    async syncAlerts(accountId: string, current: AlertInput[]) {
      for (const x of current) await pool.query(
        `INSERT INTO agent_alerts (account_id, key, kind, severity, title, detail) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (account_id, key) DO UPDATE SET severity=EXCLUDED.severity, title=EXCLUDED.title, detail=EXCLUDED.detail, last_at=now(),
           seen = agent_alerts.seen + CASE WHEN agent_alerts.resolved_at IS NULL THEN 0 ELSE 1 END, resolved_at=NULL`,
        [accountId, x.key, x.kind, x.severity, x.title, x.detail]);
      await pool.query("UPDATE agent_alerts SET resolved_at=now() WHERE account_id=$1 AND resolved_at IS NULL AND NOT (key = ANY($2::text[]))", [accountId, current.map((x) => x.key)]);
    },
    alerts: (accountId: string, limit = 20) => many(alert,
      "SELECT * FROM agent_alerts WHERE account_id=$1 ORDER BY (resolved_at IS NULL) DESC, last_at DESC LIMIT $2", [accountId, limit]),
    addReport: (accountId: string, day: string, report: unknown) => pool.query(
      "INSERT INTO treasury_reports (account_id, day, report) VALUES ($1,$2,$3) ON CONFLICT (account_id, day) DO UPDATE SET report=EXCLUDED.report, created_at=now()", [accountId, day, JSON.stringify(report)]),
    reports: async (accountId: string, limit = 7) => (await pool.query(
      "SELECT day, report, created_at FROM treasury_reports WHERE account_id=$1 ORDER BY day DESC LIMIT $2", [accountId, limit])).rows.map((r) => ({
      day: new Date(r.day).toISOString().slice(0, 10), report: r.report, createdAt: iso(r.created_at),
    })),
    addMonitorRun: (r: { env: CreditEnv; owner: string; by: "worker" | "owner"; sources: unknown; findings: number; recovered: unknown; ms: number }) =>
      pool.query("INSERT INTO monitor_runs (env, owner, by, sources, findings, recovered, ms) VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [r.env, r.owner, r.by, JSON.stringify(r.sources), r.findings, JSON.stringify(r.recovered), r.ms]),
    lastMonitorRun: async (env: CreditEnv, owner: string, by: "worker" | "owner") => {
      const r = (await pool.query("SELECT at, sources, findings, recovered FROM monitor_runs WHERE env=$1 AND owner=$2 AND by=$3 ORDER BY at DESC LIMIT 1", [env, owner, by])).rows[0];
      return r ? { at: new Date(r.at).toISOString(), sources: r.sources, findings: r.findings as number, recovered: r.recovered } : null;
    },
  };
}
export type CreditStore = ReturnType<typeof createCreditStore>;
