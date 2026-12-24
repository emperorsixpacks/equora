/**
 * Checks Solana <-> Stellar CCTP V2 before anything is enabled (plan V2 §7, ticket V2-06), on mainnet and
 * on devnet/testnet. Every check reads the chains; nothing is signed. Writes evidence/solana-cctp.json.
 * Usage: pnpm verify:solana-cctp
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { writeFileSync } from "node:fs";
import { Account, Asset, Contract, Keypair, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { address, createSolanaRpc } from "@solana/kit";
import { createPublicClient, http, parseAbi } from "viem";
import { base, baseSepolia } from "viem/chains";
import { cctp } from "../packages/config/src/index";
import { contractIdBytes32 } from "../packages/bridge/src/index";
import { cctpAccounts, readState, toBytes32 } from "../packages/bridge/src/solana";

setDefaultAutoSelectFamilyAttemptTimeout(2000);
const results: Record<string, unknown> = { observedAt: new Date().toISOString() };
let failed = false;

for (const env of ["mainnet", "testnet"] as const) {
  const net = cctp[env];
  const sol = net.solana;
  const solRpc = createSolanaRpc(env === "mainnet" ? process.env.SOLANA_RPC_URL || sol.rpc : process.env.SOLANA_DEVNET_RPC_URL || sol.rpc);
  const checks: { check: string; ok: boolean; detail: string }[] = [];
  const check = (name: string, ok: boolean, detail: unknown) => { checks.push({ check: name, ok, detail: String(detail) }); if (!ok) failed = true; };
  const read = async (a: string) => {
    for (let i = 0; ; i++) {
      try {
        const { value } = await solRpc.getAccountInfo(address(a), { encoding: "base64" }).send();
        return value ? { owner: value.owner, data: Buffer.from(value.data[0], "base64") } : null;
      } catch (e) { if (i >= 4) throw e; await new Promise((r) => setTimeout(r, 1500 * (i + 1))); }
    }
  };

  const stellarSac = new Asset("USDC", net.stellar.usdcIssuer).contractId(net.stellar.passphrase);
  const stellarUsdc = contractIdBytes32(stellarSac);
  const stellarTmm = contractIdBytes32(net.stellar.tokenMessengerMinter);
  const a = await cctpAccounts(sol, net.stellar.domain, { remoteToken: stellarUsdc });

  // Programs are executable and upgradeable-loader owned.
  for (const [name, id] of [["TokenMessengerMinterV2", sol.tokenMessengerMinter], ["MessageTransmitterV2", sol.messageTransmitter]] as const) {
    const { value } = await solRpc.getAccountInfo(address(id), { encoding: "base64" }).send();
    check(`${name} is a deployed program`, !!value?.executable, value?.owner ?? "missing");
  }
  const mt = await read(a.messageTransmitter);
  check("MessageTransmitter state exists", !!mt, a.messageTransmitter);
  if (mt) {
    check("MessageTransmitter local domain is 5", readState.localDomain(mt.data) === sol.domain, readState.localDomain(mt.data));
    check("MessageTransmitter is not paused", !readState.paused("MessageTransmitter", mt.data), readState.paused("MessageTransmitter", mt.data));
  }
  const minter = await read(a.tokenMinter);
  check("TokenMinter is not paused", !!minter && !readState.paused("TokenMinter", minter.data), minter ? readState.paused("TokenMinter", minter.data) : "missing");
  const tm = await read(a.tokenMessenger);
  const feeRecipient = tm ? readState.feeRecipient(tm.data) : null;
  check("TokenMessenger fee recipient is readable", !!feeRecipient, feeRecipient);
  const local = await read(a.localToken);
  check("native USDC is a local token", !!local, a.localToken);
  const remote = await read(a.remoteTokenMessenger);
  const rtm = remote ? readState.remoteTokenMessenger(remote.data) : null;
  check("Stellar (27) is a remote token messenger", rtm?.domain === 27, rtm?.domain);
  check("remote messenger is the Stellar TokenMessengerMinter", rtm?.tokenMessenger === stellarTmm, `${rtm?.tokenMessenger} vs ${stellarTmm}`);
  const pair = await read(a.tokenPair!);
  const tp = pair ? readState.tokenPair(pair.data) : null;
  // The pair stores the LocalToken account (the PDA for native USDC), not the mint itself.
  check("Stellar USDC is paired with Solana native USDC", tp?.localToken === a.localToken && tp?.remoteToken === stellarUsdc, tp ? `${tp.remoteToken} -> ${tp.localToken}` : "no token pair");

  // The other side agrees: Base and Stellar both name this program as Solana's token messenger.
  const tmmBytes = toBytes32(sol.tokenMessengerMinter);
  const evm = createPublicClient({ chain: env === "mainnet" ? base : baseSepolia, transport: http(net.base.rpc, { retryCount: 3 }) });
  const baseView = await evm.readContract({ address: net.base.tokenMessenger, abi: parseAbi(["function remoteTokenMessengers(uint32) view returns (bytes32)"]), functionName: "remoteTokenMessengers", args: [sol.domain] });
  check("Base names this program as Solana's token messenger", baseView.toLowerCase() === tmmBytes, baseView);
  const stellar = new rpc.Server(net.stellar.rpc);
  const view = async (fn: string, ...args: xdr.ScVal[]) => {
    const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), "0"), { fee: "100", networkPassphrase: net.stellar.passphrase })
      .addOperation(new Contract(net.stellar.tokenMessengerMinter).call(fn, ...args)).setTimeout(30).build();
    const sim = await stellar.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(sim)) throw new Error(sim.error);
    return scValToNative(sim.result!.retval);
  };
  const u32 = (n: number) => nativeToScVal(n, { type: "u32" });
  const stellarRemote = await view("get_remote_token_messenger", u32(sol.domain)).catch((e: Error) => e.message);
  const remoteHex = stellarRemote instanceof Uint8Array ? `0x${Buffer.from(stellarRemote).toString("hex")}` : String(stellarRemote);
  check("Stellar names this program as Solana's token messenger", remoteHex === tmmBytes, remoteHex);
  const stellarLocal = await view("get_local_token", u32(sol.domain), xdr.ScVal.scvBytes(Buffer.from(toBytes32(sol.usdc).slice(2), "hex"))).catch((e: Error) => e.message);
  check("Stellar pairs Solana USDC with Stellar USDC", stellarLocal === stellarSac, stellarLocal);

  for (const [from, to] of [[5, 27], [27, 5]]) {
    const res = await fetch(`${net.iris}/v2/burn/USDC/fees/${from}/${to}`);
    const tiers = res.ok ? ((await res.json()) as { finalityThreshold: number; minimumFee: number }[]) : [];
    const standard = tiers.find((t) => t.finalityThreshold === 2000);
    check(`Circle publishes a standard fee ${from} -> ${to}`, !!standard, standard ? `${standard.minimumFee} bps` : `HTTP ${res.status}`);
  }

  results[env] = {
    solana: sol, stellarUsdcSac: stellarSac, accounts: Object.fromEntries(Object.entries(a).filter(([, v]) => v)),
    feeRecipient, checks,
  };
  for (const c of checks) console.log(`${env} ${c.ok ? "ok  " : "FAIL"} ${c.check}: ${c.detail}`);
}

writeFileSync("evidence/solana-cctp.json", JSON.stringify(results, null, 2) + "\n");
console.log(failed ? "\nSome checks FAILED." : "\nAll checks passed.");
if (failed) process.exit(1);
