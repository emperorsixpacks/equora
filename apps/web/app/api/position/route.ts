import { address, handle, json, routeOf } from "../../../lib/server";

export const GET = (req: Request) => handle(async () => {
  const q = new URL(req.url).searchParams;
  return json(await routeOf(q.get("route")).adapter.getPosition(address(q.get("owner"))));
});
