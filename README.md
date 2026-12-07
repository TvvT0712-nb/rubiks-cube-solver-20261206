[![make.fun · rubiks-cube-solver-01-run-20261206](https://make.fun/badge/rubiks-cube-solver-01-run-20261206.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)

# Rubik's Cube Solver — make.fun 2026-12-06

A fast, deterministic Kociemba two-phase solver written in plain JavaScript
(single file, no dependencies, no WASM, no network).

## How it works

- Cubie model (corner/edge permutation + orientation) with move tables
  composed from the six quarter-turns (the kit's own cube definition).
- Coordinates: phase 1 = twist (3^7), flip (2^11), slice (C(12,4));
  phase 2 = corner permutation (8!), axis-edge permutation (8!),
  E-slice permutation (4!). All coordinates are built **per axis**
  (UD, FB, RL): twist, flip, slice and phase-2 tables are axis-relative.
  Flip is axis-dependent — sharing the UD flip table across axes is wrong
  (it made the FB axis return invalid solutions); each axis gets its own
  flip table, built by a verified fast construction.
- Combined pruning tables for a tight phase-1 heuristic: (twist,slice),
  (flip,slice), and (twist,flip) — the (twist,flip) table is built only
  for UD and FB (the axes where it earns moves); RL uses max(twist,slice),
  max(flip,slice). Phase-2 (corner-perm,E-edge) and (axis-edge,E-edge).
- Two-phase IDA* search: phase 1 enumerates prefixes to the G1 subgroup
  (checking G1 at every node, so a G1 state found early can still be
  extended — the "sandwich" effect); phase 2 is an optimal IDA* per prefix.
- Six views (3 axes x the cube and its inverse) are searched with
  node-budget shares [0.45, 0.17, 0.12, 0.10, 0.07, 0.06] and the best
  solution kept. Phase-1 children are tried in ascending child-heuristic
  order near the top of the tree (depth < 4), so a short solution is found
  early and tightens the best-length bound for the rest of the search. A 90-degree whole-cube rotation was deliberately NOT
  used: it moves the centers, so the rotated cubie state has
  parity(cp) != parity(ep) and no face-turn sequence can solve it
  (verified against the kit's own parser, which rejects the rotated
  facelet string as invalid). No premove pass: 18 x 250k-node premoves
  never improved a cube in 30 trials.
- The search is budgeted **only by deterministic node counts** — never by
  wall-clock time, `Date.now()`, or randomness — so the output is
  byte-identical across runs (verified: two full practice runs produced
  byte-identical solutions). Every solution is verified by replay before
  it is written; a cube that fails is answered with an empty solution
  rather than killing the whole run, so every instance is answered.

## Results (practice set, kit scorer)

- Score **711,462** / 1,000,000; answered 10/10; passed.
- Moves: 19, 20, 20, 19, 19, 19, 20, 18, 19, 16 (avg 18.90).
- Runtime ~47 s CPU total (build ~8 s + search ~39 s) at 25M nodes/cube
  (60 s wall limit, 1 CPU); the node cap bounds the worst case regardless
  of final-set difficulty. Same CPU profile as v2 (710,792), verified on
  the same machine.
- v3 change: phase-1 children tried in ascending child-heuristic order,
  but only near the top of the tree (depth < 4) — the early BESTLEN
  tightening is what pays; ordering at all depths cost ~30% CPU for no
  extra score (measured: full-depth ordering also 711,462 at ~60 s CPU).
  Deterministic: two full practice runs byte-identical.
- Generalization (30 fresh random 16–18-move scrambles, kit generator):
  30/30 solved and valid (verified by replay with the kit's cube model),
  avg 18.57 moves, worst 21.

## Notes on the prize line

The practice-set leaderboard plateau is 838,982 (avg ~16.8 moves), set by
near-optimal multi-axis solvers. This entry (avg 18.90) is below that
line; reaching it would need a different algorithm class (optimal or
near-optimal search with pattern databases), not more tuning of this
two-phase engine.
