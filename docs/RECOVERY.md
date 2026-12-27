# Recovery without Equora

Equora holds no keys that can move your funds. Your wallet signs every owner action, and each
contract below accepts that signature directly. If the Equora site, its database, its worker or
its model is down, you can still do everything on this page with the Stellar CLI or the XOXNO SDK.
Nothing here needs Equora's server.

Networks: Stellar testnet uses `--network testnet`; mainnet uses `--network mainnet`. Amounts are
raw units: Stellar USDC and XLM have 7 decimals (1 USDC = `10000000`). In the commands below,
`<you>` is a Stellar CLI identity for your own wallet (`stellar keys add` or a hardware signer).

## 1. Credit account (Soroban)

Your account contract's address is on the Accounts page and in its deploy transaction. The source
is `contracts/credit-account/src/lib.rs`.

| Need | Call | Notes |
|---|---|---|
| Read it | `get_account`, `get_policy`, `get_balance`, `get_grant --grant_id N` | Read-only, no signature. |
| Take your USDC out | `owner_withdraw --amount <raw>` | Always open to the owner: paused or not, whatever the grants or the floor. Pays only the owner. On accounts with intents it is limited to cash not reserved for an open intent: cancel the intent first. |
| Read an intent | `get_intent --intent_id N`, `preview_settlement --intent_id N` | Its state, reservation, deadline, and the reason it cannot settle now (`blocker`, 0 if it can). |
| Free an intent's cash | `cancel_intent --intent_id N` | Owner only, any unsettled intent. Its reservation returns to free cash and its budget commitment is released. Nothing is paid. |
| Free a dead intent's cash | `release_intent --intent_id N` | Anyone, once the intent can never settle: past its deadline, or its grant revoked, expired or changed, or the account policy changed. Nothing is paid. |
| Stop all agents now | `set_account_policy --expected_revision <r> --paused true --floor <f> --window_cap <c>` | Read `get_policy` first for `revision`, `floor` and `window_cap`, and pass them back unchanged. The console's **Pause on chain** button signs this same call. |
| Stop one agent | `revoke_grant --grant_id <id> --expected_revision <r>` | Permanent. `r` is the grant's `revision` from `get_grant`. |

If an account sits untouched long enough for its storage to be archived, nothing is lost: on Protocol 23 the
network restores archived entries when the next call touches them, and every write extends their lifetime again
(`an_archived_account_comes_back_exactly_as_it_was` in the contract tests). Older RPC clients may need to simulate
the call first so the restore is included.

```sh
stellar contract invoke --id <ACCOUNT_CONTRACT> --source <you> --network testnet -- get_account
stellar contract invoke --id <ACCOUNT_CONTRACT> --source <you> --network testnet -- owner_withdraw --amount 10000000
stellar contract invoke --id <ACCOUNT_CONTRACT> --source <you> --network testnet -- revoke_grant --grant_id 1 --expected_revision 1
```

A revocation made this way is enforced by the contract at once. Equora's database learns of it on
the risk monitor's next pass ("Grant revoked outside the app"), and until then the contract refuses
the agent's payments anyway. This is tested in `pnpm test:risk`.

## 2. XOXNO loan (native Stellar, no bridge)

XOXNO is an independent protocol. Equora only builds transactions for you. Its contracts come from
the official SDK manifest (`getStellarDeployment` in `@xoxno/sdk-js/stellar-lending`):

| | Mainnet | Testnet |
|---|---|---|
| Controller | `CAUCMIN5KSXEVZ7NMXR3LZATGD5EFIEUI5XWTFLYRO2R5OTXI22WE5JX` | `CCXRWJ6SIU2WPFEGLFGJVITPL57QAYIMIO6OAM2NBGNDQSSCK2FFV3F3` |
| Position NFT | `CAWCSG77AY2W24QZ6ZXLHZU4UXEFHZBM6EI4A4IF7JB5CTY4XND3TI6C` | `CDVN5JU675MEDPVRPCYC45AHFC275UH57WEU5OTFE4WFGZBNN7HTLPSY` |

Find your account number from the position NFT: call `balance --owner <you>`, then
`get_owner_token_id --owner <you> --index 0`. Read the position with the controller's
`get_borrow_amount`, `get_collateral_amount` and `get_health_factor`.

To repay and withdraw without Equora, use XOXNO's own app, or the SDK builders Equora itself uses:

