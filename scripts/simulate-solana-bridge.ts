/**
 * Simulates a mainnet Solana -> Stellar burn (deposit_for_burn_with_hook) with the app's own builder, from
 * a wallet that already holds native USDC, to a Stellar account with a USDC trustline. Nothing is signed or
 * sent: simulation runs without signature checks. Third-party addresses are not stored in the evidence.
 * Usage: pnpm simulate:solana-bridge
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { writeFileSync } from "node:fs";
import { address, createSolanaRpc, generateKeyPairSigner } from "@solana/kit";
import { Obligation } from "@kamino-finance/klend-sdk";
import { KLEND_PROGRAM, XSTOCKS_MARKET } from "../packages/config/src/markets";
import { createChains } from "../packages/bridge/src/chains";
import { cctp } from "../packages/config/src/index";

setDefaultAutoSelectFamilyAttemptTimeout(2000);
const net = cctp.mainnet;
const chains = createChains("mainnet", { solanaRpc: process.env.SOLANA_RPC_URL });
const sol = createSolanaRpc(process.env.SOLANA_RPC_URL || net.solana.rpc);

// A real wallet holding at least 1 native USDC and some SOL: Kamino xStocks borrowers are a public list.
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const keys = (await sol.getProgramAccounts(address(KLEND_PROGRAM), {
  encoding: "base64", dataSlice: { offset: 0, length: 0 },
  filters: [{ dataSize: 3344n }, { memcmp: { offset: 32n, bytes: XSTOCKS_MARKET as never, encoding: "base58" } }],
}).send()).map((o) => o.pubkey);
let holder = "";
let account = { address: "", exists: false, balance: 0n };
for (let i = 0; i < keys.length && !holder; i += 50) {
  const batch = await sol.getMultipleAccounts(keys.slice(i, i + 50), { encoding: "base64" }).send();
  for (const acc of batch.value) {
    if (!acc) continue;
    const owner = Obligation.decode(Buffer.from((acc.data as [string, string])[0], "base64")).owner;
    const usdc = await chains.solanaUsdcAccount(owner);
    await pause(150);
    if (usdc.balance < 1_000_000n) continue;
    if ((await sol.getBalance(address(owner)).send()).value < 10_000_000n) continue;
    holder = owner; account = usdc; break;
  }
}
if (!holder) throw new Error("no USDC holder found among Kamino borrowers");
console.log(`found a wallet with ${Number(account.balance) / 1e6} USDC`);

// Any Stellar account that holds USDC can receive.
const res = await fetch(`https://horizon.stellar.org/accounts?asset=USDC:${net.stellar.usdcIssuer}&limit=5`);
const records = ((await res.json()) as { _embedded: { records: { account_id: string; balances: { asset_code?: string; balance: string; limit?: string }[] }[] } })._embedded.records;
const G = records.find((r) => r.balances.some((b) => b.asset_code === "USDC" && Number(b.limit) - Number(b.balance) > 10))!.account_id;

const event = await generateKeyPairSigner();
const amount = account.balance < 1_000_000n ? account.balance : 1_000_000n;
const result: Record<string, unknown> = { observedAt: new Date().toISOString(), network: "solana-mainnet -> stellar-public", amountRaw: amount.toString() };
try {
  const tx = await chains.solanaBurnTx(holder, event.address, amount, G);
  result.simulated = true;
  result.unitsConsumed = tx.unitsConsumed;
  result.transactionBytes = Buffer.from(tx.transaction, "base64").length;
  console.log(`simulated: ${tx.unitsConsumed} compute units, ${result.transactionBytes} bytes`);
} catch (e) {
  result.simulated = false;
  result.error = (e as Error).message;
  console.log(`FAILED: ${result.error}`);
}
writeFileSync("evidence/solana-bridge-simulation.json", JSON.stringify(result, null, 2) + "\n");
if (!result.simulated) process.exit(1);
