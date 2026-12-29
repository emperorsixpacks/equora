<p align="center">
  <img src="apps/web/public/brand/equora-mark.svg" width="88" height="88" alt="Equora">
</p>

<h1 align="center">Equora</h1>

<p align="center"><b>A bill is due on Stellar. The money is somewhere else. Equora gets it there, and pays it exactly once.</b></p>

<p align="center">
  A self-custodial USDC treasury on Soroban. Each bill is reserved on chain, funded from your own cash,<br>
  another chain or one secured loan, and settled by an agent that can't spend past the limits you sign.
</p>

<p align="center">
  <a href="https://equora-sepia.vercel.app"><b>Live app (Stellar testnet)</b></a> ·
  <a href="docs/demo/equora-demo.mp4"><b>Demo video, 1:32</b></a> ·
  <a href="#proof-on-testnet">Proof on testnet</a> ·
  <a href="#getting-started">Run it locally</a>
</p>

<p align="center">
  <a href="docs/demo/equora-demo.mp4"><img src="docs/demo/poster.jpg" width="820" alt="Equora demo: a 5 USDC bill settled by the agent's key, with no owner signature"></a>
</p>

---

## In one minute

You have a 5 USDC hosting invoice due and 2 USDC in your treasury. In Equora:

1. **The bill becomes a liquidity intent**: a Soroban record of one payee, one exact amount and one deadline.
   The 2 USDC you have is reserved for it on chain, so nothing else can spend it.
2. **A planner quotes how to cover the other 3**, in a fixed order with debt last: free treasury cash, your own Stellar USDC,
   your own USDC on Base or Solana bridged with Circle CCTP V2, and only then **one** secured loan (XOXNO on
   Stellar, Morpho on Base or Kamino on Solana). You see rates, interest and what a price drop would do
   before you pick.
3. **You approve the plan and sign each step** in your own wallet. Equora never holds your keys.
4. **The agent settles it.** Once the contract shows all 5 reserved, a narrow per-agent key pays exactly 5 to the
   vendor, once. The contract checks that key's vendors, caps, windows and end date on every call.

A scheduler can run this for recurring bills on its own: it opens each bill as an intent, reserves free cash,
asks you for an approval only when cash is short, and settles once you fund it. It never borrows for you.

## For judges: where to look

