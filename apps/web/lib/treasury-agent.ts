import "server-only";
import type { Address } from "viem";
import { createTreasuryAgent } from "../../../packages/credit/src/agent";
import { credit } from "./credit";
import { fundingRouter } from "./funding";

const NO_BASE = "0x0000000000000000000000000000000000000000" as Address;

/**
 * The treasury agent over the same credit service and funding router the Accounts page uses, so the
 * scheduler and the owner see one engine. `origin` appears in every approval message the owner signs.
 */
export async function treasuryAgent(origin = process.env.APP_ORIGIN || "https://equora") {
  const svc = await credit();
  return createTreasuryAgent({
    svc, origin,
    // The scheduler has no session: use the Base wallet this owner last proved at sign-in, if any.
    routerFor: async (owner) => {
      const base = ((await svc.store.linkedBase(svc.env, owner)) as Address | null) ?? NO_BASE;
      return fundingRouter({ owner, base, walletUsdc: () => svc.chain.usdcBalance(owner) });
    },
  });
}
