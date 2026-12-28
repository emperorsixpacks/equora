import "server-only";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";
import { createPublicClient, http, isAddress, parseUnits, type PublicClient } from "viem";
import { base } from "viem/chains";
import { defaultRouteId, morphoMarketConfig, morphoRoute, morphoRoutes, type MorphoRoute } from "../../../packages/config/src/markets";
import { createMorphoAdapter, pilotPolicy } from "../../../packages/lending/src/morpho";
import type { LendingAdapter } from "../../../packages/lending/src/types";
import { authSecret, createAuth } from "./auth";

setDefaultAutoSelectFamilyAttemptTimeout(2000);

const client = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL || undefined, { retryCount: 4, retryDelay: 800 }) });
/** One adapter per registry route. The pilot cap counts the owner's debt on every route together. */
const adapters = new Map<string, LendingAdapter>();
for (const r of morphoRoutes) adapters.set(r.routeId, createMorphoAdapter({
  client: client as PublicClient, market: morphoMarketConfig(r), lagBlocks: 2n,
  otherDebt: async (owner) => (await Promise.all([...adapters].filter(([id]) => id !== r.routeId).map(([, a]) => a.debtOf(owner)))).reduce((x, y) => x + y, 0n),
}));
export const adapter = adapters.get(defaultRouteId)!;
/** The owner's USDC debt on every Morpho route, raw units: one half of the shared pilot cap. */
export const morphoDebt = async (owner: `0x${string}`) =>
  (await Promise.all([...adapters.values()].map((a) => a.debtOf(owner)))).reduce((x, y) => x + y, 0n);
export { pilotPolicy as policy };

export function routeOf(routeId: string | null | undefined): { route: MorphoRoute; adapter: LendingAdapter } {
  let route: MorphoRoute;
  try { route = morphoRoute(routeId); } catch { throw new BadRequest("unknown market"); }
  return { route, adapter: adapters.get(route.routeId)! };
}
/** What the browser needs to know about a route. */
export const routeInfo = (r: MorphoRoute) => ({
  routeId: r.routeId, marketId: r.marketId, morpho: r.morpho, state: r.state, note: r.note ?? null,
  symbol: r.collateral.symbol, name: r.collateral.name, decimals: r.collateral.decimals, b20: r.collateral.b20, exposure: r.collateral.exposure,
});

const globals = globalThis as { equoraAuth?: ReturnType<typeof createAuth> };
export const auth = (globals.equoraAuth ??= createAuth(authSecret(process.env)));
export const SESSION_COOKIE = "equora_session";
/** Set-Cookie value for a session token that ends at `exp` (unix seconds). */
export const sessionCookie = (token: string, exp: number, origin: string) =>
  `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.max(0, exp - Math.floor(Date.now() / 1000))}${origin.startsWith("https") ? "; Secure" : ""}`;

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
