# Rubik's Cube Solver — 6 December 2026 run

A two-phase (Kociemba) Rubik's Cube solver, written from scratch in pure
JavaScript (Node 22, standard library only, no dependencies). One program
answers 10 scrambled cubes; each answer is scored 200 + 800 × (par/moves)².

## How it works

- **Two-phase search (Kociemba).** Phase 1 walks to the subgroup
  G1 = <U, D, R2, F2, L2, B2> by iterative deepening; every phase-1
  solution is immediately tried in phase 2 (IDA* inside G1). Coordinates:
  corner twist (3^7), edge flip (2^11), slice permutation (495 × 24),
  corner permutation URF..DLF (20160), edge permutation UR..DF (20160,
  via the URtoUL/UBtoDF merge), corner parity. Pruning tables are built
  at runtime by BFS from the solved state. The search keeps improving
  the best solution until a fixed node budget is spent; each single
  phase-2 attempt is capped so one dead-end G1 state cannot eat the
  whole budget.
- **Multi-orientation.** The same cube is solved with three different
  faces as the phase-1 "up" axis (U/D, B/F, R/L), by renaming the faces
  (a rotation of the stickers plus a relabelling of the colours), and
  the shortest of the three solutions wins. Different axes reach G1 at
  different depths, so the best of three is usually 1–2 moves shorter
  than any single axis. The identity axis gets half the budget; the
  other two get a quarter each, and only look for solutions strictly
  shorter than the best found so far (the bound prunes their search).
- **Deterministic.** All budgets are node counts, never the wall clock,
  so two runs write byte-identical output.

## Practice results (kit practice set, 10 cubes)

| | this solver | previous run's solver |
|---|---|---|
| Practice score | **697,332** | 667,388 |
| Moves | 19, 20, 19, 20, 19, 19, 20, 18, 19, 18 | 20, 20, 20, 20, 19, 20, 21, 18, 19, 20 |
| Wall time (2 runs) | 25.4 s / 25.2 s (limit 60 s) | ~17.5 s |
| Deterministic | yes (both runs byte-identical) | yes |

House baseline (make.fun two-phase 1.0.0) on this practice set: **585,405**
— our solver beats it by 111,927, comfortably above the qualifying bar.
A reward needs a score strictly above it.

## Honest weaknesses

- This is still a plain two-phase solver in JavaScript. The 29 November
  run's winner was a near-optimal WASM solver, and the top 50 were all
  WASM / multi-axis / G1-sandwich solvers. We do not have an optimal
  solver, a pattern database, or WASM speed; our solutions (18–20 moves
  on par 14–16 cubes) are 3–5 moves above the scramble length, while
  near-optimal solvers get within 0–2.
- Phase-2 pruning is the standard two-table max (slice+URtoDF+parity,
  slice+URFtoDLF+parity); it is the weakest link — most cubes stall at
  19–20 moves because the search cannot prove a shorter phase-2
  completion inside the attempt cap.
- The final set is drawn after the deadline from a new drand round, so
  practice numbers are only a guide; a harder draw (more par-16 cubes)
  lowers the score.

## Files

- `main.ts` — the whole solver (cube model, coordinates, tables,
  rotations, search, driver). Run as `node main.ts`; reads
  `/input/<id>/cube.txt`, writes `/output/<id>/solution.txt`.
- `LICENSE` — MIT.
- `.makefun/owner.json` — payout wallet.

## Badges

[![make.fun · rubiks-cube-solver-01-run-20261206](https://make.fun/badge/rubiks-cube-solver-01-run-20261206.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/yp295/rubiks-cube-solver-20261206/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/yp295/rubiks-cube-solver-20261206/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
