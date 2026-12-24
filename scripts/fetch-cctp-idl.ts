import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";
import { address, createSolanaRpc, getAddressDecoder, getAddressEncoder, getProgramDerivedAddress } from "@solana/kit";
/** Fetches Circle CCTP V2 Anchor IDLs from Solana mainnet (the same source Circle's own adapter uses) into packages/bridge/idl. */
const rpc = createSolanaRpc(process.env.RPC ?? "https://api.mainnet-beta.solana.com");
const enc = getAddressEncoder(), dec = getAddressDecoder();
for (const [name, id] of [["message_transmitter_v2", "CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC"], ["token_messenger_minter_v2", "CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe"]] as const) {
  const program = address(id);
  const [base] = await getProgramDerivedAddress({ programAddress: program, seeds: [] });
  const idlAddr = dec.decode(createHash("sha256").update(Buffer.concat([Buffer.from(enc.encode(base)), Buffer.from("anchor:idl"), Buffer.from(enc.encode(program))])).digest());
  const { value } = await rpc.getAccountInfo(idlAddr, { encoding: "base64" }).send();
  if (!value) { console.log(name, "no IDL account at", idlAddr); continue; }
  const data = Buffer.from(value.data[0], "base64");
  const len = data.readUInt32LE(40);
  const json = JSON.parse(inflateSync(data.subarray(44, 44 + len)).toString("utf8"));
  writeFileSync(`packages/bridge/idl/${name}.json`, JSON.stringify(json, null, 2) + "\n");
  console.log(name, idlAddr, json.metadata?.version ?? json.version, (json.instructions ?? []).map((i: any) => i.name).join(","));
}
