<p align="center">
  <img src="apps/web/public/brand/equora-mark.svg" width="88" height="88" alt="Equora">
</p>

<h1 align="center">Equora</h1>

<p align="center"><b>Give your agents a budget, not your keys.</b></p>

<p align="center">
  Equora is a USDC credit account on Stellar that AI agents can spend from.<br>
  You set the rules, a Soroban contract enforces them, and the money stays yours.
</p>

<p align="center">
  <a href="#how-it-works">How it works</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#proof-on-testnet">Proof on testnet</a> ·
  <a href="#getting-started">Getting started</a> ·
  <a href="#security-model">Security model</a>
</p>

---

## Why

Agents are starting to pay for things on their own: APIs, compute, data, other agents. Today that means
handing an agent a funded wallet and hoping it behaves. Off-chain spending limits are only as strong as the
server that checks them.

Equora moves the limits on chain. Each agent gets its own key and a **grant**: the vendors it may pay, a cap
per payment, a cap per window, an optional lifetime cap and an end date. The contract checks every payment
against the grant before any USDC moves. A misbehaving agent, or a compromised Equora server, cannot spend
past those limits, and the owner can withdraw at any time.

When the account runs short, Equora finds the cash: borrow USDC against XLM on Stellar through XOXNO, or
against tokenized stocks on Base (Morpho) or Solana (Kamino) and bring it to Stellar with Circle's CCTP. A
rule-based monitor watches every account, loan and transfer and repairs what it safely can.

## How it works

### 1. An account you own

A credit account is a Soroban contract owned by your Stellar wallet. It holds USDC and an account policy:

| Control | What it does |
| --- | --- |
| **Protected floor** | A balance agents can never touch. Payments that would dip below it are refused. |
| **Shared window cap** | One ceiling for all agents together, per window. |
| **Pause** | Stops every agent at once. |
| **Owner withdraw** | Always open, even while paused, and it ignores the floor. Your money is never locked. |

### 2. A grant for each agent

| Rule | Enforced by the contract |
| --- | --- |
| Named vendors | Only listed recipient addresses can be paid. |
| Per payment | No single payment above the cap. |
| Per window | A rolling ceiling from one minute to 31 days. |
| Lifetime | Optional total cap over the grant's life. |
| End date | The grant stops working on its own. |
| Revoke | Permanent. A revoked grant can never pay again. |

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

### 4. When the account runs short

If every rule passes but the balance is too low, Equora proposes funding routes, and the owner approves one in
their own wallet. Equora keeps every loan at or below **35% of the collateral's value**, well inside each
protocol's own limit.

| Source | Collateral | Path to the account |
| --- | --- | --- |
| **XOXNO** on Stellar | XLM | Borrow USDC on Stellar and deposit it directly. |
| **Morpho** on Base | Tokenized stocks | Borrow USDC, then burn and mint through CCTP V2. |
| **Kamino** on Solana | xStocks | Borrow USDC, then burn and mint through CCTP V2. |

### 5. Watching the risk

A worker (`pnpm monitor`) scans every owner on an interval. It flags loans near liquidation or over Equora's
cap, stale prices, idle collateral, payments that were signed but never landed, and bridge transfers that are
blocked or slow. Where it is safe, it recovers on its own: it releases stuck signing slots, reconciles payments
that never reached the chain, and marks grants revoked outside the app. Everything else comes with exact steps.
See [docs/RECOVERY.md](docs/RECOVERY.md).

### 6. An assistant with typed tools

The owner can ask an assistant (Groq, `openai/gpt-oss-120b`) about their accounts. It works through seven typed,
read-mostly tools: `get_accounts`, `get_grant`, `preview_payment`, `create_payment_request`,
`get_payment_status`, `compare_funding_routes` and `get_position_risk`. It can draft a payment request, but a
chat payment always waits for the owner's approval. It never sees keys and cannot sign.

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
  SVC -- delegate_pay --> CA
  KEY -.-> SVC
  AG --> SVC
  W1 -- owner signs --> XO
  Base --> CCTP --> CA
  Sol --> CCTP
  MON --> DB
  MON --> CA
  MON --> XO
  BR --> CCTP
