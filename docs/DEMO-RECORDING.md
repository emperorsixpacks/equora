# Recording the Equora demo on the live site

Everything is filmed on **https://equora-sepia.vercel.app** (Stellar testnet, Base Sepolia, live market
data). Scenes are recorded in the order the money needs, not the order of the script, then cut to
[the script](DEMO-SCRIPT.md). Captions: [DEMO-CAPTIONS.srt](DEMO-CAPTIONS.srt) (for Resolve or Premiere) or
[DEMO-CAPTIONS.vtt](DEMO-CAPTIONS.vtt).

## 1. Before the day

| What | How |
| --- | --- |
| Stellar wallet on testnet | The wallet you sign in with, switched to Testnet, funded with test XLM from Friendbot (Stellar Laboratory or the wallet's own button). XLM is also the collateral for the XOXNO loan. |
| Base wallet on Base Sepolia | About 5 test USDC from Circle's faucet (faucet.circle.com) and a little Sepolia ETH for gas. |
| A vendor | A second Stellar testnet wallet with a USDC trustline. It is only ever a payee. |
| Sign in | Sign in on the live site with both wallets. On Accounts, **Get 5 test USDC** buys test USDC with test XLM. |
| Browser | A clean Chrome profile, window 1920×1080, zoom 110–125%, bookmarks bar hidden, notifications off. |
| Recorder | OBS Studio, 1920×1080 at 60 fps, **display capture**, so wallet pop-ups are in the shot. |

Make three accounts, so no scene's cash leaks into another's plan:

| Account | Holds | Used for |
| --- | --- | --- |
| **Vendor payments** | 2 USDC, floor 0 | The main 5 USDC payment: plan, XOXNO loan, receipt, risk panel, repay. |
| **Other wallet** | 0 USDC | The bill paid from Base. |
| **Scheduled bills** | 3 USDC, floor 0, an agent grant to the vendor that may open, reserve and settle, a signed policy, agent on | The variable bill. |

## 2. Shoot order (about 90 minutes with waits)

| # | Scene (script time) | Do on camera | Wait or prepare |
| --- | --- | --- | --- |
| 1 | **Send from Base** (0:38–0:48) | On *Other wallet*, open a 2 USDC intent to the vendor, **Plan funding**, approve *Bridge your own USDC from Base*, **Send from Base**, sign in the Base wallet. | Your Stellar wallet must hold no spare USDC, or the plan uses it first. Circle then takes about 20 minutes: shoot scenes 2–5 meanwhile. |
| 2 | **Cold-open chat** (0:01.7–0:07) | On *Vendor payments*, open a 5 USDC intent, then ask the assistant: *How do I cover the payment to my vendor?* Record the real answer. | Retake until the answer is short. Do not type a scripted reply. |
| 3 | **Plan and cost** (0:07–0:11), **approve and pay** (0:19–0:38) | **Plan funding**, hover the XOXNO option's cost, **Approve**, **Reserve** (2), **Borrow** (3, two wallet prompts), **Deposit**, **Settle**. Hold on the receipt. | Each signature takes 5–10 s on testnet; cut on the click. |
| 4 | **Risk** (0:51–1:02) | Scroll to the XOXNO panel on the open loan (health factor, liquidation price), then **Repay all** (and **Withdraw all XLM** if you want the collateral back). | Do this right after scene 3, while the loan is open. |
| 5 | **Markets** (0:11–0:19) | /markets: change the sort once. /dashboard: move the price slider once. | Live mainnet data. No wallet needed. |
| 6 | **Scheduled bill** (1:02–1:22) | On *Scheduled bills*: show the grant's vendor and limit, add a bill with **The amount changes each time**, up to 5, due in 45 minutes, sign it. On its payment, type 2, **Sign amount**. Wait about a minute: the agent opens, reserves and pays. Hold on the paid payment and its intent. | The production clock runs every 10 s; the agent runs each minute. Keep recording through the wait and cut it. |
| 7 | **Arrival** (0:43–0:51) | Back on *Other wallet*: **Receive on Stellar**, sign, wait for *Arrived*, **Deposit**, **Settle (you sign)**. | Only once the card says *Attested by Circle*. |
| 8 | **Open and close cards** (0:00–0:01.7, 1:22–1:28) | Screen-record [DEMO-OPENING.html](DEMO-OPENING.html) full screen, or rebuild the two cards in the editor. | Archivo, deep ink `#0E1030`, yellow `#FDDA24`. |

## 3. Voiceover and edit

1. Record the voiceover first, reading the captions at the cut's pace (about 1:28). Use it as the timing track.
2. Lay the scenes on it in script order. Cut on clicks, signatures and state changes; trim every wait.
3. Hold each receipt for two to three seconds. Keep wallet pop-ups only long enough to see what is signed.
4. Import the SRT captions, lower safe area, solid backing on busy frames.
5. Blur or crop account IDs and wallet addresses. Put "Filmed on Stellar testnet and Base Sepolia with test funds" in the video description.

## 4. Things that can go wrong

| Symptom | Fix |
| --- | --- |
| The plan recommends treasury cash or your wallet instead of Base | Empty the account and move spare wallet USDC elsewhere before scene 1. |
| XOXNO borrow is excluded | The wallet needs enough XLM for collateral; fund it with Friendbot again. |
| The agent waits | It needs the signed amount, a policy, the agent switched on, and a grant that may open, reserve and settle. The alerts above the bills say which. |
| "preflight queue full" | Testnet RPC is busy. Wait a few seconds and click again; nothing was sent. |
| The transfer sits at *In transit* | Normal for up to about 25 minutes. Do not send again. |

The XOXNO payment, the Base transfer and the variable bill were each proven on testnet with throwaway keys
over the same API the page uses ([evidence](../evidence)). They have not yet been clicked through with a
browser wallet, so do one rehearsal of scenes 1, 3 and 6 before the take.