| In | Look at |
| --- | --- |
| **90 seconds** | The [demo video](docs/demo/equora-demo.mp4) ([captions](docs/DEMO-CAPTIONS.srt)): ask, compare, approve, settle, bridge, risk, recurring bills. |
| **5 minutes** | The [live app](https://equora-sepia.vercel.app) on Stellar testnet. To sign in, install the [Varial](https://varialwallet.com) browser extension (formerly Freighter) and **switch it to Testnet**, and have a Base wallet such as MetaMask. Connect both on the Accounts page, then sign one message. The Markets page works without a wallet. |
| **On chain** | [Proof on testnet](#proof-on-testnet): 17 end-to-end runs with explorer links, such as an [agent settling exactly 5 USDC](https://stellar.expert/explorer/testnet/tx/de4df862392519e0147741154cc391ab2a1acc010f2e5e6acbd60c0102a07719) on its clock alone, and a [loan-funded intent repaid in full](https://stellar.expert/explorer/testnet/tx/638d34d201b237c7b6899a9372d4a8eb4ff3d5a8dc51368ff7f5394227d0d3fb). |
| **The code** | The [Soroban contract](contracts/credit-account/src/lib.rs) (37 tests), the [funding planner](packages/credit/src/planner.ts) and the [treasury agent](packages/credit/src/agent.ts). |

## Built on Stellar

| Piece | How Equora uses it |
| --- | --- |
| **Soroban** | The treasury contract holds USDC and enforces everything that matters: grants, caps, windows, the protected floor, pause, reservations and one-shot settlement. A bypassed app still cannot overspend. |
| **XOXNO** | The native borrow leg: supply XLM, borrow USDC on Stellar, deposit it straight into the intent. |
| **Circle CCTP V2** | Native USDC from Base or Solana to Stellar, as a debt-free funding step inside the intent. |
| **SEP-53** | Wallet sign-in, plus the agent's operating policy and each bill, signed as plain text with no transaction. |
| **Brim** | Connects Stellar wallets to sign messages and prepared transactions. If Brim can't be reached, the app uses the Varial extension directly. |
| **Stellar RPC events** | An indexer reads the contract's events, records steps signed outside the app as receipts and wakes the agent. |

## Explore the app

| Where | What you can do |
| --- | --- |
| **Home and Markets** | Estimate USDC borrowing against tokenized stocks. Compare live collateral prices, borrow rates, available USDC and liquidation thresholds across Morpho on Base and Kamino on Solana. |
| **Base and Solana** | Inspect collateral, debt, and liquidation risk. The Base dashboard has a price-drop simulator. The lending panels show the actions allowed for each route and wallet. |
| **Transfers** | Send native USDC between Base and Stellar or between Solana and Stellar with Circle CCTP V2. Follow the source transaction, Circle attestation and destination receipt. The collateral and debt stay on the lending chain. |
| **Accounts** | Create a Soroban treasury, manage funds and grants, create and fund intents, and view settlement receipts. The same workspace includes XOXNO lending on Stellar, risk and recovery, and optional scheduled bill payments. |

### Wallets and Brim

Equora uses [Brim](https://github.com/3rikeHQ/brim) to connect Stellar wallets and ask the selected wallet
to sign messages and prepared transactions. Equora uses the Stellar message signature for wallet sign-in
and treasury policy and bill authorizations, and uses transaction signatures for owner actions such as account
creation, deposits, XOXNO lending and intent funding. Equora verifies sign-in and treasury message signatures
on its server. Use a wallet with SEP-53 message signing for these flows, such as the Varial extension.
Varial is used directly when Brim is unconfigured or its service cannot be reached. On the testnet deployment, set the wallet to Testnet.

The Base wallet connects through Reown AppKit. Base and Stellar sign a shared sign-in challenge. A Solana
wallet can be linked separately with its own signed challenge for Solana lending and transfers.

## How it works

### 1. An account you own

A credit account is a Soroban contract owned by your Stellar wallet. It holds USDC and an account policy:

| Control | What it does |
| --- | --- |
| **Protected floor** | A balance agents can never touch. Payments that would dip below it are refused. |
| **Shared window cap** | One ceiling for all agents together, per window. |
| **Pause** | Stops every agent at once. |
| **Owner withdraw** | Unreserved cash can be withdrawn even while the account is paused. The owner can cancel an unsettled intent to release its reservation. |

### 2. A grant for each agent

| Rule | Enforced by the contract |
| --- | --- |
| Named vendors | Only listed recipient addresses can be paid. |
| Per payment | No single payment above the cap. |
| Per window | A fixed-window ceiling. The owner can choose a window from one minute to 31 days. |
| Lifetime | Optional total cap over the grant's life. |
| End date | The grant stops working on its own. |
| Revoke | Permanent. A revoked grant can never pay again. |
| Actions | What the grant's key may do: `pay`, `open` intents, `reserve` free cash, `settle`. Open or reserve needs settle too. |

Every grant change carries an expected revision, so a stale draft can never overwrite newer rules.

### 3. When an agent pays

```
agent asks ──▶ preview_payment (simulated on chain) ──▶ delegate_pay (signed by the grant's key)
                         │                                         │
                         ▼                                         ▼
               refused with a reason                      USDC goes to the vendor
                                                          receipt with the Stellar tx
```

The payment request is stored before it is broadcast, with an idempotency key and the transaction hash, so a
crash can never pay twice or lose track of a payment. Refusals are shown in plain words: *over this agent's
per-payment cap*, *that vendor is not on this agent's list*, *it would dip into the protected balance*.

### 4. Liquidity intents

An intent is an exact obligation stored on chain: payee, amount, deadline, and either a grant that settles it
or the owner alone. The contract keeps the reservation and the settlement:

```
open_intent ──▶ reserve_cash / deposit_for_intent ──▶ FUNDED ──▶ settle_intent (grant key, once)
   │ full amount committed           │ reserved cash is untouchable              │ exact amount to the fixed payee
   ▼ against the grant's caps        ▼ by withdrawals, payments, other intents   ▼ counters move, one receipt
                          cancel_intent (owner) · release_intent (anyone, once it can never settle)
```

| Rule | Enforced by the contract |
| --- | --- |
| One payee, one amount | Fixed at open. Settlement pays exactly that, once; a replay is refused. |
| Full commitment | Opening commits the whole amount against the grant's per-payment, window and lifetime caps and the account cap, so underfunded intents cannot overbook a grant. |
| Reservations | Cash reserved for one intent cannot be reserved again, withdrawn, paid out or spent by `delegate_pay`. |
| All or nothing | Settlement needs the full amount reserved: no partial payouts. |
| Deadline | Within the grant's life and its current budget windows. Past it, the intent only releases. |
| Revocation and policy changes | Any grant or account-policy change makes open delegated intents stale: they cannot settle, and anyone can release them. |
| Owner exit | The owner can cancel any unsettled intent and get the cash back. Nothing is paid by a cancel or a release. |

### 5. When an intent is short

The planner reads the chain and quotes a plan in a fixed order: free treasury cash first, then the owner's own
Stellar USDC, then the owner's own USDC on Base or Solana bridged with Circle CCTP (no debt), and only then
**at most one** borrow leg for the rest. A bridge step runs inside the intent card: the owner sends from their
Base or Solana wallet, receives it in their Stellar wallet once Circle attests, and the arrival is recorded as a
receipt under the plan before they deposit it. Each plan is a numbered, hashed revision with every
excluded route and its reason. The owner approves one exact revision and signs each step in their own wallet;
the intent counts as funded only when the contract shows the full amount reserved. The plan shows projected
debt, estimated interest and relevant risks. Equora applies a **35% loan-to-value cap** when quoting and preparing
new borrowing, alongside each protocol's own limits. Collateral values and liquidation risk can change.

| Source | Collateral | Path to the account |
| --- | --- | --- |
| **XOXNO** on Stellar | XLM | Borrow USDC on Stellar and deposit it directly. |
| **Morpho** on Base | Tokenized stocks | Borrow USDC, then burn and mint through CCTP V2. |
| **Kamino** on Solana | xStocks | Borrow USDC, then burn and mint through CCTP V2. |

### 6. Watching the risk

A worker (`pnpm monitor`) scans every owner on an interval. It flags intents short of funds before their
deadline, funded intents waiting to settle, intents that must be released, loans near liquidation or over
Equora's cap, stale prices, idle collateral, payments that were signed but never landed, and bridge transfers
that are blocked or slow. Where it is safe, it recovers on its own: it releases stuck signing slots, reconciles payments
that never reached the chain, and marks grants revoked outside the app. Everything else comes with exact steps.
See [docs/RECOVERY.md](docs/RECOVERY.md).

### 7. A treasury agent that runs on its own

The owner signs two kinds of plain text in their Stellar wallet (SEP-53; no transaction): an **operating policy**
(largest payment, free-cash target, how much new debt it may *propose*, routes, how often it runs) and
**bills**, one-off or recurring, each to a vendor on the agent's grant. A bill can be **variable**: the owner signs
a cap ("up to 50 USDC every 30 days") and, before each payment, its exact amount; without that signature the
agent opens nothing and raises a "set the amount" alert, and once a payment is open its amount is fixed. From then on a scheduler runs each
account on its own clock. For each payment that comes due, the agent opens exactly one intent (keyed to that
payment, so retries and duplicate triggers land on the same intent), reserves whatever free cash the account
has, and, if cash is short, raises one approval card with the exact funding plan. Once the owner funds it, the
agent settles on its next run. It never borrows, sells, repays or withdraws, and every loan still needs the
owner's own signature. Each run holds a lease with a fence, so two clocks cannot act twice; every action is
journaled with its transaction, and a daily report separates actual balances from plans.

The clock is `POST /api/agent/tick`, called by the monitor worker with `AGENT_TICK_SECRET`. The same worker runs
a contract-event index: it reads each account's events from Stellar RPC since its checkpoint, records steps signed
outside the app as receipts, and wakes the agent when an intent is funded, settled or closed or a grant changes.
The console shows the agent as degraded, with the reason, when its clock stops, a run fails or is interrupted,
Stellar cannot be read, the account is paused or no live grant can settle. Alerts (a shortfall, a blocked
payment, a grant ending before a bill is due, a failed run) are stored once per subject and resolve themselves
when the condition clears. Stopping the agent in the app stops new actions; **Pause on chain** stops every
agent key at the contract; revoking the grant stops that key for good. The agent's run never calls the model:
if Groq is down, opening, reserving, approvals and settlement go on.

### 8. An assistant with typed tools

The owner can ask an assistant (Groq, `openai/gpt-oss-120b`) about their treasury. It works through eighteen typed
tools: `get_accounts`, `get_grant`, `preview_payment`, `create_payment_request`, `get_payment_status`,
`compare_funding_routes`, `get_position_risk`, `get_liquidity_intents`, `draft_liquidity_intent`,
`quote_funding_plan` and `settle_intent`, and for the treasury agent `get_mandate`, `list_due_obligations`,
`get_treasury_snapshot`, `list_agent_alerts`, `list_agent_approvals`, `get_agent_activity` and `queue_agent_run`
(which only asks the agent to run on its next tick, within its signed policy). The assistant drafts payments and
intents for owner review. The separate scheduled agent can open intents and reserve treasury cash within its
grant. External funding requires owner signatures. The assistant can settle an intent only when the contract shows it fully funded,
and only through that intent's grant. It sees IDs, never addresses or keys, and at most one money action runs
per message.

## Architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[Next.js app]
    W1[Stellar wallet<br/>via Brim]
    W2[Base wallet<br/>via Reown]
    W3[Solana wallet]
  end

  subgraph Server
    API[API routes]
    SVC[Credit service]
    AG[Assistant + tools]
    DB[(Postgres)]
    KEY[Sealed grant keys<br/>AES-256-GCM]
  end

  subgraph Workers
    MON[Risk monitor]
    BR[Bridge worker]
  end

  subgraph Stellar
    CA[Credit-account contract]
    XO[XOXNO]
  end

  Base[Morpho on Base]
  Sol[Kamino on Solana]
  CCTP[Circle CCTP V2]

  UI --> API
  W1 -- owner signs --> CA
  W2 -- owner signs --> Base
  W3 -- owner signs --> Sol
  API --> SVC --> DB
  SVC -- grant-authorized actions --> CA
  KEY -.-> SVC
  AG --> SVC
  W1 -- owner signs --> XO
  Base --> CCTP --> W1
  Sol --> CCTP
  MON --> DB
  MON --> CA
  MON --> XO
  BR --> CCTP
```

The owner's wallets sign owner actions. The server can use a sealed grant key for `delegate_pay`, `open_intent`,
`reserve_cash`, `settle_intent` and `release_intent`. The service restricts what it signs, and Soroban enforces
the grant and intent rules on chain.

### Repository layout

| Path | Contents |
| --- | --- |
| [`contracts/credit-account`](contracts/credit-account/src/lib.rs) | The Soroban treasury contract: grants, liquidity intents, and their tests. |
| [`contracts/spending-vault`](contracts/spending-vault/src/lib.rs) | The earlier single-delegate vault, kept for reference. |
| [`apps/web`](apps/web) | Next.js 16 app: home, accounts console, markets, Base, Solana, transfers, API routes. |
| [`apps/worker`](apps/worker/src) | Bridge worker (`main.ts`), and risk monitor plus the treasury agent's clock (`monitor.ts`). |
| [`packages/credit`](packages/credit/src) | Credit and intent services, funding planner, Postgres store, monitor and recovery. |
| [`packages/lending`](packages/lending/src) | Morpho, Kamino and XOXNO adapters. |
| [`packages/risk`](packages/risk/src) | Rule-based risk: alerts, stress scenarios, per-protocol checks. |
| [`packages/bridge`](packages/bridge/src) | CCTP V2 between Base, Solana and Stellar. |
| [`packages/config`](packages/config/src) | Verified market routes. |
| [`packages/db`](packages/db/src), [`packages/workflows`](packages/workflows/src) | Transfer tracking and its state machine. |
| [`scripts`](scripts) | Verifiers and live testnet end-to-end runs. |
| [`evidence`](evidence) | JSON records written by those runs. |

## Proof on testnet

These end-to-end runs use throwaway testnet keys and record the results in [`evidence/`](evidence).
Transaction links open the relevant block explorer. Mainnet market observations are listed below the table.

| Flow | Script | Evidence |
| --- | --- | --- |
| **Intents, contract:** 5 USDC intent, 2 reserved + 3 deposited, delegate settles; underfunded, replay, stranger, reserved withdrawal and post-revoke settles refused; release and cancel | `pnpm test:intents` | [testnet-intents.json](evidence/testnet-intents.json), settle [`fbf8…7279`](https://stellar.expert/explorer/testnet/tx/fbf8b2265e13ffb5a816825be7912494c76e0d9b40429ccc529af2cfe43c7279) |
| **Intents, service:** planner quotes 2 cash + 3 wallet, owner approves the hash, sealed grant key settles, idempotent replay | `pnpm test:intent-service` | [testnet-intent-service.json](evidence/testnet-intent-service.json), settle [`47cb…7f5c`](https://stellar.expert/explorer/testnet/tx/47cbfe545770d33f94f1971092142db374d34596b8f6bb812589fdb78fd47f5c) |
| **Intents, HTTP API:** the same flow signed in with both wallets, with every live route quoted and excluded routes explained | `pnpm test:intent-api` | [testnet-intent-api.json](evidence/testnet-intent-api.json), settle [`bf6b…0c13`](https://stellar.expert/explorer/testnet/tx/bf6b17958fc8c4bd0720ec75c3bcf58159a33d95b7c2f9fc88cf9016b0e30c13) |
| **Intents, assistant:** drafted, planned and settled from plain-language requests; injection attempt moves nothing | `pnpm test:intent-agent` | [testnet-intent-agent.json](evidence/testnet-intent-agent.json), settle [`3875…a08d`](https://stellar.expert/explorer/testnet/tx/38757a2237f54d22dc3c0f25b971c43bc4ddc2848645a718aec582f962caa08d) |
| **Treasury agent, no chat:** owner signs a policy and a 5 USDC bill; on the clock alone the agent opens it, reserves the 2 free USDC and asks for 3; the owner deposits 3 and the agent settles exactly 5. Parallel triggers, a web app restart and later ticks double nothing; after a revoke the next bill is blocked | `pnpm test:agent-autonomous 1`, restart, `… 2` | [testnet-agent-autonomous.json](evidence/testnet-agent-autonomous.json), open [`d4f1…d691`](https://stellar.expert/explorer/testnet/tx/d4f1e4c274ca46764d7bda6665db868460668a93c96c86a24ba05e6b8a22d691), reserve [`51c7…c0bb`](https://stellar.expert/explorer/testnet/tx/51c78fbcd3ae56b9a099f4da6b21897e770c3746a44d7ef33a4a3b898e72c0bb), settle [`de4d…7719`](https://stellar.expert/explorer/testnet/tx/de4df862392519e0147741154cc391ab2a1acc010f2e5e6acbd60c0102a07719) |
| **Variable bill and an in-intent bridge:** the owner signs "up to 5 USDC"; the agent opens nothing until the owner signs 2, then pays exactly 2 on the clock alone. A 2 USDC intent is funded from the owner's own Base Sepolia USDC: burned on Base, received on Stellar, recorded as a bridge receipt, deposited and settled | `pnpm test:bills-bridge` | [testnet-bills-bridge.json](evidence/testnet-bills-bridge.json), Base burn [`0x566d…3547`](https://sepolia.basescan.org/tx/0x566d805c052acf9c804882e5d83b4e914e4cab733d41862b260d44432e453547), Stellar mint [`b824…ec0e`](https://stellar.expert/explorer/testnet/tx/b824318d8f26160377342d2b1b2de9cef2c25fe325392e0e87a0cd863b6cec0e), agent settle [`d193…16d7`](https://stellar.expert/explorer/testnet/tx/d1930fd954956c628769539e696da8664362286a80740b01335d9d2a6bf716d7) |
| **Event index and holds:** an approved plan's cash is held back from another intent's plan; a reservation signed outside the app becomes a receipt after one index pass and is counted once; the owner's Base Sepolia USDC is quoted as a debt-free bridge leg | `pnpm test:index-holds` | [testnet-index-holds.json](evidence/testnet-index-holds.json), outside reserve [`e6a3…26f2`](https://stellar.expert/explorer/testnet/tx/e6a36d7d398ab9e2fb4e731e862fcfe9d103ec3dd9d5982c238c26cd4cce26f2) |
| **Intents, loan-funded:** wallet held back, so the plan funds 3 of 5 USDC with one XOXNO loan; owner borrows to their wallet, deposits it, the grant's key settles, then the loan is repaid in full and the XLM withdrawn | `pnpm test:intent-loan` | [testnet-intent-loan.json](evidence/testnet-intent-loan.json), borrow [`de11…f2f`](https://stellar.expert/explorer/testnet/tx/de11ebeaf1a5d161f9f41945b98055dd60535deb062915e14f33de9b3c30cf2f), settle [`94a1…7ea9`](https://stellar.expert/explorer/testnet/tx/94a1e6579347f61820f4bc4859565fe9f9696283d80d447ee42985d0e4a67ea9), repay [`638d…3fb`](https://stellar.expert/explorer/testnet/tx/638d34d201b237c7b6899a9372d4a8eb4ff3d5a8dc51368ff7f5394227d0d3fb) |
| Contract: grants, caps, refusals, revoke, owner withdraw | `pnpm test:credit-account` | [testnet-credit-account.json](evidence/testnet-credit-account.json), contract [`CCUC…LTMY`](https://stellar.expert/explorer/testnet/contract/CCUCEFWNVKTHKCCIMPRXTCKRTKYB77WNZG7CBPOU7JYUPFEHO5JILTMY) |
| Service and API: drafts, idempotent payments, reconciliation | `pnpm test:credit-service`, `pnpm test:credit-api` | [testnet-credit-service.json](evidence/testnet-credit-service.json) |
| Assistant with real tool calls | `pnpm test:agent` | [testnet-agent-run.json](evidence/testnet-agent-run.json) |
| Shortfall funding | `pnpm test:shortfall` | [testnet-shortfall.json](evidence/testnet-shortfall.json) |
| XOXNO: supply, borrow, deposit, agent payment, repay, withdraw | `pnpm test:xoxno` | [testnet-xoxno.json](evidence/testnet-xoxno.json), borrow [`8d23…78cc`](https://stellar.expert/explorer/testnet/tx/8d234024d811690983dc24d54b3c54fe218b5259964bd6911fcd5f5d760778cc), payment [`75d6…4a59`](https://stellar.expert/explorer/testnet/tx/75d623006d354e4f7230ddb068ee9991609617cefd9bd7d6eabe571ddc6d4a59) |
| Risk monitor and recovery | `pnpm test:risk` | [testnet-risk.json](evidence/testnet-risk.json), recovered payment [`8d05…b562`](https://stellar.expert/explorer/testnet/tx/8d0533c661959cc15183a7b02feaf60f1ce1cf90d32a216ba70ab550d40eb562) |
| Stale price: borrowing blocked, repay and withdraw still open | `pnpm test:stale` | [testnet-stale.json](evidence/testnet-stale.json), repay while stale [`4b74…b371`](https://stellar.expert/explorer/testnet/tx/4b740083a9c108f58aaed9e0021ddc195bc3910157c477bbe8365b20cc44b371) |
| CCTP round trip, Base Sepolia ⇄ Stellar | `pnpm test:bridge` | [testnet-roundtrip.json](evidence/testnet-roundtrip.json), Stellar mint [`75af…e68c`](https://stellar.expert/explorer/testnet/tx/75af39deb7ce2a47cb0276764c9b74d8935e6a74daeb42eb1039f8616fd5e68c) |
| CCTP, Solana devnet ⇄ Stellar | `pnpm test:bridge-solana` | [solana-testnet-roundtrip.json](evidence/solana-testnet-roundtrip.json) |

Mainnet market observations: [mainnet-market.json](evidence/mainnet-market.json),
[morpho-markets.json](evidence/morpho-markets.json), [kamino-routes.json](evidence/kamino-routes.json),
[cctp.json](evidence/cctp.json).

## Getting started

### Prerequisites

- Node.js 22 or later and pnpm
- Podman or Docker, for a local Postgres
- Optional: Rust with `stellar-cli` 30+ to build the contract, and Foundry for the Base fork tests

### Run it

```sh
pnpm install
cp .env.example apps/web/.env.local      # then fill in what you need (see below)

pnpm db:start                            # Postgres on 127.0.0.1:5439
export DATABASE_URL=postgres://equora:equora@127.0.0.1:5439/equora

pnpm dev                                 # web app on http://localhost:3000
pnpm worker                              # bridge worker, second terminal
pnpm monitor                             # risk monitor, third terminal (--once for a single pass)
```

Treasury and transfer execution default to **Stellar testnet, Base Sepolia and Solana devnet**. The Markets
page reads Base and Solana mainnet market data.

### Configuration

All settings live in `apps/web/.env.local`. The full list, with comments, is in [`.env.example`](.env.example).

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Postgres for accounts, payments, transfers and findings. |
| `CREDIT_ENV` | `testnet` (default) or `mainnet` for the credit service. Set `NEXT_PUBLIC_STELLAR_NETWORK` to `mainnet` when building the browser app for a mainnet credit service. |
| `CREDIT_MAINNET_WASM_HASH` | Required to deploy new credit accounts on Stellar mainnet. |
| `BRIDGE_ENV` | `testnet` (default) or `mainnet` for CCTP transfers. |
| `SIGNER_ENCRYPTION_KEY` | 32 random bytes, base64. Seals each grant's key at rest. Server only. |
| `AGENT_DELEGATE_PAYMENTS_ENABLED` | Lets grant keys sign agent payments. Off by default. |
| `AGENT_TOOLS_ENABLED`, `GROQ_API_KEY` | The assistant and its tools. Server only. |
| `NEXT_PUBLIC_BRIM_PROJECT_ID` | Stellar wallets through Brim. Falls back to the Varial extension when unset or when Brim cannot be reached. |
| `NEXT_PUBLIC_REOWN_PROJECT_ID` | Base wallets through Reown AppKit. |
| `MAINNET_WRITE_ENABLED`, `PILOT_*_ADDRESS` | The mainnet pilot. Off unless enabled and the signed-in wallet is the pilot wallet. |
| `MONITOR_INTERVAL_SECS` | Seconds between monitor passes. |
| `AGENT_TICK_SECRET` | At least 32 characters. Guards the agent's clock endpoint; set the same value in the web app and the monitor. |
| `AGENT_TICK_URL`, `AGENT_TICK_SECS` | On the monitor: the web app's `/api/agent/tick` URL, and seconds between ticks (default 10). |

## Testing

```sh
pnpm test              # unit tests: 20 files, 151 tests
pnpm typecheck         # root and web app
pnpm test:contract     # Soroban contract tests (cargo): 37 tests, 11 on intents, 2 on action flags, 3 on storage TTL and archival
pnpm test:db           # store, worker, agent-alert, bill-amount and bridge-leg tests against Postgres
pnpm test:fork         # Morpho lifecycle on a local Base fork (Foundry)
```

The live runs in [Proof on testnet](#proof-on-testnet) need throwaway keys in a git-ignored `.env.testnet`
(`TESTNET_EVM_KEY`, `TESTNET_STELLAR_SECRET`, `TESTNET_SOLANA_SECRET`). Never put a mainnet key there.

## Security model

- **Non-custodial.** The owner's wallets sign every owner action: creating accounts, grants, deposits,
  withdrawals, policy changes, loans. Equora's server never signs for the owner.
- **One narrow server key per grant.** Each grant's delegate key is generated server-side, sealed with
  AES-256-GCM, and only ever used to sign `delegate_pay`, `open_intent`, `reserve_cash`, `settle_intent` or `release_intent` for its own
  grant, and the contract checks the grant's action flags for each.
  It is never sent to the browser, the assistant or logs.
- **Exact settlement.** An intent pays its fixed amount to its fixed payee once. Its digest binds the network,
  treasury, payee, amount, deadline, grant and request; reserved cash cannot be spent any other way.
- **The contract is the authority.** Vendors, caps, windows, end dates, the floor and pause are checked on chain.
  The app previews every payment, but a bypassed app still cannot overspend.
- **Owner exits.** Owners can withdraw unreserved treasury cash despite pause or the protected floor, and cancel
  unsettled intents to free their reservations. Lending exits remain subject to protocol constraints.
- **Wallet sign-in.** Both wallets prove ownership by signing a message (SEP-53 on Stellar, EIP-191 on Base);
  no email or password.
- **Mainnet behind a switch.** Mainnet writes need `MAINNET_WRITE_ENABLED` *and* the pilot wallet, with small
  amount caps.

## Status and limitations

What V4 asked for and what is built is tracked in [docs/V4-STATUS.md](docs/V4-STATUS.md).

- **Testnet treasury.** The current intent contract is installed on Stellar testnet. Creating a current mainnet
  treasury requires a mainnet Wasm installation and the pilot gates.
- **Mainnet lending routes.** Morpho on Base and Kamino on Solana provide mainnet market data. Eligible Morpho
  routes have pilot-gated writes. The configured Kamino routes are read-only for new borrowing.
- **Not audited.** Neither contract has had a third-party audit.
- **Monitor is rule-based.** No model makes risk decisions; the assistant only explains and drafts.
- **Fixed windows.** Window caps reset at window boundaries, so a full cap can be spent just before and again just
  after one. A delegated intent's deadline must fall inside the current window.
- **Intents need a new account.** Accounts deployed before intents keep working for grants and payments but
  cannot hold intents. Accounts deployed before action flags have grants that may do everything; the treasury
  agent needs an account made with the current contract.
- **The agent's clock runs in the web app.** The monitor worker only calls it. If the worker stops, no new
  agent actions happen; nothing in flight is lost, since state and leases are in Postgres.
- **A bridge leg waits for Circle.** In the in-intent proof, Base Sepolia USDC arrived on Stellar after about
  22 minutes. Standalone CCTP transfers have testnet proofs for both networks. The in-intent Solana path needs
  a linked wallet and has yet to be proven end to end. The scheduled agent proposes the step for the owner to sign.
- **Variable bills are counted at their cap** in the shortfall figure until the owner signs the amount.
- **Loans fund intents through the owner's wallet.** A loan lands in the owner's wallet and is then deposited into
  the intent, each step signed by the owner. On testnet only XOXNO can do this: Morpho and Kamino are mainnet
  markets, so the planner lists them as excluded for a testnet treasury.
- **The event index looks back about three hours** on its first pass (RPC retention is limited). Every decision
  still reads the contract live; the index only records receipts and wakes the agent.
- **Public RPCs** are used when no RPC URL is set. They are slow and rate limited, especially on Solana.

## Built with

[Stellar](https://stellar.org) and Soroban · [XOXNO](https://xoxno.com) ·
[Morpho](https://morpho.org) · [Kamino](https://kamino.finance) ·
[Circle CCTP V2](https://developers.circle.com/cctp) · [Brim](https://brim.3rike.com) ·
[Reown AppKit](https://reown.com) · [Groq](https://groq.com) · Next.js · Postgres
