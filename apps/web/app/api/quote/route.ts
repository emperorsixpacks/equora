import { adapter, address, handle, json, units } from "../../../lib/server";

export const GET = (req: Request) => handle(async () => {
  const q = new URL(req.url).searchParams;
  return json(await adapter.quoteBorrow(address(q.get("owner")), units(q.get("collateral") || "0", 18), units(q.get("amount"), 6)));
});
