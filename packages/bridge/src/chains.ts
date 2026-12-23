/** Chain access for the bridge: status reads for the worker and unsigned transactions for owners. */
import { Account, Address, Asset, Contract, Horizon, Keypair, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  createPublicClient, createWalletClient, encodeFunctionData, getAddress, http, keccak256, pad, parseAbi,
  TransactionNotFoundError, TransactionReceiptNotFoundError, type Chain, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia } from "viem/chains";
import { cctp } from "../../config/src/index";
import type { Attested, Direction, Env, Ports, Route, TxStatus } from "../../workflows/src/index";
import { contractIdBytes32, encodeForwardHook, toStellarUnits } from "./index";

export const STANDARD_FINALITY = 2000;
const abi = parseAbi([
  "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)",
  "function receiveMessage(bytes,bytes) returns (bool)",
  "function usedNonces(bytes32) view returns (uint256)",
]);

export function createChains(env: Env, opts: { baseRpc?: string; stellarRpc?: string; relayer?: { evmKey: Hex; stellarSecret: string } } = {}) {
  const net = cctp[env];
  const chain: Chain = env === "mainnet" ? base : baseSepolia;
  const transport = http(opts.baseRpc || net.base.rpc, { retryCount: 4, retryDelay: 800 });
  const evm = createPublicClient({ chain, transport });
  const server = new rpc.Server(opts.stellarRpc || net.stellar.rpc);
  const passphrase = net.stellar.passphrase;
  const asset = new Asset("USDC", net.stellar.usdcIssuer);
  const usdcSac = asset.contractId(passphrase);

  const route: Route = {
    baseDomain: net.base.domain, stellarDomain: net.stellar.domain,
    baseMessenger: pad(net.base.tokenMessenger), baseUsdc: pad(net.base.usdc),
    stellarMessenger: contractIdBytes32(net.stellar.tokenMessengerMinter),
    stellarUsdc: contractIdBytes32(usdcSac), forwarder: contractIdBytes32(net.stellar.forwarder),
  };

  const sc = {
    address: (a: string) => new Address(a).toScVal(),
    i128: (v: bigint) => nativeToScVal(v, { type: "i128" }),
    u32: (v: number) => nativeToScVal(v, { type: "u32" }),
    bytes: (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex.replace(/^0x/, ""), "hex")),
  };

  /** Simulated and assembled, ready for the source account to sign. */
  async function prepare(source: string, op: xdr.Operation) {
    const tx = new TransactionBuilder(await server.getAccount(source), { fee: "1000000", networkPassphrase: passphrase })
      .addOperation(op).setTimeout(300).build();
    return server.prepareTransaction(tx);
  }
  const mintOp = (a: Attested) => new Contract(net.stellar.forwarder).call("mint_and_forward", sc.bytes(a.message), sc.bytes(a.attestation));

  async function baseStatus(hash: Hex): Promise<TxStatus> {
    try { return (await evm.getTransactionReceipt({ hash })).status === "success" ? "success" : "failed"; }
    catch (e) {
      if (e instanceof TransactionReceiptNotFoundError || e instanceof TransactionNotFoundError) return "pending";
      throw e;
    }
  }
  async function stellarStatus(hash: string): Promise<TxStatus> {
    const { status } = await server.getTransaction(hash);
    return status === "SUCCESS" ? "success" : status === "FAILED" ? "failed" : "pending";
  }

  const ports: Ports = {
    burnStatus: (d, hash) => (d === "to_stellar" ? baseStatus(hash as Hex) : stellarStatus(hash)),
    mintStatus: (d, hash) => (d === "to_stellar" ? stellarStatus(hash) : baseStatus(hash as Hex)),
    async attestations(d: Direction, burnTx: string) {
      const domain = d === "to_stellar" ? net.base.domain : net.stellar.domain;
      const res = await fetch(`${net.iris}/v2/messages/${domain}?transactionHash=${burnTx}`, { signal: AbortSignal.timeout(20_000) });
      if (res.status === 404) return [];
      if (!res.ok) throw new Error(`attestation service returned HTTP ${res.status}`);
      const body = (await res.json()) as { messages?: { status: string; message: Hex; attestation: Hex }[] };
      return (body.messages ?? []).filter((m) => m.status === "complete" && m.attestation?.startsWith("0x"))
        .map(({ message, attestation }) => ({ message, attestation }));
    },
    async isMinted(d, nonce) {
      if (d === "to_base")
        return (await evm.readContract({ address: net.base.messageTransmitter, abi, functionName: "usedNonces", args: [nonce as Hex] })) !== 0n;
      // Any funded-or-not source works for a read-only simulation.
      const tx = new TransactionBuilder(new Account(Keypair.random().publicKey(), "0"), { fee: "100", networkPassphrase: passphrase })
        .addOperation(new Contract(net.stellar.messageTransmitter).call("is_nonce_used", sc.bytes(nonce))).setTimeout(30).build();
      const sim = await server.simulateTransaction(tx);
      if (!rpc.Api.isSimulationSuccess(sim)) throw new Error(`nonce check failed: ${sim.error}`);
      return scValToNative(sim.result!.retval) === true;
    },
  };

  if (opts.relayer) {
    if (env !== "testnet") throw new Error("the relayer is testnet-only");
    const account = privateKeyToAccount(opts.relayer.evmKey);
    const wallet = createWalletClient({ chain, transport, account });
    const keypair = Keypair.fromSecret(opts.relayer.stellarSecret);
    ports.relay = async (d, a, onHash) => {
      if (d === "to_stellar") {
        const tx = await prepare(keypair.publicKey(), mintOp(a));
        tx.sign(keypair);
        await onHash(Buffer.from(tx.hash()).toString("hex"));
        await server.sendTransaction(tx);
      } else {
        const request = await wallet.prepareTransactionRequest({ to: net.base.messageTransmitter, data: encodeFunctionData({ abi, functionName: "receiveMessage", args: [a.message, a.attestation] }) });
        const serialized = await wallet.signTransaction(request);
        await onHash(keccak256(serialized));
        await evm.sendRawTransaction({ serializedTransaction: serialized });
      }
    };
  }

  /** Circle's current Standard Transfer fee ceiling, rounded up. */
  async function maxFee(fromDomain: number, toDomain: number, amount: bigint) {
    const res = await fetch(`${net.iris}/v2/burn/USDC/fees/${fromDomain}/${toDomain}`, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`could not read the bridge fee (HTTP ${res.status})`);
    const tier = ((await res.json()) as { finalityThreshold: number; minimumFee: number }[]).find((f) => f.finalityThreshold === STANDARD_FINALITY);
    if (!tier) throw new Error("no fee published for a standard transfer");
    const hundredthsOfBps = BigInt(Math.ceil(tier.minimumFee * 100));
    return (amount * hundredthsOfBps + 999_999n) / 1_000_000n;
  }

  /** A burn to an account that cannot receive could not be completed, so refuse before signing. */
  async function assertCanReceive(stellarAddress: string, amount: bigint) {
    const horizon = new Horizon.Server(env === "mainnet" ? "https://horizon.stellar.org" : "https://horizon-testnet.stellar.org");
    const account = await horizon.loadAccount(stellarAddress).catch(() => { throw new Error("the Stellar account does not exist yet"); });
    const line = account.balances.find((b) => "asset_code" in b && b.asset_code === "USDC" && b.asset_issuer === net.stellar.usdcIssuer) as
      | { balance: string; limit: string; is_authorized?: boolean } | undefined;
    if (!line) throw new Error("the Stellar account has no USDC trustline");
    if (line.is_authorized === false) throw new Error("the Stellar USDC trustline is not authorized");
    const room = Number(line.limit) - Number(line.balance);
    if (room < Number(amount) / 1e6) throw new Error("the Stellar USDC trustline limit is too low");
  }

  return {
    env, chain, route, ports, usdcSac,
    stellarRpcUrl: opts.stellarRpc || net.stellar.rpc,
    passphrase,

    async baseBurnCalls(owner: `0x${string}`, amount: bigint, stellarAddress: string, expiresAt: number) {
      await assertCanReceive(stellarAddress, amount);
      const balance = await evm.readContract({ address: net.base.usdc, abi, functionName: "balanceOf", args: [owner] });
      if (balance < amount) throw new Error("insufficient USDC on Base");
      const fee = await maxFee(net.base.domain, net.stellar.domain, amount);
      const call = (to: Hex, data: Hex, summary: string) =>
        ({ chainId: chain.id, from: getAddress(owner), to, data, value: 0n as const, expiresAt, summary });
      return [
        call(net.base.usdc, encodeFunctionData({ abi, functionName: "approve", args: [net.base.tokenMessenger, amount] }), "Allow Circle to take the USDC"),
        call(net.base.tokenMessenger, encodeFunctionData({
          abi, functionName: "depositForBurnWithHook",
          args: [amount, net.stellar.domain, route.forwarder, net.base.usdc, route.forwarder, fee, STANDARD_FINALITY, encodeForwardHook(stellarAddress)],
        }), "Send USDC to Stellar"),
      ];
    },

    /** Two steps: the burn can only be simulated after the approval is on chain. */
    async stellarBurnTx(step: "approve" | "burn", stellarAddress: string, amount: bigint, baseAddress: `0x${string}`) {
      const units = toStellarUnits(amount);
      if (step === "approve") {
        const { sequence } = await server.getLatestLedger();
        return (await prepare(stellarAddress, new Contract(usdcSac).call("approve",
          sc.address(stellarAddress), sc.address(net.stellar.tokenMessengerMinter), sc.i128(units), sc.u32(sequence + 2_000)))).toXDR();
      }
      const fee = toStellarUnits(await maxFee(net.stellar.domain, net.base.domain, amount));
      return (await prepare(stellarAddress, new Contract(net.stellar.tokenMessengerMinter).call("deposit_for_burn",
        sc.address(stellarAddress), sc.i128(units), sc.u32(net.base.domain), sc.bytes(pad(baseAddress)), sc.address(usdcSac),
        sc.bytes(pad("0x00")), sc.i128(fee), sc.u32(STANDARD_FINALITY)))).toXDR();
    },

    baseMintCall(owner: `0x${string}`, a: Attested, expiresAt: number) {
      return {
        chainId: chain.id, from: getAddress(owner), to: net.base.messageTransmitter as Hex, value: 0n as const, expiresAt,
        data: encodeFunctionData({ abi, functionName: "receiveMessage", args: [a.message, a.attestation] }), summary: "Receive USDC on Base",
      };
    },
    stellarMintTx: async (stellarAddress: string, a: Attested) => (await prepare(stellarAddress, mintOp(a))).toXDR(),
  };
}
export type Chains = ReturnType<typeof createChains>;
