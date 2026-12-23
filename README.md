# Equora

Borrow USDC against tokenized S&P 500 exposure (deSPXA on Morpho Blue, Base) and use it on Stellar,
then bridge back, repay and recover the collateral. Equora runs no lending pool and takes no custody.

**Status:** verification, bridge, Morpho adapter, spending vault (testnet) and a first web app. No mainnet transaction has been signed.

```sh
pnpm install
pnpm test && pnpm typecheck
pnpm verify:market   # read-only: Morpho market on Base mainnet -> evidence/mainnet-market.json
pnpm verify:cctp     # read-only: CCTP V2 on mainnet and testnet -> evidence/cctp.json
pnpm test:bridge     # signs on TESTNET only, with throwaway keys in .env.testnet
pnpm test:fork       # Morpho lifecycle on a local Base fork (needs Foundry)
```

## Fork tests

`test:fork` starts `anvil` from `~/.foundry/bin` on port 8546, forked at Base block 74100190
(override with `FORK_BLOCK` or `BASE_RPC_URL`). The borrower is a random address funded by impersonating
the Morpho core. This exercises the real contracts; it says nothing about live eligibility or liquidity.

Install Foundry with <https://foundry.paradigm.xyz>, then run `foundryup`.

## Spending vault (Soroban)

[contracts/spending-vault](contracts/spending-vault/src/lib.rs): one owner, one token, one delegate with a
per-payment cap, a fixed-window quota, an expiry and a recipient list. No admin, no upgrade. Not audited.

```sh
pnpm test:contract    # unit and property tests
pnpm build:contract   # needs stellar-cli 30+ (on PATH, or a binary at .tools/stellar)
pnpm test:vault       # deploys to Stellar TESTNET and records evidence/testnet-vault.json
```

- Editing or revoking a policy does not reset what was spent in the running window.
- Fixed windows allow a full quota just before a boundary and another just after.
- The delegate pause stays on across policy changes until the owner lifts it.
- The constructor cannot tell whether a token is really USDC: check `get_token` after deploying.
- Refused payments in the testnet evidence are network simulations, not submitted transactions.

## Web app

```sh
pnpm dev     # http://localhost:3000
pnpm build
```

Shows the live market, connects a Base and a Stellar wallet, proves ownership of both, and prepares
supply, borrow, repay and withdraw calls for the wallet to sign. Call preparation is **off** by default
(see `.env.example`). Sign-in state is held in memory, so run a single server process.

Not built yet: CCTP transfer tracker, vault screen, database and worker.
