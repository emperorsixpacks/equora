import { riskFor } from "../../../lib/risk";
import { address, handle, json } from "../../../lib/server";

export const GET = (req: Request) =>
  handle(async () => json((await riskFor(address(new URL(req.url).searchParams.get("owner")))).warnings));
