/** Chain access for the bridge: status reads for the worker and unsigned transactions for owners. */
import { Account, Address, Asset, Contract, Horizon, Keypair, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  createPublicClient, createWalletClient, encodeFunctionData, getAddress, http, keccak256, pad, parseAbi,
  TransactionNotFoundError, TransactionReceiptNotFoundError, type Chain, type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base, baseSepolia } from "viem/chains";
import { cctp } from "../../config/src/index";
import {
  address as solAddress, appendTransactionMessageInstructions, compileTransaction, createNoopSigner, createSolanaRpc,
  createTransactionMessage, getBase64EncodedWireTransaction, pipe, setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash, type Instruction, type Signature,
} from "@solana/kit";
import { sourceChain, destinationChain, type Attested, type Direction, type Env, type Ports, type Route, type TxStatus } from "../../workflows/src/index";
import { contractIdBytes32, decodeBurnMessage, encodeForwardHook, toStellarUnits } from "./index";
import { bridgePrograms, cctpAccounts, createUsdcAccount, depositForBurnWithHook, readState, receiveMessage, toBytes32, usdcAccount } from "./solana";

export const STANDARD_FINALITY = 2000;
const abi = parseAbi([
  "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)",
  "function receiveMessage(bytes,bytes) returns (bool)",
  "function usedNonces(bytes32) view returns (uint256)",
]);

