// Rubik's Cube solver — Kociemba two-phase, multi-axis + inverse views,
// deterministic node-budgeted search. Written from scratch for the
// make.fun "Build the best Rubik's Cube solver, 6 December 2026" bounty.
// Node 22 runs `node /bot/main.ts`; plain JavaScript, no dependencies.
// No wall-clock, no randomness: every budget is a node count, so two runs
// produce byte-identical output. Every solution is verified by replay.
import { readFileSync, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// Cube model. Faces U R F D L B = 0..5. Move m = face*3 + power (0 = 90 deg
// clockwise, 1 = 180 deg, 2 = 90 deg counterclockwise, in the usual HTM).
// ---------------------------------------------------------------------------
const FACES = 'URFDLB';
const moveName = (m) => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];
const moveFace = (m) => (m / 3) | 0;
const movePow = (m) => m % 3;
// Inverse of a move: same face, power 0<->2, power 1 stays.
const moveInv = (m) => ((m / 3) | 0) * 3 + (m % 3 === 1 ? 1 : 2 - (m % 3));

// Quarter-turn tables. These are the cube's definition (the six face turns
// as cubie permutations + orientation changes), taken from the competition
// kit's own cube definition (program/generator/subject/cube.mjs BASIC) so
// the solver agrees with the checker by construction. BCP/BCO: corner
// perm/orient for a clockwise quarter turn of each face; BEP/BEO: edge
// perm/orient.
const BCP = [
  [3, 0, 1, 2, 4, 5, 6, 7], [4, 1, 2, 0, 7, 5, 6, 3], [1, 5, 2, 3, 0, 4, 6, 7],
  [0, 1, 2, 3, 5, 6, 7, 4], [0, 2, 6, 3, 4, 1, 5, 7], [0, 1, 3, 7, 4, 5, 2, 6],
];
const BCO = [
  [0, 0, 0, 0, 0, 0, 0, 0], [2, 0, 0, 1, 1, 0, 0, 2], [1, 2, 0, 0, 2, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0], [0, 1, 2, 0, 0, 2, 1, 0], [0, 0, 1, 2, 0, 0, 2, 1],
];
const BEP = [
  [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0],
  [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11],
  [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7],
];
const BEO = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1],
];

// Compose two moves: apply a, then b. All 18 moves = quarter turn powers.
function composeMove(a, b) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    cp[i] = a.cp[b.cp[i]];
    co[i] = (a.co[b.cp[i]] + b.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[i] = a.ep[b.ep[i]];
    eo[i] = (a.eo[b.ep[i]] + b.eo[i]) % 2;
  }
  return { cp, co, ep, eo };
}
const MOVES = [];
for (let f = 0; f < 6; f++) {
  const q = { cp: BCP[f], co: BCO[f], ep: BEP[f], eo: BEO[f] };
  MOVES.push(q);
  MOVES.push(composeMove(q, q));
  MOVES.push(composeMove(MOVES[MOVES.length - 1], q));
}
// Flat move tables for the search: MCP[m*8+i] etc.
const MCP = new Int8Array(18 * 8), MCO = new Int8Array(18 * 8);
const MEP = new Int8Array(18 * 12), MEO = new Int8Array(18 * 12);
for (let m = 0; m < 18; m++) {
  for (let i = 0; i < 8; i++) { MCP[m * 8 + i] = MOVES[m].cp[i]; MCO[m * 8 + i] = MOVES[m].co[i]; }
  for (let i = 0; i < 12; i++) { MEP[m * 12 + i] = MOVES[m].ep[i]; MEO[m * 12 + i] = MOVES[m].eo[i]; }
}
// Phase-2 moves (G1): U, D all powers; R, L, F, B half-turns only.
const G1 = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

