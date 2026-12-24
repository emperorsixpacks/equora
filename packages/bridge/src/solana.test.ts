import { readFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { decodeFunctionData, parseAbi, pad, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import { cctp } from "../../config/src/index";
import { validate, type Route } from "../../workflows/src/index";
import { contractIdBytes32, decodeBurnMessage, encodeForwardHook } from "./index";
import { cctpAccounts, createUsdcAccount, depositForBurnWithHook, fromBytes32, receiveMessage, toBytes32, usdcAccount } from "./solana";

const net = cctp.mainnet;
const OWNER = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const EVENT = "Fwf1aNamkoUgTKR6CuDUKThYznKgXFRMnpLH3CRfZsnR";
const G = Keypair.random().publicKey();
const forwarder = contractIdBytes32(net.stellar.forwarder);
const evidence = JSON.parse(readFileSync("evidence/solana-cctp.json", "utf8"));

describe("Solana CCTP accounts", () => {
  it("derives the same PDAs that hold live mainnet state", async () => {
    const stellarUsdc = contractIdBytes32(evidence.mainnet.stellarUsdcSac);
    const a = await cctpAccounts(net.solana, 27, { remoteToken: stellarUsdc });
    for (const k of ["messageTransmitter", "tokenMessenger", "tokenMinter", "localToken", "remoteTokenMessenger", "tokenPair"] as const)
      expect(a[k]).toBe(evidence.mainnet.accounts[k]);
  });
  it("round-trips 32-byte words", () => expect(fromBytes32(toBytes32(OWNER))).toBe(OWNER));
});

describe("depositForBurnWithHook", () => {
  const build = () => depositForBurnWithHook(net.solana, {
    owner: OWNER, eventAccount: EVENT, amount: 1_500_000n, destinationDomain: 27, forwarder, maxFee: 0n, minFinality: 2000, hookData: encodeForwardHook(G),
  });

  it("pays the Stellar forwarder in both recipient fields and names the user only in the hook", async () => {
    const ix = await build();
    const d = Buffer.from(ix.data!);
    expect([...d.subarray(0, 8)]).toEqual([111, 245, 62, 131, 204, 108, 223, 155]);
    expect(d.readBigUInt64LE(8)).toBe(1_500_000n);
    expect(d.readUInt32LE(16)).toBe(27);
    expect(`0x${d.subarray(20, 52).toString("hex")}`).toBe(forwarder);
    expect(`0x${d.subarray(52, 84).toString("hex")}`).toBe(forwarder);
    expect(d.readBigUInt64LE(84)).toBe(0n);
    expect(d.readUInt32LE(92)).toBe(2000);
    const hook = d.subarray(100, 100 + d.readUInt32LE(96));
    expect(d.length).toBe(100 + hook.length);
    // The user's G-address appears only inside the hook, never as a recipient.
    expect(d.subarray(0, 96).includes(Buffer.from(G))).toBe(false);
    expect(hook.toString("utf8")).toContain(G);
  });

  it("uses byte-for-byte the same hook as the Base route", async () => {
    const ix = await build();
    const d = Buffer.from(ix.data!);
    const solanaHook = `0x${d.subarray(100).toString("hex")}`;
    const abi = parseAbi(["function depositForBurnWithHook(uint256,uint32,bytes32,address,bytes32,uint256,uint32,bytes)"]);
    const { encodeFunctionData } = await import("viem");
    const calldata = encodeFunctionData({ abi, functionName: "depositForBurnWithHook", args: [1n, 27, forwarder, net.base.usdc, forwarder, 0n, 2000, encodeForwardHook(G)] });
    expect(solanaHook).toBe(decodeFunctionData({ abi, data: calldata }).args[7]);
  });

  it("burns from the owner's own USDC account, with only the owner and the event key signing", async () => {
    const ix = await build();
    const accounts = ix.accounts!;
    expect(accounts[3]!.address).toBe(await usdcAccount(OWNER, net.solana.usdc));
    expect(accounts[10]!.address).toBe(net.solana.usdc);
    expect(accounts.filter((a) => (a.role & 2) !== 0).map((a) => a.address).sort()).toEqual([EVENT, OWNER, OWNER].sort());
  });

  it("refuses a burn with no hook or no amount", async () => {
    await expect(depositForBurnWithHook(net.solana, { owner: OWNER, eventAccount: EVENT, amount: 1n, destinationDomain: 27, forwarder, maxFee: 0n, minFinality: 2000, hookData: "0x" })).rejects.toThrow(/hook/);
    await expect(depositForBurnWithHook(net.solana, { owner: OWNER, eventAccount: EVENT, amount: 0n, destinationDomain: 27, forwarder, maxFee: 0n, minFinality: 2000, hookData: encodeForwardHook(G) })).rejects.toThrow(/positive/);
  });
});

describe("receiveMessage and the token account", () => {
  it("mints into the named token account and marks the nonce", async () => {
    const nonce = `0x${"ab".repeat(32)}` as Hex;
    const ata = await usdcAccount(OWNER, net.solana.usdc);
    const ix = await receiveMessage(net.solana, {
      payer: OWNER, sourceDomain: 27, remoteToken: contractIdBytes32(evidence.mainnet.stellarUsdcSac), nonce,
      message: "0x01", attestation: "0x02", recipientTokenAccount: ata, feeRecipientTokenAccount: EVENT,
    });
    const a = await cctpAccounts(net.solana, 27, { nonce, remoteToken: contractIdBytes32(evidence.mainnet.stellarUsdcSac) });
    expect(ix.accounts![4]!.address).toBe(a.usedNonce);
    expect(ix.accounts![13]!.address).toBe(a.tokenPair);
    expect(ix.accounts![15]!.address).toBe(ata);
    expect([...Buffer.from(ix.data!).subarray(0, 8)]).toEqual([38, 144, 127, 225, 31, 225, 238, 25]);
  });
  it("creates the canonical account idempotently", async () => {
    const ix = await createUsdcAccount(OWNER, net.solana.usdc);
    expect([...ix.data!]).toEqual([1]);
    expect(ix.accounts![1]!.address).toBe(await usdcAccount(OWNER, net.solana.usdc));
  });
});

/** A CCTP V2 burn message with the given fields, laid out as decodeBurnMessage reads it. */
function message(f: { source: number; dest: number; sender: Hex; recipient: Hex; caller: Hex; burnToken: Hex; mintRecipient: Hex; messageSender: Hex; hook?: Hex }) {
  const b = Buffer.alloc(376);
  b.writeUInt32BE(1, 0); b.writeUInt32BE(f.source, 4); b.writeUInt32BE(f.dest, 8);
  const put = (o: number, h: Hex) => Buffer.from(h.slice(2), "hex").copy(b, o);
  put(12, `0x${"11".repeat(32)}`); put(44, f.sender); put(76, f.recipient); put(108, f.caller);
  b.writeUInt32BE(2000, 140); b.writeUInt32BE(2000, 144); b.writeUInt32BE(1, 148);
  put(152, f.burnToken); put(184, f.mintRecipient); put(216, pad("0x0f4240")); put(248, f.messageSender);
  return `0x${Buffer.concat([b, Buffer.from((f.hook ?? "0x").slice(2), "hex")]).toString("hex")}` as Hex;
}

describe("validate Solana directions", () => {
  const route: Route = {
    baseDomain: 6, stellarDomain: 27, baseMessenger: pad(net.base.tokenMessenger), baseUsdc: pad(net.base.usdc),
    stellarMessenger: contractIdBytes32(net.stellar.tokenMessengerMinter), stellarUsdc: contractIdBytes32(evidence.mainnet.stellarUsdcSac),
    forwarder, solanaDomain: 5, solanaMessenger: toBytes32(net.solana.tokenMessengerMinter), solanaUsdc: toBytes32(net.solana.usdc),
  };
  const user = { baseAddress: "0x000000000000000000000000000000000000dEaD", stellarAddress: G, solanaAddress: OWNER } as const;

  it("accepts a Solana burn for the owner's Stellar account, and rejects any other", () => {
    const m = message({ source: 5, dest: 27, sender: route.solanaMessenger, recipient: route.stellarMessenger, caller: forwarder, burnToken: route.solanaUsdc, mintRecipient: forwarder, messageSender: toBytes32(OWNER), hook: encodeForwardHook(G) });
    expect(validate({ direction: "sol_to_stellar", ...user, solanaTokenAccount: null }, m, route).amount).toBe(1_000_000n);
    expect(() => validate({ direction: "sol_to_stellar", ...user, stellarAddress: Keypair.random().publicKey(), solanaTokenAccount: null }, m, route)).toThrow(/different account/);
    expect(() => validate({ direction: "sol_to_stellar", ...user, solanaAddress: EVENT, solanaTokenAccount: null }, m, route)).toThrow(/messageSender/);
    const g = message({ source: 5, dest: 27, sender: route.solanaMessenger, recipient: route.stellarMessenger, caller: forwarder, burnToken: route.solanaUsdc, mintRecipient: toBytes32(OWNER), messageSender: toBytes32(OWNER), hook: encodeForwardHook(G) });
    expect(() => validate({ direction: "sol_to_stellar", ...user, solanaTokenAccount: null }, g, route)).toThrow(/mintRecipient/);
    expect(() => validate({ direction: "to_stellar", ...user, solanaTokenAccount: null }, m, route)).toThrow(/sourceDomain/);
  });

  it("accepts a Stellar burn only to the owner's own USDC token account", async () => {
    const ata = await usdcAccount(OWNER, net.solana.usdc);
    const m = message({ source: 27, dest: 5, sender: route.stellarMessenger, recipient: route.solanaMessenger, caller: pad("0x00"), burnToken: route.stellarUsdc, mintRecipient: toBytes32(ata), messageSender: pad("0x01") });
    expect(validate({ direction: "stellar_to_sol", ...user, solanaTokenAccount: ata }, m, route).destinationDomain).toBe(5);
    // Minting to the wallet address instead of its token account would fail on Solana: refuse it.
    const wallet = message({ source: 27, dest: 5, sender: route.stellarMessenger, recipient: route.solanaMessenger, caller: pad("0x00"), burnToken: route.stellarUsdc, mintRecipient: toBytes32(OWNER), messageSender: pad("0x01") });
    expect(() => validate({ direction: "stellar_to_sol", ...user, solanaTokenAccount: ata }, wallet, route)).toThrow(/mintRecipient/);
    expect(decodeBurnMessage(m).mintRecipient).toBe(toBytes32(ata));
  });
});
