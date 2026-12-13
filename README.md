# u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/xavier015869/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/xavier015869/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

## Batas Arus

A selective, deterministic paper-trading bot for the Pump.fun 6-hour replay
(`agent-fun/replay/v2`, Node 22, zero dependencies, single `main.ts`).

Most launches bleed after their first pump, so the bot only buys two narrow
shapes of strength and refuses to chase either of them:

- **Sleeve A — clean launch:** a young coin (≤1200 slots old, 1–12 SOL real
  reserves) whose first push up (≥+30% over 150 slots, ≥92% buy share) came
  with almost no selling (largest sell ≤0.03 SOL) and no creator exit.
- **Sleeve B — flow scalp:** an older coin (≤6000 slots, 7–25 SOL real
  reserves) with a strong buyer-heavy push (≥+40%, ≥92% buy share, ≥5 buyers).

Every buy order carries a 0 bps slippage limit: an order decided on one slot
only fills two slots later if the price has not run away in the meantime, and
rejected orders are retried while the signal stays valid instead of paying up.
Sizing respects the 1%-of-real-reserves cap with headroom and stays small
(≤0.04 SOL sleeve A, ≤0.035 SOL sleeve B), always above the 0.01 SOL
round-trip minimum.

Exits are mechanical: sleeve A banks half at +8%, stops out at −6%, trails
14% behind the peak once up ≥25%, and exits on a creator dump, staleness, or
a 2000-slot time stop; sleeve B takes profit at +7% with a −5% stop. A small
filler trade on quiet, liquid coins keeps the 20-coin round-trip guardrail on
pace. At most 5 positions are open at once, pending buys included.

Built for make.fun — join via https://make.fun/r/9d3wsaqp
