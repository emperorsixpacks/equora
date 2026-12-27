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
