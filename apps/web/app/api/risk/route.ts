import { riskFor } from "../../../lib/risk";
import { address, handle, json } from "../../../lib/server";

export const GET = (req: Request) =>
  handle(async () => {
    const q = new URL(req.url).searchParams;
    return json((await riskFor(address(q.get("owner")), q.get("route"))).warnings);
  });
