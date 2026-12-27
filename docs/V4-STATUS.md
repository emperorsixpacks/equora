# V4 status: Programmable Liquidity Network

What the V4 plan asked for, what is in the repository now, and what is not. Every "done" line points at code
and at a live testnet run in `evidence/`.

## Built and proven on Stellar testnet

| Item | Where | Proof |
| --- | --- | --- |
| **EQ4-02** Intent contract: open with full budget commitment, reserve cash, deposit for an intent, exact one-shot settlement, owner cancel, permissionless release, previews | `contracts/credit-account/src/lib.rs` | 32 cargo tests (11 on intents); `evidence/testnet-intents.json` |
| Reserved cash is out of reach of `owner_withdraw`, `owner_pay`, `delegate_pay` and other intents; the legacy `delegate_pay` counts commitments | same | `reserved_cash_belongs_to_one_intent`, `delegates_cannot_spend_or_reserve_held_cash_or_the_floor`, live `INSUFFICIENT_FREE_CASH` refusal |
| Revocation or any policy change makes open delegated intents stale and releasable; a token failure rolls everything back | same | `revoking_the_grant_…`, `any_policy_change_…`, `failed_settlement_transfer_…`; live `GRANT_REVOKED` refusal and third-party release |
| **EQ4-03** Intent API and UI on the Accounts console: draft, open, reserve, deposit, plan, approve, settle, cancel, release, receipts, live chain figures | `packages/credit/src/intents.ts`, `apps/web/app/api/credit-accounts/[id]/[...action]/route.ts`, `apps/web/components/intents.tsx` | `evidence/testnet-intent-api.json` (HTTP, signed in with both wallets) |
| **EQ4-04** Delegated settlement with the grant's sealed key, allowlisted to `settle_intent`/`release_intent` for that one intent; claimed once in the database, one-shot on chain | `packages/credit/src/index.ts` (`delegateIntent`, `assertOnlyDelegateCall`) | `evidence/testnet-intent-service.json`, `testnet-intent-api.json` |
| **EQ4-05** Deterministic planner: treasury cash, then the owner's Stellar wallet, then at most one borrow leg; hashed immutable revisions; exclusions with reasons; approval bound to the hash | `packages/credit/src/planner.ts` | 6 unit tests; live plan in `testnet-intent-api.json` quoting XOXNO and excluding Base and Kamino with reasons |
| **EQ4-06** XOXNO as the native borrow leg (owner signs supply/borrow; proceeds deposited into the intent) | `apps/web/lib/funding.ts`, `apps/web/components/intents.tsx` | XOXNO itself: `evidence/testnet-xoxno.json`. In a plan: quoted as executable in `testnet-intent-api.json`. A loan-funded intent was **not** run end to end. |
| **EQ4-07** Base Morpho and Kamino routes kept, read live, and shown honestly as excluded for a testnet treasury | `apps/web/lib/funding.ts` | `testnet-intent-api.json` exclusions |
| **EQ4-08** Funding state: plan revisions (quoted → approved → completed or superseded), per-step receipts read back from chain, settlement reconciliation after a crash or unknown result | `packages/credit/src/intents.ts`, `store.ts`, `schema.sql` | service and API runs; monitor tests |
| **EQ4-09** Agent tools `get_liquidity_intents`, `draft_liquidity_intent`, `quote_funding_plan`, `settle_intent`; shortage, ready, blocked and releasable findings in the monitor; intent cards in chat | `apps/web/lib/agent-tools.ts`, `packages/credit/src/monitor.ts`, `apps/web/components/agent-chat.tsx` | `evidence/testnet-intent-agent.json` (live Groq run, including an injection attempt); 5 monitor tests |

## Not built, or only partly

- **Event indexer.** Chain figures are read live and each receipt is confirmed from its transaction, but there is
  no contract-event indexer or checkpoint. Steps signed outside the app do not appear in the receipts list.
- **Resource holds and funding-leg rows.** Legs live inside each plan revision. Their progress comes from receipts,
  and a new plan supersedes the open one. There is no advisory hold across plans or cash sources.
- **Linked Base and Solana wallet USDC as owned-cash legs.** The planner counts the owner's Stellar wallet only.
  Base and Solana appear only as borrow routes, bridged with CCTP.
- **Delegate-opened and delegate-reserved intents.** The contract allows both. The app has only the owner open and
  fund intents, which the V4 cut rule permits.
- **A loan-funded intent end to end.** It has not been run. XOXNO borrowing and the deposit step are each proven,
  but not chained inside one intent run.
- **Mainnet.** The intent wasm is installed on testnet only (`TESTNET_WASM` in `packages/credit/src/setup.ts`).
  Mainnet needs `CREDIT_MAINNET_WASM_HASH` and the pilot gates.
- **Accounts made before intents** run the old wasm. They keep grants and payments, but cannot hold intents.
- **Archive and TTL restoration tests**, and **Blend** (EQ4-11, P1), are not done.