```ts
import { rpc } from "@stellar/stellar-sdk";
import { STELLAR_WITHDRAW_ALL, buildStellarRepayTx, buildStellarWithdrawTx, getStellarDeployment, prepareStellarBuiltTx } from "@xoxno/sdk-js/stellar-lending";

const network = "testnet"; // or "mainnet"
const dep = getStellarDeployment(network);
const server = new rpc.Server(dep.sorobanRpcUrl);
const opts = async () => ({ network, caller: YOU, sourceSequence: (await server.getAccount(YOU)).sequenceNumber(), controllerAddress: dep.lendingController });
const USDC = "<USDC SAC>"; // testnet CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA, mainnet CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75
const XLM = "<XLM SAC>";   // testnet CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC, mainnet CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA

// Repay a little over the debt; XOXNO refunds the excess.
const repay = await prepareStellarBuiltTx(server, buildStellarRepayTx(await opts(), { hubId: 1, asset: USDC, amount: "<debt + 0.1%>", accountNonce: "<account>" }), { network, invokedContractId: dep.lendingController });
// Then, once get_borrow_amount reads 0:
const withdraw = await prepareStellarBuiltTx(server, buildStellarWithdrawTx(await opts(), { hubId: 1, asset: XLM, amount: STELLAR_WITHDRAW_ALL, accountNonce: "<account>" }), { network, invokedContractId: dep.lendingController });
// Sign each with your wallet and submit.
```

XOXNO can liquidate your XLM if its value falls. Equora cannot stop that. It only warns you
("Risk and recovery" on the Accounts page) and shows hypothetical price falls.

## 3. A bridge transfer (Circle CCTP)

A burn that has happened cannot be undone, and **you must not burn again**. The USDC is claimable
on the destination chain with the burn's attestation, which anyone can submit:

1. Fetch the attestation from Circle's Iris API: `https://iris-api.circle.com/v2/messages/<source domain>?transactionHash=<burn tx>`
   (testnet: `iris-api-sandbox.circle.com`). Wait until `status` is `complete`.
2. On Stellar, call the forwarder's `mint_and_forward --message <hex> --attestation <hex>`
   (mainnet forwarder `CBZL2IH7F6BIDAA3WBNXYKIXSATJGMSW7K5P5MJ6STX5RXN47TZJDF5T`, testnet
   `CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ`; see `packages/config/src/index.ts`).
   On Base, call `receiveMessage(message, attestation)` on Circle's MessageTransmitter.

A message can be received only once, so a second submission fails harmlessly. In the app, open
Transfers: the worker keeps retrying, and "Receive USDC" on the transfer lets you submit the mint yourself.

## 4. What Equora settles on its own, and what it never does

The risk monitor (`pnpm monitor`, and "Check now" on the Accounts page) is rule-based and uses no
model. It watches every owner with a credit account or a Stellar + Base pair proven at sign-in,
including that owner's Base Morpho loan and CCTP transfers. It may:

- hand a payment back to you when its signer stopped before signing: no hash was stored, so
  nothing was sent. You approve it again, and it pays once;
- settle a sent payment from chain. A payment is marked failed only when its transaction is past
  its 120-second validity and still not found, within the RPC's history. Older than that, it stays
  "unknown" and you are told to check the explorer and not pay again;
- mark a grant revoked when the contract shows it revoked.

It never borrows, repays, sells collateral, signs for you or retries a payment.

The treasury agent, when you start it, may also open an intent for a bill you signed, reserve free
cash for it and settle it once it is fully funded, each with that grant's key and only if the grant's
action flags allow it. It never borrows, sells, repays or withdraws. To stop it without Equora,
revoke its grant (`revoke_grant` above): any intent it opened then becomes releasable, and
`release_intent` or `cancel_intent` returns the reserved cash. When XOXNO's price is
stale, new borrowing and new collateral are refused, but repaying and withdrawing are not. If a source cannot
be read, its findings say so ("Could not read …"), nothing about it is treated as safe or zero, and
its earlier findings are kept until it reads again.

## 5. Receipts you can check yourself

Every claim in `evidence/` names a real testnet transaction. Open it on
`https://stellar.expert/explorer/testnet/tx/<hash>`:

- `testnet-credit-account.json`: deploy, grant, delegated payment, denials, revocation.
- `testnet-intents.json`: a 5 USDC intent reserved 2 + 3, settled once by the delegate, every refusal, a
  third-party release after revocation and an owner cancel. `testnet-intent-service.json`,
  `testnet-intent-api.json` and `testnet-intent-agent.json` run the same flow through the service, the HTTP API
  and the assistant. `testnet-intent-loan.json` funds 3 of the 5 with a XOXNO loan to the owner's wallet, settles,
  then repays the loan in full and withdraws the XLM.
- `testnet-shortfall.json`: a short payment, its funding proposal and the owner's top-up.
- `testnet-xoxno.json`: supply, borrow, top-up, payment, full repay and full withdraw on XOXNO.
- `testnet-risk.json`: an off-app revocation, signer recovery, a stale read, and XOXNO stress.
- `testnet-stale.json`: with XOXNO's price reported stale, borrowing and supplying are refused while
  repaying in full and withdrawing all XLM still work. The staleness is injected by a local RPC proxy;
  positions and transactions are real.
