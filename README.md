[![make.fun · rubiks-cube-solver-01-run-20261206](https://make.fun/badge/rubiks-cube-solver-01-run-20261206.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)

# Rubik's Cube Solver — make.fun 2026-12-06

A fast, deterministic Kociemba two-phase solver written in plain JavaScript
(single file, no dependencies, no WASM, no network).

## How it works

- Cubie model (corner/edge permutation + orientation) with move tables
  composed from the six quarter-turns (the kit's own cube definition).
- Coordinates: phase 1 = twist (3^7), flip (2^11), slice (C(12,4));
  phase 2 = corner permutation (8!), UD-edge permutation (8!),
  E-slice permutation (4!).
- Combined pruning tables for a tight phase-1 heuristic: (twist,slice),
  (flip,slice), and (twist,flip); phase-2 (corner-perm,E-edge) and
  (UD-edge,E-edge).
- Two-phase IDA* search: phase 1 enumerates prefixes to the G1 subgroup
  (checking G1 at every node, so a G1 state found early can still be
  extended — the "sandwich" effect); phase 2 is an optimal IDA* per prefix.
- Two views (the cube and its inverse) are searched and the best solution
  kept, plus a one-move premove pass. A 90-degree whole-cube rotation was
  deliberately NOT used: it moves the centers, so the rotated cubie state
  has parity(cp) != parity(ep) and no face-turn sequence can solve it
  (verified against the kit's own parser, which rejects the rotated
  facelet string as invalid).
- The search is budgeted **only by deterministic node counts** — never by
  wall-clock time, `Date.now()`, or randomness — so the output is
  byte-identical across runs. Every solution is verified by replay before
  it is written; a cube that fails is answered with an empty solution
  rather than killing the whole run, so every instance is answered.

## Results (practice set, kit scorer)

- Score **692,000** / 1,000,000; answered 10/10; passed.
- Moves: 20, 20, 20, 20, 20, 20, 20, 18, 19, 16 (avg 19.3).
- Runtime ~22 s for all 10 cubes on this machine (60 s limit, 1 CPU).
- Generalization (30 fresh random 16–18-move scrambles): 30/30 solved,
  avg 18.8 moves, worst 21, score 729,000.

## Run

```sh
node main.ts
```

Reads `/input/<id>/cube.txt` (or `$MAKEFUN_INPUT_DIR`) and writes
`/output/<id>/solution.txt` (or `$MAKEFUN_OUTPUT_DIR`).
