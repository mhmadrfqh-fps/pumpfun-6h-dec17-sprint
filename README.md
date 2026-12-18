# Ember Flow — Pump.fun 6H Paper Sprint bot

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/mhmadrfqh-fps/pumpfun-6h-dec17-sprint/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/mhmadrfqh-fps/pumpfun-6h-dec17-sprint/reward.svg)

Entry for the make.fun competition
[Pump.fun 6H Paper Sprint (Dec 17)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123):
a deterministic paper-trading bot on the `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). Paper money only.

## Strategy

- Tracks a rolling 40-slot tape per bonding curve.
- Enters mature curves (300+ slots old, 3–80 SOL real reserve) showing
  accelerating buy pressure: net inflow ≥ 0.8 SOL, ≥4 buys from ≥4 distinct
  buyers, price up 3–120% in the window and near its window high.
- First buy is small (0.1 SOL); pyramids into strength in 0.25 SOL adds up
  to 1.5 SOL per position, always inside the 1%-of-real-reserve order cap.
- Exits whole on an 18% stop loss, a 25% trailing stop once up 8%, strong
  net outflow, or a 1200-slot time limit.
- Small probe round trips keep the run above the 20-coin guardrail.
- Deterministic: no clock, no randomness, insertion-ordered maps only.

## Run

The grader runs `node main.ts` (Node 22.18+ strips the types). The bot
speaks agent-fun/replay/v2 on stdin/stdout via the vendored SDK shim in
`vendor/makefun-bot.ts`.