```

The owner's wallets sign every owner action. The server only ever signs `delegate_pay`, with the one grant key
it holds sealed at rest, and the contract still checks every rule.

### Repository layout

| Path | Contents |
| --- | --- |
| [`contracts/credit-account`](contracts/credit-account/src/lib.rs) | The Soroban credit-account contract and its tests. |
| [`contracts/spending-vault`](contracts/spending-vault/src/lib.rs) | The earlier single-delegate vault, kept for reference. |
| [`apps/web`](apps/web) | Next.js 16 app: home, accounts console, markets, Base, Solana, transfers, API routes. |
| [`apps/worker`](apps/worker/src) | Bridge worker (`main.ts`) and risk monitor (`monitor.ts`). |
| [`packages/credit`](packages/credit/src) | Credit service, Postgres store, funding routes, monitor and recovery. |
| [`packages/lending`](packages/lending/src) | Morpho, Kamino and XOXNO adapters. |
| [`packages/risk`](packages/risk/src) | Rule-based risk: alerts, stress scenarios, per-protocol checks. |
| [`packages/bridge`](packages/bridge/src) | CCTP V2 between Base, Solana and Stellar. |
| [`packages/config`](packages/config/src) | Verified market routes. |
| [`packages/db`](packages/db/src), [`packages/workflows`](packages/workflows/src) | Transfer tracking and its state machine. |
| [`scripts`](scripts) | Verifiers and live testnet end-to-end runs. |
| [`evidence`](evidence) | JSON records written by those runs. |

## Proof on testnet

Every claim above has a live run behind it. Each script signs with throwaway testnet keys and writes a JSON
record to [`evidence/`](evidence). Links go to Stellar Expert.

| Flow | Script | Evidence |
| --- | --- | --- |
| Contract: grants, caps, refusals, revoke, owner withdraw | `pnpm test:credit-account` | [testnet-credit-account.json](evidence/testnet-credit-account.json), contract [`CCUC…LTMY`](https://stellar.expert/explorer/testnet/contract/CCUCEFWNVKTHKCCIMPRXTCKRTKYB77WNZG7CBPOU7JYUPFEHO5JILTMY) |
| Service and API: drafts, idempotent payments, reconciliation | `pnpm test:credit-service`, `pnpm test:credit-api` | [testnet-credit-service.json](evidence/testnet-credit-service.json) |
| Assistant with real tool calls | `pnpm test:agent` | [testnet-agent-run.json](evidence/testnet-agent-run.json) |
| Shortfall funding | `pnpm test:shortfall` | [testnet-shortfall.json](evidence/testnet-shortfall.json) |
| XOXNO: supply, borrow, deposit, agent payment, repay, withdraw | `pnpm test:xoxno` | [testnet-xoxno.json](evidence/testnet-xoxno.json), borrow [`8d23…78cc`](https://stellar.expert/explorer/testnet/tx/8d234024d811690983dc24d54b3c54fe218b5259964bd6911fcd5f5d760778cc), payment [`75d6…4a59`](https://stellar.expert/explorer/testnet/tx/75d623006d354e4f7230ddb068ee9991609617cefd9bd7d6eabe571ddc6d4a59) |
| Risk monitor and recovery | `pnpm test:risk` | [testnet-risk.json](evidence/testnet-risk.json), recovered payment [`8d05…b562`](https://stellar.expert/explorer/testnet/tx/8d0533c661959cc15183a7b02feaf60f1ce1cf90d32a216ba70ab550d40eb562) |
| Stale price: borrowing blocked, repay and withdraw still open | `pnpm test:stale` | [testnet-stale.json](evidence/testnet-stale.json), repay while stale [`4b74…b371`](https://stellar.expert/explorer/testnet/tx/4b740083a9c108f58aaed9e0021ddc195bc3910157c477bbe8365b20cc44b371) |
| CCTP round trip, Base Sepolia ⇄ Stellar | `pnpm test:bridge` | [testnet-roundtrip.json](evidence/testnet-roundtrip.json), Stellar mint [`75af…e68c`](https://stellar.expert/explorer/testnet/tx/75af39deb7ce2a47cb0276764c9b74d8935e6a74daeb42eb1039f8616fd5e68c) |
| CCTP, Solana devnet ⇄ Stellar | `pnpm test:bridge-solana` | [solana-testnet-roundtrip.json](evidence/solana-testnet-roundtrip.json) |

Mainnet market data is read only and verified: [mainnet-market.json](evidence/mainnet-market.json),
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

Everything defaults to **testnet**: Stellar testnet, Base Sepolia and Solana devnet. Mainnet market data is read
only.

### Configuration

All settings live in `apps/web/.env.local`. The full list, with comments, is in [`.env.example`](.env.example).

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Postgres for accounts, payments, transfers and findings. |
| `CREDIT_ENV` | `testnet` (default) or `mainnet`. The Stellar wallet follows it. |
| `BRIDGE_ENV` | `testnet` (default) or `mainnet` for CCTP transfers. |
| `SIGNER_ENCRYPTION_KEY` | 32 random bytes, base64. Seals each grant's key at rest. Server only. |
| `AGENT_DELEGATE_PAYMENTS_ENABLED` | Lets grant keys sign agent payments. Off by default. |
| `AGENT_TOOLS_ENABLED`, `GROQ_API_KEY` | The assistant and its tools. Server only. |
| `NEXT_PUBLIC_BRIM_PROJECT_ID` | Stellar wallets through Brim. Falls back to the Varial extension when unset. |
| `NEXT_PUBLIC_REOWN_PROJECT_ID` | Base wallets through Reown AppKit. |
| `MAINNET_WRITE_ENABLED`, `PILOT_*_ADDRESS` | The mainnet pilot. Off unless enabled and the signed-in wallet is the pilot wallet. |
| `MONITOR_INTERVAL_SECS` | Seconds between monitor passes. |

## Testing

```sh
pnpm test              # unit tests: 16 files, 112 tests
pnpm typecheck         # root and web app
pnpm test:contract     # Soroban contract tests (cargo)
pnpm test:db           # store and worker tests against Postgres
pnpm test:fork         # Morpho lifecycle on a local Base fork (Foundry)
```

The live runs in [Proof on testnet](#proof-on-testnet) need throwaway keys in a git-ignored `.env.testnet`
(`TESTNET_EVM_KEY`, `TESTNET_STELLAR_SECRET`, `TESTNET_SOLANA_SECRET`). Never put a mainnet key there.

## Security model

- **Non-custodial.** The owner's wallets sign every owner action: creating accounts, grants, deposits,
  withdrawals, policy changes, loans. Equora's server never signs for the owner.
- **One narrow server key per grant.** Each grant's delegate key is generated server-side, sealed with
  AES-256-GCM, and only ever used to sign `delegate_pay`. It is never sent to the browser, the assistant or logs.
- **The contract is the authority.** Vendors, caps, windows, end dates, the floor and pause are checked on chain.
  The app previews every payment, but a bypassed app still cannot overspend.
- **Money is never locked.** Owner withdraw ignores pause and the floor. Repay and withdraw on lending protocols
  are never blocked by Equora, even when prices are stale.
- **Wallet sign-in.** Both wallets prove ownership by signing a message (SEP-53 on Stellar, EIP-191 on Base);
  no email or password.
- **Mainnet behind a switch.** Mainnet writes need `MAINNET_WRITE_ENABLED` *and* the pilot wallet, with small
  amount caps.

## Status and limitations

- **Testnet first.** Credit accounts, agent payments, XOXNO borrowing and transfers run on test networks. A small
  mainnet pilot exists behind the switch above.
- **Not audited.** Neither contract has had a third-party audit.
- **Monitor is rule-based.** No model makes risk decisions; the assistant only explains and drafts.
- **Fixed windows.** Window caps reset at window boundaries, so a full cap can be spent just before and again just
  after one.
- **Public RPCs** are used when no RPC URL is set. They are slow and rate limited, especially on Solana.

## Built with

[Stellar](https://stellar.org) and Soroban · [XOXNO](https://xoxno.com) ·
[Morpho](https://morpho.org) · [Kamino](https://kamino.finance) ·
[Circle CCTP V2](https://developers.circle.com/cctp) · [Brim](https://brim.3rike.com) ·
[Reown AppKit](https://reown.com) · [Groq](https://groq.com) · Next.js · Postgres