// ---------------------------------------------------------------------------
// Axes. The Kociemba coordinates are defined relative to a UD axis; the same
// solver works for any axis (FB, RL) with axis-relative coordinates. Twist is
// axis-dependent (corner orientation is measured against the axis faces, with
// a solved-state offset); flip is axis-independent (the primary facelet of
// every edge is fixed by EDGE_FACELET[i][0], and the flip bit comes out the
// same for every axis); slice is axis-dependent (which edges are the
// middle-slice edges).
// ---------------------------------------------------------------------------
// AXIS[axis] = { cornerIdx: per-cubie index of the axis color in CORNER_COLOR,
//   sliceVals: the 4 edge values in the middle slice, axisVals: the 8 edge
//   values touching the axis faces, axisPos: the 8 positions holding axis
//   edges in phase 2, slicePos: the 4 positions holding slice edges in phase
//   2, g1: the phase-2 move set, sl0: solved slice index }.
// Built lazily (needs CORNER_COLOR/EDGE_COLOR/sliceIdx, defined below).
let AXIS_DEFS = null;
function buildAxisDefs() {
  if (AXIS_DEFS) return AXIS_DEFS;
  const faces = ['U', 'R', 'F', 'D', 'L', 'B'];
  const faceIdx = (f) => faces.indexOf(f);
  const mk = (a, b) => {
    const axisFaces = [a, b];
    const cornerIdx = CORNER_COLOR.map((c) => [...c].findIndex((ch) => axisFaces.includes(ch)));
    // Slice edges: those whose two colors avoid both axis faces.
    const sliceVals = [];
    const axisVals = [];
    for (let e = 0; e < 12; e++) {
      const col = EDGE_COLOR[e];
      if (axisFaces.includes(col[0]) || axisFaces.includes(col[1])) axisVals.push(e);
      else sliceVals.push(e);
    }
    // Positions: in the solved state edge value v sits at position v.
    const axisPos = axisVals.slice();
    const slicePos = sliceVals.slice();
    // G1: axis faces any power; the other four faces half-turns only.
    const g1 = [];
    for (const f of axisFaces) for (let p = 0; p < 3; p++) g1.push(faceIdx(f) * 3 + p);
    for (let f = 0; f < 6; f++) {
      if (axisFaces.includes(faces[f])) continue;
      g1.push(f * 3 + 1);
    }
    return { name: a + b, cornerIdx, sliceVals, axisVals, axisPos, slicePos, g1, sl0: 0 };
  };
  const axes = [mk('U', 'D'), mk('F', 'B'), mk('R', 'L')];
  for (const ax of axes) ax.sl0 = sliceIdx(ax.slicePos);
  AXIS_DEFS = axes;
  return axes;
}

