/**
 * TESTNET end to end through the running web API and worker, with this script playing both wallets.
 * Needs: the web app at APP (default http://localhost:3123) with DATABASE_URL, a worker without a
 * relayer, and funded throwaway keys in .env.testnet.
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { Keypair, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { cctp } from "../packages/config/src/index";

setDefaultAutoSelectFamilyAttemptTimeout(2000);
process.loadEnvFile(".env.testnet");
const APP = process.env.APP ?? "http://localhost:3123";
const net = cctp.testnet;
const evm = privateKeyToAccount(process.env.TESTNET_EVM_KEY as `0x${string}`);
const stellar = Keypair.fromSecret(process.env.TESTNET_STELLAR_SECRET!);
const transport = http(net.base.rpc, { retryCount: 5, retryDelay: 1000 });
const base = createPublicClient({ chain: baseSepolia, transport });
const wallet = createWalletClient({ chain: baseSepolia, transport, account: evm });
const server = new rpc.Server(net.stellar.rpc);
let cookie = "";

async function api(path: string, body?: unknown): Promise<any> {
  const res = await fetch(APP + path, {
    method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
    headers: { cookie, origin: APP, "content-type": "application/json" },
  });
  const data: any = await res.json();
  if (!res.ok) throw new Error(`${path}: ${res.status} ${data.error}`);
  const set = res.headers.get("set-cookie");
  if (set) cookie = set.split(";")[0]!;
  return data;
}
async function signIn() {
  const { nonce, message } = await api("/api/auth/challenge", { base: evm.address, stellar: stellar.publicKey() });
  const digest = createHash("sha256").update(`Stellar Signed Message:\n${message}`).digest();
  await api("/api/auth/verify", { nonce, baseSignature: await evm.signMessage({ message }), stellarSignature: Buffer.from(stellar.sign(digest)).toString("base64") });
}

async function sendBase(call: { to: `0x${string}`; data: `0x${string}` }, onHash?: (h: string) => Promise<unknown>) {
  await base.call({ account: evm, to: call.to, data: call.data });
  const hash = await wallet.sendTransaction({ to: call.to, data: call.data });
  await onHash?.(hash);
  const receipt = await base.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (receipt.status !== "success") throw new Error(`reverted: ${hash}`);
  // Public RPC nodes lag each other; wait before building on this state.
  await new Promise((r) => setTimeout(r, 4000));
  return hash;
}
async function sendStellar(xdr: string, onHash?: (h: string) => Promise<unknown>) {
  const tx = TransactionBuilder.fromXDR(xdr, net.stellar.passphrase);
  tx.sign(stellar);
  const hash = Buffer.from(tx.hash()).toString("hex");
  await onHash?.(hash);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error(`rejected: ${hash}`);
  const result = await server.pollTransaction(hash, { attempts: 60 });
  if (result.status !== "SUCCESS") throw new Error(`${result.status}: ${hash}`);
  return hash;
}
async function until(id: string, state: string) {
  for (let last = "", i = 0; i < 720; i++) {
    const t = (await api("/api/transfers")).find((x: any) => x.id === id);
    if (t.state !== last) console.log(`  ${(last = t.state)}`);
    if (t.state === state) return t;
    if (t.state === "BLOCKED" || t.state === "BURN_FAILED") throw new Error(t.error);
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error(`timed out waiting for ${state}`);
}

async function run(direction: "to_stellar" | "to_base") {
  console.log(`\n${direction}`);
  await signIn();
  let id = "";
  const register = async (burnTx: string) => { id = (await api("/api/transfers", { direction, burnTx })).id; console.log(`  burn ${burnTx}`); };
  const body = { direction, amount: "1" };
  if (direction === "to_stellar") {
    const { calls } = await api("/api/bridge/burn", body);
    await sendBase(calls[0]);
    await sendBase(calls[1], register);
  } else {
    await sendStellar((await api("/api/bridge/burn", { ...body, step: "approve" })).xdr);
    await sendStellar((await api("/api/bridge/burn", { ...body, step: "burn" })).xdr, register);
  }
  await until(id, "ATTESTED");
  await signIn();
  const prepared = await api(`/api/transfers/${id}/mint`);
  const report = (mintTx: string) => api(`/api/transfers/${id}/mint`, { mintTx });
  if (prepared.xdr) await sendStellar(prepared.xdr, report);
  else await sendBase(prepared.call, report);
  const final = await until(id, "COMPLETE");
  return { id, direction, burnTx: final.burnTx, mintTx: final.mintTx };
}

const results = [await run("to_base"), await run("to_stellar")];
writeFileSync("evidence/testnet-tracker.json", JSON.stringify({ observedAt: new Date().toISOString(), transfers: results }, null, 2) + "\n");
console.log("\nBoth directions complete. Evidence: evidence/testnet-tracker.json");
