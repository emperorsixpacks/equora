import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

export const FORK_URL = "http://127.0.0.1:8546";

/** Starts a local Base fork at a recorded block. Nothing here can reach mainnet state. */
export default async function setup() {
  const block = process.env.FORK_BLOCK ?? "74100190";
  const anvil = spawn("anvil", [
    "--fork-url", process.env.BASE_RPC_URL || "https://mainnet.base.org",
    "--fork-block-number", block, "--port", "8546", "--silent", "--retries", "10", "--timeout", "60000",
  ], { env: { ...process.env, PATH: `${process.env.PATH}:${join(homedir(), ".foundry/bin")}` }, stdio: ["ignore", "inherit", "inherit"] });
  let failure: Error | undefined;
  anvil.on("error", (e) => (failure = e));
  anvil.on("exit", (code) => (failure ??= new Error(`anvil exited with ${code}`)));

  for (let i = 0; i < 120; i++) {
    if (failure) throw failure;
    const up = await fetch(FORK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"web3_clientVersion"}' })
      .then((r) => r.json()).catch(() => null) as { result?: string } | null;
    if (up?.result?.startsWith("anvil")) return () => void anvil.kill();
    await new Promise((r) => setTimeout(r, 500));
  }
  anvil.kill();
  throw new Error("anvil did not start");
}