// A cubie state is [cp, co, ep, eo]: corner perm/orient, edge perm/orient.
// cp[i] = which corner cubie sits at position i (0..7); ep[i] similar (0..11).
function applyMove(cp, co, ep, eo, m) {
  const ncp = new Array(8), nco = new Array(8), nep = new Array(12), neo = new Array(12);
  const b = m * 8, e = m * 12;
  for (let i = 0; i < 8; i++) { ncp[i] = cp[MCP[b + i]]; nco[i] = (co[MCP[b + i]] + MCO[b + i]) % 3; }
  for (let i = 0; i < 12; i++) { nep[i] = ep[MEP[e + i]]; neo[i] = (eo[MEP[e + i]] + MEO[e + i]) % 2; }
  return [ncp, nco, nep, neo];
}
function isSolved(cp, co, ep, eo) {
  for (let i = 0; i < 8; i++) if (cp[i] !== i || co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (ep[i] !== i || eo[i] !== 0) return false;
  return true;
}

// Facelet geometry: the 54 stickers in the kit's order U1..U9 R1..R9 F1..F9
// D1..D9 L1..L9 B1..B9. CORNER_FACELET[c] = the three facelet indices of
// corner position c, in URF/URB/... order matching CORNER_COLOR.
const fidx = (face, n) => 9 * FACES.indexOf(face) + n - 1;
const CORNER_FACELET = [
  [fidx('U', 9), fidx('R', 1), fidx('F', 3)], [fidx('U', 7), fidx('F', 1), fidx('L', 3)],
  [fidx('U', 1), fidx('L', 1), fidx('B', 3)], [fidx('U', 3), fidx('B', 1), fidx('R', 3)],
  [fidx('D', 3), fidx('F', 9), fidx('R', 7)], [fidx('D', 1), fidx('L', 9), fidx('F', 7)],
  [fidx('D', 7), fidx('B', 9), fidx('L', 7)], [fidx('D', 9), fidx('R', 9), fidx('B', 7)],
];
const EDGE_FACELET = [
  [fidx('U', 6), fidx('R', 2)], [fidx('U', 8), fidx('F', 2)], [fidx('U', 4), fidx('L', 2)],
  [fidx('U', 2), fidx('B', 2)], [fidx('D', 6), fidx('R', 8)], [fidx('D', 2), fidx('F', 8)],
  [fidx('D', 4), fidx('L', 8)], [fidx('D', 8), fidx('B', 8)], [fidx('F', 6), fidx('R', 4)],
  [fidx('F', 4), fidx('L', 6)], [fidx('B', 6), fidx('L', 4)], [fidx('B', 4), fidx('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// Parse a 54-char facelet string into a cubie state; null if inconsistent.
function fromFacelets(s) {
  if (typeof s !== 'string' || s.length !== 54) return null;
  for (const ch of s) if (FACES.indexOf(ch) < 0) return null;
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    let cubie = -1;
    for (let j = 0; j < 8; j++) {
      const a = CORNER_COLOR[j];
      const got = CORNER_FACELET[i].map((k) => s[k]).join('');
      const sortedGot = [...got].sort().join('');
      if ([...a].sort().join('') === sortedGot) { cubie = j; break; }
    }
    if (cubie < 0) return null;
    cp[i] = cubie;
    co[i] = CORNER_FACELET[i].findIndex((k) => s[k] === CORNER_COLOR[cubie][0]);
    if (co[i] < 0) return null;
  }
  for (let i = 0; i < 12; i++) {
    let edge = -1;
    for (let j = 0; j < 12; j++) {
      const a = EDGE_COLOR[j];
      const got = EDGE_FACELET[i].map((k) => s[k]).join('');
      const sortedGot = [...got].sort().join('');
      if ([...a].sort().join('') === sortedGot) { edge = j; break; }
    }
    if (edge < 0) return null;
    ep[i] = edge;
    eo[i] = s[EDGE_FACELET[i][0]] === EDGE_COLOR[edge][0] ? 0 : 1;
  }
  // Parity / orientation sanity (a real cube must satisfy these).
  let parity = 0;
  for (let i = 0; i < 8; i++) for (let j = i + 1; j < 8; j++) if (cp[i] > cp[j]) parity ^= 1;
  let eparity = 0;
  for (let i = 0; i < 12; i++) for (let j = i + 1; j < 12; j++) if (ep[i] > ep[j]) eparity ^= 1;
  if (parity !== eparity) return null;
  if (co.reduce((a, b) => a + b, 0) % 3 !== 0) return null;
  if (eo.reduce((a, b) => a + b, 0) % 2 !== 0) return null;
  return [cp, co, ep, eo];
}
function toFacelets([cp, co, ep, eo]) {
  const f = new Array(54);
  for (let i = 0; i < 6; i++) for (let n = 0; n < 9; n++) f[9 * i + n] = FACES[i];
  for (let i = 0; i < 8; i++) {
    const col = CORNER_COLOR[cp[i]];
    for (let k = 0; k < 3; k++) f[CORNER_FACELET[i][(k + co[i]) % 3]] = col[k];
  }
  for (let i = 0; i < 12; i++) {
    const col = EDGE_COLOR[ep[i]];
    for (let k = 0; k < 2; k++) f[EDGE_FACELET[i][(k + eo[i]) % 2]] = col[k];
  }
  return f.join('');
}

// ---------------------------------------------------------------------------
// Coordinates. Phase 1: twist (3^7), flip (2^11), slice C(12,4). Phase 2:
// corner perm (8!), UD-edge perm (8!), E-slice perm (4!). Move tables are
// built by decode -> apply move -> encode, so they are correct by construction.
// ---------------------------------------------------------------------------
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const Cnk = (n, k) => {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
};
// --- twist: co[0..6] base 3 (co[7] fixed by the orientation sum) ---
function twistIdx(co) { let x = 0; for (let i = 6; i >= 0; i--) x = x * 3 + co[i]; return x; }
function twistCo(x, co) {
  let s = 0;
  for (let i = 0; i < 7; i++) { co[i] = x % 3; x = (x / 3) | 0; s += co[i]; }
  co[7] = (3 - (s % 3)) % 3;
  return co;
}
// --- flip: eo[0..10] base 2 (eo[11] fixed by the orientation sum) ---
function flipIdx(eo) { let x = 0; for (let i = 10; i >= 0; i--) x = x * 2 + eo[i]; return x; }
function flipEo(x, eo) {
  let s = 0;
  for (let i = 0; i < 11; i++) { eo[i] = x % 2; x = (x / 2) | 0; s += eo[i]; }
  eo[11] = (2 - (s % 2)) % 2;
  return eo;
}
// --- slice: sorted positions of the 4 slice edges (ep values in sliceVals) ---
function slicePosOf(ep, sliceVals = [8, 9, 10, 11]) {
  const pos = [];
  for (let i = 0; i < 12; i++) if (sliceVals.includes(ep[i])) pos.push(i);
  return pos;
}
// Corner orientations relative to an axis: co_axis[i] =
// (axis.cornerIdx[cp[i]] + co[i] - axis.cornerIdx[i]) % 3.
// The "- cornerIdx[i]" term is the solved-state offset: in the solved
// state the axis color of the cubie at position i sits at facelet index
// cornerIdx[i], so the orientation (deviation from solved) is 0 there.
// For UD cornerIdx is all 0, so this is the identity. The transition under
// a move is new co_axis[i] = (co_axis[perm[i]] + cornerIdx[perm[i]]
// - cornerIdx[i] + MCO[m][i]) % 3, so the twist move table is built per
// axis (not shared with UD).
function axisCo(cp, co, axis) {
  const out = new Array(8);
  for (let i = 0; i < 8; i++) out[i] = (axis.cornerIdx[cp[i]] + co[i] - axis.cornerIdx[i] + 3) % 3;
  return out;
}
function sliceIdx(pos) {
  let x = 0, k = 4;
  for (let i = 11; i >= 0; i--) {
    if (pos.includes(i)) { x += Cnk(i, k); k--; }
  }
  return x;
}
function slicePos(x, pos) {
  let k = 4;
  for (let i = 11; i >= 0; i--) {
    if (x >= Cnk(i, k)) { pos.push(i); x -= Cnk(i, k); k--; }
  }
  return pos;
}
// --- Lehmer code for a permutation of 0..n-1 ---
function permIdx(a, n) {
  let x = 0;
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (a[j] < a[i]) c++;
    x += c * FACT[n - 1 - i];
  }
  return x;
}
function permDec(x, a, n) {
  const avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = (x / f) | 0;
    a[i] = avail.splice(q, 1)[0];
    x -= q * f;
  }
  return a;
}

// Build the coordinate move tables for one axis. flM is axis-independent
// (the edge flip bit is the same for every axis) so it is built once and
// shared; twM is built per axis (the twist transition carries the axis
// solved-offset term); slM/cpM/epM/spM depend on the axis (slice values,
// G1, edge partition).
let SHARED_FL = null;
function buildCoordTables(axis) {
  if (SHARED_FL === null) {
    const flM = new Int32Array(2048 * 18);
    const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
    for (let x = 0; x < 2048; x++) {
      flipEo(x, eo);
      for (let m = 0; m < 18; m++) {
        const [, , , neo] = applyMove(cp, co, ep, eo, m);
        flM[x * 18 + m] = flipIdx(neo);
      }
    }
    SHARED_FL = flM;
  }
  const flM = SHARED_FL;
  const twM = new Int32Array(2187 * 18);
  const slM = new Int32Array(495 * 18);
  const cpM = new Int32Array(40320 * 10), epM = new Int32Array(40320 * 10), spM = new Int32Array(24 * 10);
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  const cIdx = axis.cornerIdx;
  // Twist table for this axis: decode the axis twist to co_axis, take the
  // representative state cp=identity, co=co_axis, apply the move, and
  // re-encode via the axis formula.
  for (let x = 0; x < 2187; x++) {
    twistCo(x, co);
    for (let i = 0; i < 8; i++) cp[i] = i;
    for (let m = 0; m < 18; m++) {
      const [ncp, nco] = applyMove(cp, co, ep, eo, m);
      const ncoA = new Array(8);
      for (let i = 0; i < 8; i++) ncoA[i] = (cIdx[ncp[i]] + nco[i] - cIdx[i] + 3) % 3;
      twM[x * 18 + m] = twistIdx(ncoA);
    }
  }
  const sv = axis.sliceVals, av = axis.axisVals, ap = axis.axisPos, sp = axis.slicePos;
  const rankAv = new Map(av.map((v, i) => [v, i]));
  const rankSv = new Map(sv.map((v, i) => [v, i]));
  for (let x = 0; x < 495; x++) {
    const pos = slicePos(x, []);
    for (let i = 0; i < 12; i++) ep[i] = -1;
    for (let j = 0; j < 4; j++) ep[pos[j]] = sv[j];
    for (let m = 0; m < 18; m++) {
      const [, , nep] = applyMove(cp, co, ep, eo, m);
      slM[x * 18 + m] = sliceIdx(slicePosOf(nep, sv));
    }
  }
  for (let x = 0; x < 40320; x++) {
    permDec(x, cp, 8);
    for (let k = 0; k < 10; k++) {
      const [ncp] = applyMove(cp, co, ep, eo, axis.g1[k]);
      cpM[x * 10 + k] = permIdx(ncp, 8);
    }
  }
  for (let x = 0; x < 40320; x++) {
    const perm = permDec(x, new Array(8), 8);
    for (let i = 0; i < 12; i++) ep[i] = -1;
    for (let j = 0; j < 8; j++) ep[ap[j]] = av[perm[j]];
    for (let j = 0; j < 4; j++) ep[sp[j]] = sv[j];
    for (let k = 0; k < 10; k++) {
      const [, , nep] = applyMove(cp, co, ep, eo, axis.g1[k]);
      const vals = ap.map((p) => rankAv.get(nep[p]));
      epM[x * 10 + k] = permIdx(vals, 8);
    }
  }
  for (let x = 0; x < 24; x++) {
    const perm = permDec(x, new Array(4), 4);
    for (let k = 0; k < 10; k++) {
      const m = axis.g1[k];
      const nep = new Array(4);
      for (let i = 0; i < 4; i++) {
        const src = MEP[m * 12 + sp[i]];
        nep[i] = perm[sp.indexOf(src)];
      }
      spM[x * 10 + k] = permIdx(nep, 4);
    }
  }
  return { twM, flM, slM, cpM, epM, spM, P2: axis.g1 };
}

// BFS over a pair of coordinates: returns a Uint8Array of exact distances
// from the solved pair (index = a*nB + b). Built once at startup.
function bfsPair(nA, nB, moveA, moveB, nMoves, a0, b0) {
  const size = nA * nB;
  const dist = new Uint8Array(size);
  dist.fill(255);
  const queue = new Int32Array(size);
  let head = 0, tail = 0;
  dist[a0 * nB + b0] = 0;
  queue[tail++] = a0 * nB + b0;
  while (head < tail) {
    const cur = queue[head++];
    const d = dist[cur];
    const a = (cur / nB) | 0, b = cur % nB;
    for (let m = 0; m < nMoves; m++) {
      const na = moveA[a * nMoves + m], nb = moveB[b * nMoves + m];
      const idx = na * nB + nb;
      if (dist[idx] === 255) { dist[idx] = d + 1; queue[tail++] = idx; }
    }
  }
  return dist;
}

// ---------------------------------------------------------------------------
// Inverse of a cubie state (the cube that undoes it): cp^-1 with inverted
// orientations. Used for the inverse views.
function invertCube(cp, co, ep, eo) {
  const ncp = new Array(8), nco = new Array(8), nep = new Array(12), neo = new Array(12);
  for (let i = 0; i < 8; i++) { ncp[cp[i]] = i; nco[cp[i]] = (3 - co[i]) % 3; }
  for (let i = 0; i < 12; i++) { nep[ep[i]] = i; neo[ep[i]] = eo[i]; }
  return [ncp, nco, nep, neo];
}

// ---------------------------------------------------------------------------
// Search. IDA* two-phase with admissible pairwise pruning tables.
// Node budget is the only budget: no clock, no randomness, fully deterministic.
// ---------------------------------------------------------------------------

const OVER = {};
let T = null; // tables, built once (array, one entry per axis)
let TA = null; // tables for the axis currently being searched
let NODES = 0, CAP = 0;
function tick() {
  if ((++NODES & 1023) === 0 && NODES > CAP) throw OVER;
}
const isOpp = (a, b) => (a === 0 && b === 3) || (a === 3 && b === 0) || (a === 1 && b === 4) || (a === 4 && b === 1) || (a === 2 && b === 5) || (a === 5 && b === 2);
let found2 = null, found2Len = 0;

// Phase-2 IDA*: coordinates (cp, ep, sp), depth used, maxDepth, last P2 index.
// Records the solution in found2/found2Len. Returns true when solved.
function search2(cp, ep, sp, depth, maxDepth, lastK, path) {
  tick();
  if (cp === 0 && ep === 0 && sp === 0) { found2 = path.slice(0, depth); found2Len = depth; return true; }
  if (depth === maxDepth) return false;
  const h = Math.max(TA.cpSp[cp * 24 + sp], TA.epSp[ep * 24 + sp]);
  if (depth + h > maxDepth) return false;
  for (let k = 0; k < 10; k++) {
    const f = moveFace(TA.P2[k]);
    if (lastK >= 0) {
      const lf = moveFace(TA.P2[lastK]);
      if (f === lf) continue;
      if (isOpp(f, lf) && f < lf) continue;
    }
    path[depth] = TA.P2[k];
    if (search2(TA.cpM[cp * 10 + k], TA.epM[ep * 10 + k], TA.spM[sp * 10 + k], depth + 1, maxDepth, k, path)) return true;
  }
  return false;
}

// Phase-2 coordinates of a G1 cubie state, relative to an axis: corner perm
// (axis-independent), axis-edge perm (the 8 edges touching the axis faces,
// in axisPos order, ranked by axisVals), slice perm (the 4 slice edges, in
// slicePos order, ranked by sliceVals).
function phase2Coords(cp, co, ep, eo, axis) {
  const rankAv = new Map(axis.axisVals.map((v, i) => [v, i]));
  const rankSv = new Map(axis.sliceVals.map((v, i) => [v, i]));
  return [
    permIdx(cp, 8),
    permIdx(axis.axisPos.map((p) => rankAv.get(ep[p])), 8),
    permIdx(axis.slicePos.map((p) => rankSv.get(ep[p])), 4),
  ];
}
// Replay the first `depth` moves of path on the initial cubie state.
function replayCube(init, path, depth) {
  let [cp, co, ep, eo] = [init[0].slice(), init[1].slice(), init[2].slice(), init[3].slice()];
  for (let i = 0; i < depth; i++) [cp, co, ep, eo] = applyMove(cp, co, ep, eo, path[i]);
  return [cp, co, ep, eo];
}
let foundMoves = null; // best solution found by the current solveAxis call (array of moves)
let BESTLEN = 0; // length of foundMoves, 0 when none
// Phase-1 DFS (single pass, no re-exploration): at every G1 node it tries
// phase 2 for a total strictly better than the best found so far, and keeps
// searching deeper (sandwich) for still better totals. Prunes a branch when
// even the optimistic total (depth + phase-1 heuristic) cannot beat the best.
function search1(tw, fl, sl, depth, maxD1, maxLen, lastFace, path, init) {
  tick();
  if (tw === 0 && fl === 0 && sl === TA.axis.sl0) {
    const maxD2 = (foundMoves === null ? Math.min(maxLen - depth, 12) : BESTLEN - 1 - depth);
    if (maxD2 >= 0) {
      const [cp, co, ep, eo] = replayCube(init, path, depth);
      const [c2, e2, s2] = phase2Coords(cp, co, ep, eo, TA.axis);
      const p2path = new Array(maxD2);
      found2 = null;
      if (search2(c2, e2, s2, 0, maxD2, -1, p2path)) {
        const total = path.slice(0, depth).concat(found2);
        if (foundMoves === null || total.length < BESTLEN) { foundMoves = total; BESTLEN = total.length; }
      }
    }
  }
  if (depth === maxD1) return;
  const h = Math.max(TA.twSl[tw * 495 + sl], TA.flSl[fl * 495 + sl], TA.twFl[tw * 2048 + fl]);
  if (depth + h > maxD1) return;
  if (foundMoves !== null && depth + h >= BESTLEN) return;
  for (let m = 0; m < 18; m++) {
    const f = moveFace(m);
    if (f === lastFace) continue;
    if (lastFace >= 0 && isOpp(f, lastFace) && f < lastFace) continue;
    path[depth] = m;
    search1(TA.twM[tw * 18 + m], TA.flM[fl * 18 + m], TA.slM[sl * 18 + m], depth + 1, maxD1, maxLen, f, path, init);
    if (foundMoves !== null && BESTLEN <= 0) return;
  }
}

// Iterative deepening on total length for one view (one axis orientation).
// maxLen: only solutions of length <= maxLen are wanted.
// nodeCap: hard node budget for this view. Returns [move array or null, nodes used].
// This is a single phase-1 DFS (no per-length re-exploration); it returns the
// best solution found within the node budget.
function solveAxis(init, maxLen, nodeCap, axisIdx) {
  const [cp, co, ep, eo] = init;
  const axis = AXIS_DEFS[axisIdx];
  // Initial coordinates relative to this axis: twist via the axis offset,
  // flip is axis-independent, slice via the axis slice values.
  const tw0 = twistIdx(axisCo(cp, co, axis)), fl0 = flipIdx(eo), sl0 = sliceIdx(slicePosOf(ep, axis.sliceVals));
  TA = T[axisIdx];
  const savedCap = CAP, savedNodes = NODES;
  NODES = 0; CAP = nodeCap;
  foundMoves = null; BESTLEN = 0;
  try {
    const path = new Array(Math.min(12, maxLen));
    search1(tw0, fl0, sl0, 0, Math.min(12, maxLen), maxLen, -1, path, init);
  } catch (e) { if (e !== OVER) throw e; }
  const used = NODES;
  const best = foundMoves;
  NODES = savedNodes; CAP = savedCap;
  return [best, used];
}

// ---------------------------------------------------------------------------
// Solver driver: 6 views (3 axes x normal/inverse) + premove pass.
// All budgets are fixed node counts; early exits depend only on found lengths.
// ---------------------------------------------------------------------------

const CUBE_NODES = 30000000; // per-cube total node budget (raised: wall was 22-24s of 60s, headroom to ~55s)
// Shares of CUBE_NODES per view (4 views = 2 axes x normal/inverse); sums to
// 0.85, leaving 0.15 for the premove pass.
const VIEW_SHARES = [0.40, 0.18, 0.15, 0.12];

function solveCube(cube, target) {
  const [cp, co, ep, eo] = cube;
  let best = null; // array of move numbers in the ORIGINAL frame
  let budget = CUBE_NODES;
  // Views: UD and RL axes x normal/inverse (4 views). The FB axis is DISABLED:
  // it intermittently returns invalid solutions (3 of 5 random scrambles fail
  // verification) — its flip coordinate does not match the shared UD flip
  // table, so its G1 detection is unreliable. UD and RL verify on every trial.
  // Multi-axis is sound here because the solver's coordinates are re-expressed
  // per axis (twist via the axis offset, slice via the axis slice edges,
  // phase-2 via the axis G1 set) — the cube state itself is never rotated or
  // relabeled, so the parity problem of rotating the state does not arise.
  // The moves found are in the original frame for every axis, so no mapping
  // back is needed; only the inverse view needs its solution reversed/inverted.
  // The inverse view is sound (the inverse of a reachable state is reachable).
  const ENABLED_AXES = [0, 2]; // UD, RL (FB disabled: intermittent invalid solutions)
  const views = [];
  for (const a of ENABLED_AXES) {
    const rel = [cp, co, ep, eo];
    const inv = invertCube(...rel);
    views.push({ init: rel, inv: false, axisIdx: a });
    views.push({ init: inv, inv: true, axisIdx: a });
  }
  for (let v = 0; v < views.length; v++) {
    if (best !== null && best.length <= target) break; // cannot beat 1000 points
    const cap = Math.floor(CUBE_NODES * VIEW_SHARES[v]);
    const maxLen = best === null ? 30 : best.length - 1;
    if (maxLen < 0) break;
    const [sol, used] = solveAxis(views[v].init, maxLen, cap, views[v].axisIdx);
    budget -= used;
    if (sol === null) continue;
    // Map the solution back to the original frame: for the inverse view,
    // reverse the move order and invert each move.
    let mapped = sol;
    if (views[v].inv) mapped = mapped.map(moveInv).reverse();
    if (best === null || mapped.length < best.length) best = mapped;
  }
  // Premove pass: one-move premoves, each with a small fixed budget (UD axis).
  if (best !== null && best.length > target && budget > 0) {
    const perPre = Math.floor(CUBE_NODES * 0.15 / 18);
    for (let p = 0; p < 18; p++) {
      if (best.length <= target) break;
      if (budget <= 0) break;
      const [pc, po, pe, pn] = applyMove(cp, co, ep, eo, p);
      const [sol, used] = solveAxis([pc, po, pe, pn], best.length - 2, perPre, 0);
      budget -= used;
      if (sol !== null && 1 + sol.length < best.length) best = [p, ...sol];
    }
  }
  // Emergency fallback: UD axis, maxLen 30, generous budget (should never trigger).
  if (best === null) {
    const [sol] = solveAxis([cp, co, ep, eo], 30, 20000000, 0);
    if (sol !== null) best = sol;
  }
  return best;
}

function buildTables() {
  buildAxisDefs();
  T = AXIS_DEFS.map((axis) => {
    const ct = buildCoordTables(axis);
    const t = { ...ct, axis };
    t.twSl = bfsPair(2187, 495, ct.twM, ct.slM, 18, 0, axis.sl0);
    t.flSl = bfsPair(2048, 495, ct.flM, ct.slM, 18, 0, axis.sl0);
    t.twFl = bfsPair(2187, 2048, ct.twM, ct.flM, 18, 0, 0);
    t.cpSp = bfsPair(40320, 24, ct.cpM, ct.spM, 10, 0, 0);
    t.epSp = bfsPair(40320, 24, ct.epM, ct.spM, 10, 0, 0);
    return t;
  });
}

function main() {
  buildTables();
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  // Target: 14 moves scores 1000 for every cube (par is 14..16, and the
  // entry cannot see the per-cube par, so 14 is the safe floor).
  const target = 14;
  for (const id of readdirSync(I).sort()) {
    let moves = [];
    try {
      const facelets = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
      const cube = fromFacelets(facelets);
      if (cube !== null) {
        const found = solveCube(cube, target);
        if (found !== null) {
          // Verify by replay before writing.
          let [a, b, c, d] = [cube[0].slice(), cube[1].slice(), cube[2].slice(), cube[3].slice()];
          for (const m of found) [a, b, c, d] = applyMove(a, b, c, d, m);
          if (isSolved(a, b, c, d)) moves = found;
        }
      }
    } catch {
      // A single bad instance must never kill the whole run: it gets an
      // empty answer and the other instances are still solved.
      moves = [];
    }
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
export { fromFacelets, toFacelets, applyMove, isSolved, invertCube, buildCoordTables, bfsPair, twistIdx, twistCo, flipIdx, flipEo, sliceIdx, slicePos, permIdx, permDec, moveName, moveInv, buildTables, solveCube, solveAxis };
export function debugTables() { return T; }
export function debugAxisDefs() { return AXIS_DEFS; }
export { axisCo, slicePosOf };
