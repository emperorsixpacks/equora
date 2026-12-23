/** Read-only check of CCTP V2 Base <-> Stellar on mainnet and testnet. Signs nothing. */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { writeFileSync } from "node:fs";
import { Asset, contract, rpc } from "@stellar/stellar-sdk";
import { createPublicClient, http, parseAbi, pad } from "viem";
import { cctp } from "../packages/config/src/index";
import { contractIdBytes32 } from "../packages/bridge/src/index";

setDefaultAutoSelectFamilyAttemptTimeout(2000); // slow links exceed Node's 250ms default

const report: Record<string, unknown> = { observedAt: new Date().toISOString() };
let failed = 0;
const check = (ok: boolean, label: string) => { console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); if (!ok) failed++; };
const attempt = async <T>(label: string, fn: () => Promise<T>): Promise<T | undefined> => {
  for (let i = 1; ; i++) {
    try { return await fn(); }
    catch (e) {
      if (i === 3) { check(false, `${label}: ${(e as Error).message.split("\n")[0]}`); return; }
      await new Promise((r) => setTimeout(r, i * 2000));
    }
  }
};

for (const [env, n] of Object.entries(cctp)) {
  console.log(`\n== ${env}`);
  const client = createPublicClient({ transport: http(n.base.rpc, { retryCount: 5, retryDelay: 1000 }) });
  check((await client.getChainId()) === n.base.chainId, `Base chain id ${n.base.chainId}`);
  for (const address of [n.base.tokenMessenger, n.base.messageTransmitter, n.base.usdc])
    check(!!(await client.getCode({ address })), `Base code at ${address}`);
  const domain = await client.readContract({ address: n.base.messageTransmitter, abi: parseAbi(["function localDomain() view returns (uint32)"]), functionName: "localDomain" });
  check(domain === n.base.domain, `Base domain ${domain}`);
  const remote = await client.readContract({ address: n.base.tokenMessenger, abi: parseAbi(["function remoteTokenMessengers(uint32) view returns (bytes32)"]), functionName: "remoteTokenMessengers", args: [n.stellar.domain] });
  check(remote === pad(contractIdBytes32(n.stellar.tokenMessengerMinter)), `Base registers Stellar TokenMessengerMinter for domain ${n.stellar.domain} (${remote})`);

  const server = new rpc.Server(n.stellar.rpc);
  const net = await attempt("Stellar RPC", () => server.getNetwork());
  check(net?.passphrase === n.stellar.passphrase, "Stellar network passphrase");
  const interfaces: Record<string, string[]> = {};
  for (const key of ["tokenMessengerMinter", "messageTransmitter", "forwarder"] as const) {
    const client = await attempt(`Stellar ${key}`, () => contract.Client.from({ contractId: n.stellar[key], rpcUrl: n.stellar.rpc, networkPassphrase: n.stellar.passphrase }));
    if (!client) continue;
    const fns = client.spec.funcs().map((f) => `${f.name.toString()}(${f.inputs.map((i) => `${i.name.toString()}: ${String(i.type.type).replace("scSpecType", "")}`).join(", ")})`);
    interfaces[key] = fns;
    check(fns.length > 0, `Stellar ${key} ${n.stellar[key]} (${fns.length} functions)`);
    for (const f of fns.filter((f) => /^(deposit_for_burn|mint_and_forward)/.test(f))) console.log(`        ${f}`);
  }
  const usdcSac = new Asset("USDC", n.stellar.usdcIssuer).contractId(n.stellar.passphrase);
  await attempt("USDC SAC", () => contract.Client.from({ contractId: usdcSac, rpcUrl: n.stellar.rpc, networkPassphrase: n.stellar.passphrase }).then(() => check(true, `USDC SAC ${usdcSac}`), async () => {
    // A Stellar Asset Contract has no wasm spec; confirm the instance exists instead.
    const { Contract } = await import("@stellar/stellar-sdk");
    const res = await server.getLedgerEntries(new Contract(usdcSac).getFootprint());
    check(res.entries.length === 1, `USDC SAC ${usdcSac}`);
  }));

  const fees: Record<string, unknown> = {};
  for (const [label, path] of [["baseToStellar", `${n.base.domain}/${n.stellar.domain}`], ["stellarToBase", `${n.stellar.domain}/${n.base.domain}`]] as const) {
    const res = await attempt(`Iris fees ${label}`, async () => {
      const r = await fetch(`${n.iris}/v2/burn/USDC/fees/${path}`, { signal: AbortSignal.timeout(20_000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    });
    fees[label] = res;
    if (res) check(true, `fees ${label}: ${JSON.stringify(res)}`);
  }
  report[env] = { ...n, usdcSac, interfaces, fees };
}
writeFileSync("evidence/cctp.json", JSON.stringify(report, null, 2) + "\n");
console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed. Snapshot: evidence/cctp.json");
process.exit(failed ? 1 : 0);
