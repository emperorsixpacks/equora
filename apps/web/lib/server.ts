import "server-only";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { createPublicClient, http, isAddress, parseUnits, type PublicClient } from "viem";
import { base } from "viem/chains";
import { baseMarket } from "../../../packages/config/src/index";
import { createMorphoAdapter, pilotPolicy } from "../../../packages/lending/src/morpho";
import { createAuth } from "./auth";

setDefaultAutoSelectFamilyAttemptTimeout(2000);

const client = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL || undefined, { retryCount: 4, retryDelay: 800 }) });
export const adapter = createMorphoAdapter({ client: client as PublicClient, market: baseMarket });
export { pilotPolicy as policy, baseMarket };

const globals = globalThis as { equoraAuth?: ReturnType<typeof createAuth> };
export const auth = (globals.equoraAuth ??= createAuth());
export const SESSION_COOKIE = "equora_session";

export const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data, (_, v) => (typeof v === "bigint" ? v.toString() : v)), {
    status, headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
export class BadRequest extends Error {}

export async function handle(fn: () => Promise<Response>) {
  try { return await fn(); }
  catch (e) {
    if (e instanceof BadRequest) return json({ error: e.message }, 400);
    console.error(e);
    return json({ error: (e as Error).message.split("\n")[0] }, 502);
  }
}
export function address(value: unknown) {
  if (typeof value !== "string" || !isAddress(value)) throw new BadRequest("invalid address");
  return value;
}
/** Decimal string to base units; rejects anything that would be rounded. */
export function units(value: unknown, decimals: number) {
  if (typeof value !== "string" || !new RegExp(`^\\d{1,12}(\\.\\d{1,${decimals}})?$`).test(value))
    throw new BadRequest(`enter a number with at most ${decimals} decimals`);
  return parseUnits(value, decimals);
}
export const sameOrigin = (req: Request) => {
  const origin = process.env.APP_ORIGIN || new URL(req.url).origin;
  if (req.headers.get("origin") !== origin) throw new BadRequest("request came from another origin");
  return origin;
};
