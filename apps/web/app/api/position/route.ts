import { adapter, address, handle, json } from "../../../lib/server";

export const GET = (req: Request) =>
  handle(async () => json(await adapter.getPosition(address(new URL(req.url).searchParams.get("owner")))));
