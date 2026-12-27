import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { TERMINAL, type Direction, type Env, type Patch, type Transfer } from "../../workflows/src/index";

const COLUMNS: Record<keyof Patch, string> = {
  state: "state", nonce: "nonce", amount: "amount", fee: "fee", message: "message",
  attestation: "attestation", mintTx: "mint_tx", mintSubmittedAt: "mint_submitted_at", error: "error",
};

const row = (r: any): Transfer => ({
  id: r.id, env: r.env, direction: r.direction, burnTx: r.burn_tx, baseAddress: r.base_address,
  stellarAddress: r.stellar_address, solanaAddress: r.solana_address ?? null, solanaTokenAccount: r.solana_token_account ?? null, state: r.state, nonce: r.nonce, amount: r.amount, fee: r.fee,
  message: r.message, attestation: r.attestation, mintTx: r.mint_tx, mintSubmittedAt: r.mint_submitted_at,
  error: r.error, attempts: r.attempts, updatedAt: r.updated_at,
});

export interface Claim { transfer: Transfer; token: string }
export class LeaseLost extends Error {}

export function createStore(connectionString: string, schemaPath = fileURLToPath(new URL("./schema.sql", import.meta.url))) {
  const pool = new pg.Pool({ connectionString, max: 5 });

  async function update(sql: string, values: unknown[], patch: Patch, detail?: string) {
    const sets = Object.entries(patch).map(([k, v]) => { values.push(v); return `${COLUMNS[k as keyof Patch]} = $${values.length}`; });
    const res = await pool.query(`UPDATE transfers SET ${[...sets, "updated_at = now()"].join(", ")} ${sql} RETURNING id, state`, values);
    // Audit state changes and errors, not every unchanged poll.
    if (res.rowCount && (patch.state || patch.error))
      await pool.query("INSERT INTO transfer_events (transfer_id, state, detail) VALUES ($1, $2, $3)", [res.rows[0].id, res.rows[0].state, patch.error ?? detail ?? null]);
    return res.rowCount ?? 0;
  }

  return {
    async migrate() { await pool.query(readFileSync(schemaPath, "utf8")); },
    close: () => pool.end(),

    /** Registering the same burn twice returns the existing record. */
    async register(t: { env: Env; direction: Direction; burnTx: string; baseAddress: string; stellarAddress: string; solanaAddress?: string | null; solanaTokenAccount?: string | null }) {
      const res = await pool.query(
        `INSERT INTO transfers (env, direction, burn_tx, base_address, stellar_address, solana_address, solana_token_account) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (env, burn_tx, base_address, stellar_address) DO UPDATE SET updated_at = now() RETURNING *`,
        [t.env, t.direction, t.burnTx, t.baseAddress, t.stellarAddress, t.solanaAddress ?? null, t.solanaTokenAccount ?? null]);
      return row(res.rows[0]);
    },

    async list(env: Env, baseAddress: string, stellarAddress: string) {
      const res = await pool.query(
        "SELECT * FROM transfers WHERE env=$1 AND base_address=$2 AND stellar_address=$3 ORDER BY created_at DESC LIMIT 50",
        [env, baseAddress, stellarAddress]);
      return res.rows.map(row);
    },

    async get(id: string, env: Env, baseAddress: string, stellarAddress: string) {
      const res = await pool.query(
        "SELECT * FROM transfers WHERE id=$1 AND env=$2 AND base_address=$3 AND stellar_address=$4", [id, env, baseAddress, stellarAddress]);
      return res.rows[0] ? row(res.rows[0]) : null;
    },

    /** The owner reports a mint they broadcast. It takes the lease away from any worker mid-step. */
    async mintSubmitted(id: string, hash: string) {
      return (await update("WHERE id = $1 AND state IN ('ATTESTED','MINT_PENDING')", [id],
        { state: "MINT_PENDING", mintTx: hash, mintSubmittedAt: new Date(), error: null })
        && !!(await pool.query("UPDATE transfers SET lock_token = NULL, locked_until = NULL, run_after = now() WHERE id = $1", [id])));
    },

    /** Lease one due transfer. SKIP LOCKED keeps concurrent workers off the same row. */
    async claim(env: Env, leaseSeconds = 120): Promise<Claim | null> {
      const res = await pool.query(
        `UPDATE transfers SET locked_until = now() + make_interval(secs => $1), lock_token = gen_random_uuid()
         WHERE id = (SELECT id FROM transfers WHERE env = $2 AND NOT (state = ANY($3)) AND run_after <= now()
           AND (locked_until IS NULL OR locked_until < now()) ORDER BY run_after FOR UPDATE SKIP LOCKED LIMIT 1)
         RETURNING *`, [leaseSeconds, env, TERMINAL]);
      return res.rows[0] ? { transfer: row(res.rows[0]), token: res.rows[0].lock_token } : null;
    },

    /** Save only while still holding the lease. */
    async save(claim: Claim, patch: Patch) {
      try {
        if (!(await update("WHERE id = $1 AND lock_token = $2", [claim.transfer.id, claim.token], patch)))
          throw new LeaseLost("another process took over this transfer");
      } catch (e) {
        if ((e as { constraint?: string }).constraint !== "transfers_nonce") throw e;
        await update("WHERE id = $1 AND lock_token = $2", [claim.transfer.id, claim.token], { state: "BLOCKED", error: "this transfer is already tracked" });
      }
    },

    /** Release with backoff: 5s growing to 60s while nothing changes. */
    async release(claim: Claim, progressed: boolean) {
      const attempts = progressed ? 0 : claim.transfer.attempts + 1;
      const delay = progressed ? 2 : Math.min(60, 5 * 1.5 ** Math.min(attempts, 10)) + Math.random();
      await pool.query(
        "UPDATE transfers SET locked_until = NULL, lock_token = NULL, attempts = $3, run_after = now() + make_interval(secs => $4) WHERE id = $1 AND lock_token = $2",
        [claim.transfer.id, claim.token, attempts, delay]);
    },

    events: async (id: string) => (await pool.query("SELECT state, detail, at FROM transfer_events WHERE transfer_id=$1 ORDER BY id", [id])).rows,
  };
}
export type Store = ReturnType<typeof createStore>;
