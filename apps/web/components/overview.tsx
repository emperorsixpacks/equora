import type { ReactNode } from "react";

/**
 * What Equora does, section by section: the account, grants, how a payment is checked, where the
 * money comes from when it runs short, the risk monitor, and what Equora never does. The home page
 * passes live pieces in: the borrow estimator and the market table.
 */
function Section({ title, lede, children }: { title: string; lede?: ReactNode; children: ReactNode }) {
  return (
    <section className="mt-20 border-t-2 border-ink pt-8 first:mt-0">
      <div className="grid gap-8 lg:grid-cols-[20rem_1fr]">
        <div>
          <h2 className="text-2xl sm:text-3xl">{title}</h2>
          {lede && <p className="mt-3 text-muted">{lede}</p>}
        </div>
        <div>{children}</div>
      </div>
    </section>
  );
}

const RULES: { name: string; body: string }[] = [
  { name: "Named vendors", body: "The agent can pay only the addresses you list. Any other recipient is refused." },
  { name: "Cap per payment", body: "No single payment can be larger than this." },
  { name: "Cap per window", body: "A ceiling for each window you choose, from a minute to a month. It resets on its own." },
  { name: "Lifetime cap", body: "Optional: the most this agent can ever spend." },
  { name: "End date", body: "The grant stops working on its own at the time you choose." },
];

const STEPS: { title: string; body: string }[] = [
  { title: "The agent asks to pay", body: "It names a vendor and an amount, in chat or through its tools." },
  { title: "The contract checks", body: "Vendor, caps, window, end date and your protected floor, all on chain, before anything moves." },
  { title: "Paid, or refused", body: "Inside the rules, USDC goes straight to the vendor. Outside them, the contract refuses and nothing leaves." },
  { title: "You get a receipt", body: "Every payment, and every refusal, is listed under Receipts with its Stellar transaction." },
];

const SOURCES: { chain: string; protocol: string; collateral: string; how: string; cls: string }[] = [
  { chain: "Stellar", protocol: "XOXNO", collateral: "XLM", how: "Borrow USDC against XLM on Stellar itself. It lands in your account in one step.", cls: "bg-stellar text-ink" },
  { chain: "Base", protocol: "Morpho", collateral: "tokenized stocks", how: "Borrow USDC against stock tokens, then bring it to Stellar through Circle's CCTP.", cls: "bg-base text-white" },
  { chain: "Solana", protocol: "Kamino", collateral: "xStocks", how: "Borrow USDC against xStocks, then bring it to Stellar through Circle's CCTP.", cls: "bg-solana text-white" },
];

const WATCH: string[] = [
  "Loans getting close to the protocol's limit, or past Equora's 35% ceiling",
  "Prices that are out of date, so no one borrows on a stale number",
  "Payments that were signed but never landed on chain",
  "Bridge transfers that are stuck or slow, with the exact step to finish them",
];

const NEVER: { title: string; body: string }[] = [
  { title: "Hold your keys", body: "Your wallets sign everything that is yours to sign. Equora's server never signs for you." },
  { title: "Block your money", body: "You can withdraw and repay at any time, even while the account is paused." },
  { title: "Let an agent change the rules", body: "Each grant has its own payment key. It can only ask the contract to pay, and the contract still checks every rule." },
];

export function Overview({ borrow, markets }: { borrow?: ReactNode; markets?: ReactNode }) {
  return (
    <>
      <Section title="An account you own" lede="It lives in a Soroban contract on Stellar, owned by your wallet.">
        <dl className="grid gap-x-10 gap-y-6 sm:grid-cols-2">
          {[
            ["Balance", "The USDC your agents can draw on. Fund it from your wallet, or borrow into it."],
            ["Protected floor", "An amount agents can never touch. Payments that would dip below it are refused."],
            ["Pause", "One switch stops every agent at once. Your own withdrawals still work."],
            ["Withdraw any time", "Take your USDC out whenever you like. No agent, and no Equora server, can stop it."],
          ].map(([t, b]) => (
            <div key={t} className="border-l-4 border-stellar pl-4">
              <dt className="font-bold">{t}</dt>
              <dd className="mt-1 text-muted">{b}</dd>
            </div>
          ))}
        </dl>
      </Section>

      <Section title="A grant for each agent" lede="A grant is a spending permission with its own rules. Revoke one and it is gone for good.">
        <ul className="grid gap-px overflow-hidden rounded-[1.5rem] border-[1.5px] border-ink bg-ink sm:grid-cols-2 lg:grid-cols-3">
          {RULES.map((r) => (
            <li key={r.name} className="bg-surface p-5">
              <p className="font-bold">{r.name}</p>
              <p className="mt-1 text-sm text-muted">{r.body}</p>
            </li>
          ))}
          <li className="bg-stellar p-5">
            <p className="font-bold">Enforced on chain</p>
            <p className="mt-1 text-sm text-ink/80">These rules live in the contract, not in Equora&apos;s app. They hold even if the agent misbehaves.</p>
          </li>
        </ul>
      </Section>

      <Section title="When an agent pays" lede="The contract checks every rule before any USDC moves.">
        <ol className="grid gap-5 md:grid-cols-4">
          {STEPS.map((s, i) => (
            <li key={s.title} className="panel p-5">
              <span className="num text-4xl text-muted">{i + 1}</span>
              <p className="mt-3 font-bold">{s.title}</p>
              <p className="mt-1 text-sm text-muted">{s.body}</p>
            </li>
          ))}
        </ol>
      </Section>

      <Section title="When the account runs short" lede="Your agent can propose borrowing the difference. You approve it in your wallet; Equora keeps every loan at or under 35% of the collateral's value.">
        <ul className="grid gap-5 md:grid-cols-3">
          {SOURCES.map((s) => (
            <li key={s.chain} className="panel overflow-hidden">
              <div className={`${s.cls} p-5`}>
                <p className="wide text-2xl font-black">{s.chain}</p>
                <p className="mt-1 text-sm font-semibold opacity-80">{s.protocol}, against {s.collateral}</p>
              </div>
              <p className="border-t-[1.5px] border-ink p-5 text-sm text-muted">{s.how}</p>
            </li>
          ))}
        </ul>
        <p className="mt-5 text-sm text-muted">Your collateral stays with the lending protocol, in your name. If its value falls far enough, that protocol can sell some of it to repay the loan.</p>
        {borrow && <div className="mt-8">{borrow}</div>}
      </Section>

      {markets}

      <Section title="Watching the risk" lede="A monitor checks your accounts, loans and transfers around the clock, and tells you, or your agent, what to do.">
        <ul className="grid gap-3">
          {WATCH.map((w) => (
            <li key={w} className="flex gap-3">
              <span aria-hidden="true" className="mt-2 size-2.5 shrink-0 rounded-full bg-caution" />
              <span>{w}</span>
            </li>
          ))}
        </ul>
        <p className="mt-5 text-muted">Where it can, it fixes things itself: it clears payments that never landed and marks revoked grants. Anything that needs your signature, it explains step by step.</p>
      </Section>

      <Section title="What Equora never does">
        <ul className="grid gap-5 md:grid-cols-3">
          {NEVER.map((n) => (
            <li key={n.title} className="band-dark rounded-[1.5rem] bg-ink p-6 text-white">
              <p className="wide text-xl font-black">Never {n.title.toLowerCase()}</p>
              <p className="mt-2 text-sm text-white/75">{n.body}</p>
            </li>
          ))}
        </ul>
        <p className="mt-6 text-sm text-muted">Equora runs on Stellar testnet, with a small mainnet pilot. It is not financial advice.</p>
      </Section>
    </>
  );
}