export function createChains(env: Env, opts: { baseRpc?: string; stellarRpc?: string; solanaRpc?: string; relayer?: { evmKey: Hex; stellarSecret: string } } = {}) {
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
    solanaDomain: net.solana.domain, solanaMessenger: toBytes32(net.solana.tokenMessengerMinter), solanaUsdc: toBytes32(net.solana.usdc),
  };
  const sol = createSolanaRpc(opts.solanaRpc || net.solana.rpc);
  const domainOf = { base: net.base.domain, stellar: net.stellar.domain, solana: net.solana.domain } as const;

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

  async function solanaStatus(signature: string): Promise<TxStatus> {
    const { value } = await sol.getSignatureStatuses([signature as Signature], { searchTransactionHistory: true }).send();
    const s = value[0];
    if (!s) return "pending";
    if (s.err) return "failed";
    return s.confirmationStatus === "processed" ? "pending" : "success";
  }
  const statusOn = (chainName: "base" | "stellar" | "solana", hash: string) =>
    chainName === "base" ? baseStatus(hash as Hex) : chainName === "solana" ? solanaStatus(hash) : stellarStatus(hash);

  const ports: Ports = {
    burnStatus: (d, hash) => statusOn(sourceChain(d), hash),
    mintStatus: (d, hash) => statusOn(destinationChain(d), hash),
    async attestations(d: Direction, burnTx: string) {
      const domain = domainOf[sourceChain(d)];
      const res = await fetch(`${net.iris}/v2/messages/${domain}?transactionHash=${burnTx}`, { signal: AbortSignal.timeout(20_000) });
      if (res.status === 404) return [];
      if (!res.ok) throw new Error(`attestation service returned HTTP ${res.status}`);
      const body = (await res.json()) as { messages?: { status: string; message: Hex; attestation: Hex }[] };
      return (body.messages ?? []).filter((m) => m.status === "complete" && m.attestation?.startsWith("0x"))
        .map(({ message, attestation }) => ({ message, attestation }));
    },
    async isMinted(d, nonce) {
      // Solana keeps one used_nonce account per received message: it exists once minted.
      if (d === "stellar_to_sol") {
        const { usedNonce } = await cctpAccounts(net.solana, net.stellar.domain, { nonce: nonce as Hex });
        return !!(await sol.getAccountInfo(usedNonce!, { encoding: "base64" }).send()).value;
      }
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
      // A Solana mint needs a Solana fee payer; the owner signs it. Without a hash nothing is persisted.
      if (d === "stellar_to_sol") return;
      if (d === "to_stellar" || d === "sol_to_stellar") {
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

  /** Refuses while Solana's CCTP programs are paused. */
  async function assertSolanaLive() {
    const a = await cctpAccounts(net.solana, net.stellar.domain);
    const [mt, minter] = await Promise.all([a.messageTransmitter, a.tokenMinter].map((x) => sol.getAccountInfo(x, { encoding: "base64" }).send()));
    if (!mt!.value || !minter!.value) throw new Error("could not read Solana's CCTP state");
    if (readState.paused("MessageTransmitter", Buffer.from(mt!.value.data[0], "base64")) || readState.paused("TokenMinter", Buffer.from(minter!.value.data[0], "base64")))
      throw new Error("Circle has paused CCTP on Solana");
  }

  /**
   * An unsigned v0 transaction with the owner as fee payer, simulated before it is returned. Only CCTP, the
   * token account program and compute budget may appear; `extraSigners` are keys the browser generated.
   */
  async function solanaTx(owner: string, ixs: Instruction[], extraSigners: string[]) {
    const allowed = bridgePrograms(net.solana);
    for (const ix of ixs) if (!allowed.has(ix.programAddress)) throw new Error(`unexpected program ${ix.programAddress}`);
    for (const ix of ixs) for (const acc of ix.accounts ?? [])
      if ((acc.role & 2) !== 0 && acc.address !== owner && !extraSigners.includes(acc.address)) throw new Error("an unexpected signer is required");
    const { value: latest } = await sol.getLatestBlockhash({ commitment: "confirmed" }).send();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayerSigner(createNoopSigner(solAddress(owner)), m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(latest, m),
      (m) => appendTransactionMessageInstructions(ixs, m),
    );
    const transaction = getBase64EncodedWireTransaction(compileTransaction(message));
    const sim = await sol.simulateTransaction(transaction, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }).send();
    if (sim.value.err) {
      const logs = (sim.value.logs ?? []) as string[];
      throw new Error(`simulation failed: ${logs.filter((l) => /Error|failed|insufficient/i.test(l)).slice(-2).join(" | ") || JSON.stringify(sim.value.err, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`);
    }
    return { transaction, lastValidBlockHeight: latest.lastValidBlockHeight.toString(), unitsConsumed: sim.value.unitsConsumed?.toString() ?? null };
  }

  return {
    /** Circle's Standard Transfer fee ceiling for a burn of `amount` (6-decimal units). */
    maxFee,
    env, chain, route, ports, usdcSac,
    stellarRpcUrl: opts.stellarRpc || net.stellar.rpc,
    passphrase,

    /** The owner's USDC on Base (6 decimals). Read only. */
    baseUsdcBalance: (owner: `0x${string}`) => evm.readContract({ address: net.base.usdc, abi, functionName: "balanceOf", args: [owner] }) as Promise<bigint>,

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

    /** The owner's USDC token account on Solana, and whether it exists and is really theirs. */
    async solanaUsdcAccount(owner: string) {
      const ata = await usdcAccount(owner, net.solana.usdc);
      const { value } = await sol.getTokenAccountBalance(ata).send().catch(() => ({ value: null }));
      return { address: ata as string, exists: !!value, balance: value ? BigInt(value.amount) : 0n };
    },

    /** Solana -> Stellar burn. The browser generates `eventAccount` and co-signs; the owner signs and pays. */
    async solanaBurnTx(owner: string, eventAccount: string, amount: bigint, stellarAddress: string) {
      await assertCanReceive(stellarAddress, amount);
      await assertSolanaLive();
      const { balance, exists } = await this.solanaUsdcAccount(owner);
      if (!exists) throw new Error("this Solana wallet has no USDC account");
      if (balance < amount) throw new Error("insufficient USDC on Solana");
      const fee = await maxFee(net.solana.domain, net.stellar.domain, amount);
      const ix = await depositForBurnWithHook(net.solana, {
        owner, eventAccount, amount, destinationDomain: net.stellar.domain, forwarder: route.forwarder,
        maxFee: fee, minFinality: STANDARD_FINALITY, hookData: encodeForwardHook(stellarAddress),
      });
      return solanaTx(owner, [ix], [eventAccount]);
    },

    /** Stellar -> Solana burn, minting to the owner's existing USDC token account (never the wallet address). */
    async stellarBurnToSolanaTx(step: "approve" | "burn", stellarAddress: string, amount: bigint, solanaOwner: string) {
      const units = toStellarUnits(amount);
      if (step === "approve") {
        const { sequence } = await server.getLatestLedger();
        return (await prepare(stellarAddress, new Contract(usdcSac).call("approve",
          sc.address(stellarAddress), sc.address(net.stellar.tokenMessengerMinter), sc.i128(units), sc.u32(sequence + 2_000)))).toXDR();
      }
      const account = await this.solanaUsdcAccount(solanaOwner);
      if (!account.exists) throw new Error("create your Solana USDC account first; a mint to a missing account fails");
      const fee = toStellarUnits(await maxFee(net.stellar.domain, net.solana.domain, amount));
      return (await prepare(stellarAddress, new Contract(net.stellar.tokenMessengerMinter).call("deposit_for_burn",
        sc.address(stellarAddress), sc.i128(units), sc.u32(net.solana.domain), sc.bytes(toBytes32(account.address)), sc.address(usdcSac),
        sc.bytes(pad("0x00")), sc.i128(fee), sc.u32(STANDARD_FINALITY)))).toXDR();
    },

    /** Receives an attested Stellar -> Solana message. The owner pays and signs; anyone may, as the caller is open. */
    async solanaMintTx(owner: string, a: Attested) {
      const m = decodeBurnMessage(a.message);
      const account = await this.solanaUsdcAccount(owner);
      if (toBytes32(account.address) !== m.mintRecipient.toLowerCase()) throw new Error("this message pays a different Solana account");
      const tm = await sol.getAccountInfo((await cctpAccounts(net.solana, net.stellar.domain)).tokenMessenger, { encoding: "base64" }).send();
      if (!tm.value) throw new Error("could not read Solana's TokenMessenger");
      const feeRecipient = readState.feeRecipient(Buffer.from(tm.value.data[0], "base64"));
      const ix = await receiveMessage(net.solana, {
        payer: owner, sourceDomain: net.stellar.domain, remoteToken: route.stellarUsdc, nonce: m.nonce,
        message: a.message, attestation: a.attestation, recipientTokenAccount: account.address,
        feeRecipientTokenAccount: await usdcAccount(feeRecipient, net.solana.usdc),
      });
      return solanaTx(owner, [ix], []);
    },

    /** Creates the owner's USDC token account, so a transfer to Solana has somewhere to land. */
    solanaCreateUsdcAccountTx: async (owner: string) => solanaTx(owner, [await createUsdcAccount(owner, net.solana.usdc)], []),
  };
}
export type Chains = ReturnType<typeof createChains>;
