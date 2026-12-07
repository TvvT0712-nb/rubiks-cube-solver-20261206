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
// a solved-state offset); flip is axis-dependent too (the edge flip bit is
// defined against the axis faces, with a secondary face pair per axis —
// sharing the UD flip table across axes is WRONG and made the FB axis
// return invalid solutions; see buildFlipD/buildFlipTable); slice is
// axis-dependent (which edges are the middle-slice edges).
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
// --- Flat, allocation-free helpers for table building (scratch reuse) ---
const _avail = new Int8Array(12);
function permDecFlat(x, a, n) {
  for (let i = 0; i < n; i++) _avail[i] = i;
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = (x / f) | 0;
    a[i] = _avail[q];
    for (let j = q; j < n - 1 - i; j++) _avail[j] = _avail[j + 1];
    x -= q * f;
  }
  return a;
}
function permIdxFlat(a, n) {
  let x = 0;
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (a[j] < a[i]) c++;
    x += c * FACT[n - 1 - i];
  }
  return x;
}
// Scratch cubie arrays for table building (reused, never escape).
const _cp = new Int8Array(8), _co = new Int8Array(8), _ep = new Int8Array(12), _eo = new Int8Array(12);
const _ncp = new Int8Array(8), _nco = new Int8Array(8), _nep = new Int8Array(12), _neo = new Int8Array(12);
const _tmp8 = new Int8Array(8), _tmp4 = new Int8Array(4);

// Axis-relative edge flip. For axis (A,B) with secondary pair SEC (the
// F/B faces of the relabelling rotation that sends U/D to A/B), the primary
// facelet of a position is its A/B facelet if it touches one, else its SEC
// facelet; the primary color of an edge is its A/B color if it has one,
// else its SEC color. aeo[i] = 0 iff the primary color of the edge at
// position i sits on the primary facelet. Verified: the flip table built
// from this definition predicts random states exactly, for every axis
// (the old code wrongly shared the UD flip table across axes, which made
// the FB axis return invalid solutions). Algebraically,
// aeo[i] = eo[i] ^ d[i][ep[i]] with d[i][e] = p_i ^ q(e), p_i = 0 if the
// primary facelet is EF[i][0] else 1, q(e) = index of the primary color in
// EDGE_COLOR[e]. Secondary pairs: UD -> F/B, RL -> F/B, FB -> U/D.
const AXIS_SEC = { UD: ['F', 'B'], RL: ['F', 'B'], FB: ['U', 'D'] };
function buildFlipD(axis) {
  const axisFaces = axis.name.split('');
  const sec = AXIS_SEC[axis.name];
  const d = new Int8Array(12 * 12);
  for (let i = 0; i < 12; i++) {
    const flets = EDGE_FACELET[i];
    let pf = -1;
    for (const k of flets) if (axisFaces.includes(FACES[(k / 9) | 0])) { pf = k; break; }
    if (pf < 0) for (const k of flets) if (sec.includes(FACES[(k / 9) | 0])) { pf = k; break; }
    const p = pf === flets[0] ? 0 : 1;
    for (let e = 0; e < 12; e++) {
      const col = EDGE_COLOR[e];
      let pc = '';
      for (const c of col) if (axisFaces.includes(c)) { pc = c; break; }
      if (!pc) for (const c of col) if (sec.includes(c)) { pc = c; break; }
      d[i * 12 + e] = p ^ col.indexOf(pc);
    }
  }
  return d;
}
// Axis flip index of a cubie state, from its (ep, eo) and the axis d-table.
function axisFlipIdx(ep, eo, d) {
  let x = 0;
  for (let i = 10; i >= 0; i--) x = x * 2 + (eo[i] ^ d[i * 12 + ep[i]]);
  return x;
}
// Per-axis flip move table, built by the representative construction:
// state with ep = identity and axis-flip x, apply each move, re-encode.
function buildFlipTable(d) {
  const flM = new Int32Array(2048 * 18);
  for (let x = 0; x < 2048; x++) {
    // Decode x to axis-eo bits; representative UD eo for ep = identity:
    // eo[i] = aeo[i] ^ d[i][i].
    let s = 0;
    for (let i = 0; i < 11; i++) { _eo[i] = ((x >> i) & 1) ^ d[i * 12 + i]; s += (x >> i) & 1; }
    _eo[11] = ((2 - (s % 2)) % 2) ^ d[11 * 12 + 11];
    for (let i = 0; i < 12; i++) _ep[i] = i;
    for (let m = 0; m < 18; m++) {
      const b = m * 12;
      // After the move, ep'[i] = MEP[m*12+i] (ep was identity) and
      // eo'[i] = eo[MEP] + MEO; aeo'[i] = eo'[i] ^ d[i][ep'[i]].
      let y = 0;
      for (let i = 10; i >= 0; i--) {
        const src = MEP[b + i];
        const aeo = ((_eo[src] + MEO[b + i]) % 2) ^ d[i * 12 + src];
        y = y * 2 + aeo;
      }
      flM[x * 18 + m] = y;
    }
  }
  return flM;
}

// Build the coordinate move tables for one axis. The flip table is built
// PER AXIS (the UD flip table is wrong for FB); twM is built per axis;
// slM/cpM/epM/spM depend on the axis (slice values, G1, edge partition).
// All construction uses flat scratch arrays (no per-entry allocation).
function buildCoordTables(axis) {
  const flipD = buildFlipD(axis);
  const flM = buildFlipTable(flipD);
  const twM = new Int32Array(2187 * 18);
  const slM = new Int32Array(495 * 18);
  const cpM = new Int32Array(40320 * 10), epM = new Int32Array(40320 * 10), spM = new Int32Array(24 * 10);
  const cIdx = axis.cornerIdx;
  // Twist table: representative cp = identity, co = decoded axis twist.
  for (let x = 0; x < 2187; x++) {
    twistCo(x, _co);
    for (let i = 0; i < 8; i++) _cp[i] = i;
    for (let m = 0; m < 18; m++) {
      const b = m * 8;
      for (let i = 0; i < 8; i++) { _ncp[i] = _cp[MCP[b + i]]; _nco[i] = (_co[MCP[b + i]] + MCO[b + i]) % 3; }
      for (let i = 0; i < 8; i++) _tmp8[i] = (cIdx[_ncp[i]] + _nco[i] - cIdx[i] + 3) % 3;
      twM[x * 18 + m] = twistIdx(_tmp8);
    }
  }
  const sv = axis.sliceVals, av = axis.axisVals, ap = axis.axisPos, sp = axis.slicePos;
  const rankAv = new Int8Array(12).fill(-1), rankSv = new Int8Array(12).fill(-1);
  for (let i = 0; i < 8; i++) rankAv[av[i]] = i;
  for (let i = 0; i < 4; i++) rankSv[sv[i]] = i;
  // Slice table: representative ep has the slice edges at the decoded positions.
  for (let x = 0; x < 495; x++) {
    const pos = slicePos(x, []);
    for (let i = 0; i < 12; i++) _ep[i] = -1;
    for (let j = 0; j < 4; j++) _ep[pos[j]] = sv[j];
    for (let m = 0; m < 18; m++) {
      const b = m * 12;
      for (let i = 0; i < 12; i++) _nep[i] = _ep[MEP[b + i]];
      slM[x * 18 + m] = sliceIdx(slicePosOf(_nep, sv));
    }
  }
  // Corner-perm table under the axis G1 moves.
  for (let x = 0; x < 40320; x++) {
    permDecFlat(x, _cp, 8);
    for (let k = 0; k < 10; k++) {
      const b = axis.g1[k] * 8;
      for (let i = 0; i < 8; i++) _ncp[i] = _cp[MCP[b + i]];
      cpM[x * 10 + k] = permIdxFlat(_ncp, 8);
    }
  }
  // Axis-edge-perm table under the axis G1 moves.
  for (let x = 0; x < 40320; x++) {
    permDecFlat(x, _tmp8, 8);
    for (let i = 0; i < 12; i++) _ep[i] = -1;
    for (let j = 0; j < 8; j++) _ep[ap[j]] = av[_tmp8[j]];
    for (let j = 0; j < 4; j++) _ep[sp[j]] = sv[j];
    for (let k = 0; k < 10; k++) {
      const b = axis.g1[k] * 12;
      for (let i = 0; i < 12; i++) _nep[i] = _ep[MEP[b + i]];
      for (let j = 0; j < 8; j++) _tmp8[j] = rankAv[_nep[ap[j]]];
      epM[x * 10 + k] = permIdxFlat(_tmp8, 8);
    }
  }
  // Slice-perm table under the axis G1 moves.
  for (let x = 0; x < 24; x++) {
    permDecFlat(x, _tmp4, 4);
    for (let k = 0; k < 10; k++) {
      const m = axis.g1[k];
      const b = m * 12;
      for (let i = 0; i < 4; i++) {
        const src = MEP[b + sp[i]];
        _tmp8[i] = _tmp4[sp.indexOf(src)];
      }
      spM[x * 10 + k] = permIdxFlat(_tmp8, 4);
    }
  }
  return { twM, flM, slM, cpM, epM, spM, P2: axis.g1, flipD, rankAv, rankSv };
}

// BFS over a pair of coordinates: returns a Uint8Array of exact distances
// from the solved pair (index = a*nB + b). Built once at startup.
// Two parallel queues avoid a division/modulo per dequeued state.
function bfsPair(nA, nB, moveA, moveB, nMoves, a0, b0) {
  const size = nA * nB;
  const dist = new Uint8Array(size);
  dist.fill(255);
  const qa = new Int32Array(size), qb = new Int32Array(size);
  let head = 0, tail = 0;
  dist[a0 * nB + b0] = 0;
  qa[tail] = a0; qb[tail] = b0; tail++;
  while (head < tail) {
    const a = qa[head], b = qb[head];
    head++;
    const d = dist[a * nB + b];
    const baseA = a * nMoves, baseB = b * nMoves;
    for (let m = 0; m < nMoves; m++) {
      const na = moveA[baseA + m], nb = moveB[baseB + m];
      const idx = na * nB + nb;
      if (dist[idx] === 255) { dist[idx] = d + 1; qa[tail] = na; qb[tail] = nb; tail++; }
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
// slicePos order, ranked by sliceVals). Computed by replayPhase2 below
// directly from the flat replay buffers (no per-call Map allocation).
const _p2v = new Int8Array(8), _p2w = new Int8Array(4);
// Flat cubie state buffers for replay: layout [cp(8) co(8) ep(12) eo(12)].
// Two buffers ping-pong so replay allocates nothing.
const _fb0 = new Int8Array(32), _fb1 = new Int8Array(32);
function flatApply(dst, src, m) {
  const b8 = m * 8, e12 = m * 12;
  for (let i = 0; i < 8; i++) { dst[i] = src[MCP[b8 + i]]; dst[8 + i] = (src[8 + MCP[b8 + i]] + MCO[b8 + i]) % 3; }
  for (let i = 0; i < 12; i++) { dst[16 + i] = src[16 + MEP[e12 + i]]; dst[28 + i] = (src[28 + MEP[e12 + i]] + MEO[e12 + i]) % 2; }
}
// Replay the first `depth` moves of path on the initial cubie state and
// return its phase-2 coordinates directly (no intermediate state objects).
function replayPhase2(init, path, depth) {
  let cur = _fb0, nxt = _fb1;
  for (let i = 0; i < 8; i++) { cur[i] = init[0][i]; cur[8 + i] = init[1][i]; }
  for (let i = 0; i < 12; i++) { cur[16 + i] = init[2][i]; cur[28 + i] = init[3][i]; }
  for (let i = 0; i < depth; i++) {
    flatApply(nxt, cur, path[i]);
    const t = cur; cur = nxt; nxt = t;
  }
  const rAv = TA.rankAv, rSv = TA.rankSv, ap = TA.axis.axisPos, sp = TA.axis.slicePos;
  for (let j = 0; j < 8; j++) _p2v[j] = rAv[cur[16 + ap[j]]];
  for (let j = 0; j < 4; j++) _p2w[j] = rSv[cur[16 + sp[j]]];
  let c = 0;
  for (let i = 0; i < 8; i++) {
    let cc = 0;
    for (let j = i + 1; j < 8; j++) if (cur[j] < cur[i]) cc++;
    c += cc * FACT[7 - i];
  }
  return [c, permIdxFlat(_p2v, 8), permIdxFlat(_p2w, 4)];
}
let foundMoves = null; // best solution found by the current solveAxis call (array of moves)
let BESTLEN = 0; // length of foundMoves, 0 when none
const _p2path = new Array(12); // scratch phase-2 path (reused; maxD2 <= 12)
// Per-depth scratch for child ordering in search1 (depth <= 12): avoids
// allocation inside the hot DFS. _ordH/_ordM hold (child heuristic, move)
// pairs for the current node's children, insertion-sorted ascending by
// heuristic with ties broken by move index.
const _ordH = new Int32Array(13 * 18);
const _ordM = new Int32Array(13 * 18);
const _ordTw = new Int32Array(13 * 18);
const _ordFl = new Int32Array(13 * 18);
const _ordSl = new Int32Array(13 * 18);
// twFl (twist+flip pair table) is built for UD and FB only: it is worth
// ~0.3 moves on those axes, but costs ~2.5s CPU per axis to build; RL
// (which never improved a cube in 30 trials) uses the weaker
// max(twSl, flSl) heuristic.
// Phase-1 DFS (single pass, no re-exploration): at every G1 node it tries
// phase 2 for a total strictly better than the best found so far, and keeps
// searching deeper (sandwich) for still better totals. Prunes a branch when
// even the optimistic total (depth + phase-1 heuristic) cannot beat the best.
function search1(tw, fl, sl, depth, maxD1, maxLen, lastFace, path, init) {
  tick();
  if (tw === 0 && fl === 0 && sl === TA.axis.sl0) {
    const maxD2 = (foundMoves === null ? Math.min(maxLen - depth, 12) : BESTLEN - 1 - depth);
    if (maxD2 >= 0) {
      const [c2, e2, s2] = replayPhase2(init, path, depth);
      found2 = null;
      if (search2(c2, e2, s2, 0, maxD2, -1, _p2path)) {
        const total = path.slice(0, depth).concat(found2);
        if (foundMoves === null || total.length < BESTLEN) { foundMoves = total; BESTLEN = total.length; }
      }
    }
  }
  if (depth === maxD1) return;
  const h = TA.twFl
    ? Math.max(TA.twSl[tw * 495 + sl], TA.flSl[fl * 495 + sl], TA.twFl[tw * 2048 + fl])
    : Math.max(TA.twSl[tw * 495 + sl], TA.flSl[fl * 495 + sl]);
  if (depth + h > maxD1) return;
  if (foundMoves !== null && depth + h >= BESTLEN) return;
  // Try children in ascending child-heuristic order, but only near the top
  // of the tree (depth < ORDER_DEPTH): the early BESTLEN tightening comes
  // from the first descent, while deep nodes dominate the node count and
  // the per-node ordering overhead. Deeper levels keep the fixed order.
  const ORDER_DEPTH = 4;
  if (depth < ORDER_DEPTH) {
  const base = depth * 18;
  let n = 0;
  for (let m = 0; m < 18; m++) {
    const f = moveFace(m);
    if (f === lastFace) continue;
    if (lastFace >= 0 && isOpp(f, lastFace) && f < lastFace) continue;
    const ctw = TA.twM[tw * 18 + m], cfl = TA.flM[fl * 18 + m], csl = TA.slM[sl * 18 + m];
    const ch = TA.twFl
      ? Math.max(TA.twSl[ctw * 495 + csl], TA.flSl[cfl * 495 + csl], TA.twFl[ctw * 2048 + cfl])
      : Math.max(TA.twSl[ctw * 495 + csl], TA.flSl[cfl * 495 + csl]);
    let j = n;
    while (j > 0 && (ch < _ordH[base + j - 1] || (ch === _ordH[base + j - 1] && m < _ordM[base + j - 1]))) {
      _ordH[base + j] = _ordH[base + j - 1];
      _ordM[base + j] = _ordM[base + j - 1];
      _ordTw[base + j] = _ordTw[base + j - 1];
      _ordFl[base + j] = _ordFl[base + j - 1];
      _ordSl[base + j] = _ordSl[base + j - 1];
      j--;
    }
    _ordH[base + j] = ch;
    _ordM[base + j] = m;
    _ordTw[base + j] = ctw;
    _ordFl[base + j] = cfl;
    _ordSl[base + j] = csl;
    n++;
  }
  for (let i = 0; i < n; i++) {
    const m = _ordM[base + i];
    path[depth] = m;
    search1(_ordTw[base + i], _ordFl[base + i], _ordSl[base + i], depth + 1, maxD1, maxLen, moveFace(m), path, init);
    if (foundMoves !== null && BESTLEN <= 0) return;
  }
  } else {
  for (let m = 0; m < 18; m++) {
    const f = moveFace(m);
    if (f === lastFace) continue;
    if (lastFace >= 0 && isOpp(f, lastFace) && f < lastFace) continue;
    path[depth] = m;
    search1(TA.twM[tw * 18 + m], TA.flM[fl * 18 + m], TA.slM[sl * 18 + m], depth + 1, maxD1, maxLen, f, path, init);
    if (foundMoves !== null && BESTLEN <= 0) return;
  }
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
  // flip via the axis-relative flip (per-axis table, NOT the UD flip),
  // slice via the axis slice values.
  const tw0 = twistIdx(axisCo(cp, co, axis)), fl0 = axisFlipIdx(ep, eo, T[axisIdx].flipD), sl0 = sliceIdx(slicePosOf(ep, axis.sliceVals));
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
// Solver driver: 6 views (3 axes x normal/inverse). No premove pass (it
// never improved a cube in 30 trials at 250k nodes/premove).
// All budgets are fixed node counts; early exits depend only on found lengths.
// ---------------------------------------------------------------------------

// Per-cube total node budget. Calibrated from CPU time: at 25M nodes the
// practice set costs ~35s CPU total (build ~8s + search ~27s), leaving
// margin under the 60s wall budget on a 1-CPU grader; the node cap bounds
// the worst case regardless of final-set difficulty.
const CUBE_NODES = 25000000;
// Shares of CUBE_NODES per view (6 views = 3 axes x normal/inverse);
// sums 0.97; no premove pass.
const VIEW_SHARES = [0.45, 0.17, 0.12, 0.10, 0.07, 0.06];

function solveCube(cube, target) {
  const [cp, co, ep, eo] = cube;
  let best = null; // array of move numbers in the ORIGINAL frame
  // Views: all 3 axes x normal/inverse (6 views). The FB axis used to return
  // invalid solutions because it shared the UD flip table; it now has its
  // own per-axis flip table (see buildFlipD/buildFlipTable) and verifies on
  // every trial. Multi-axis is sound here because the solver's coordinates
  // are re-expressed per axis (twist via the axis offset, flip via the axis
  // flip table, slice via the axis slice edges, phase-2 via the axis G1
  // set) — the cube state itself is never rotated or relabeled, so the
  // parity problem of rotating the state does not arise. The moves found
  // are in the original frame for every axis, so no mapping back is needed;
  // only the inverse view needs its solution reversed/inverted. The inverse
  // view is sound (the inverse of a reachable state is reachable).
  const ENABLED_AXES = [0, 1, 2]; // UD, FB, RL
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
    const [sol] = solveAxis(views[v].init, maxLen, cap, views[v].axisIdx);
    if (sol === null) continue;
    // Map the solution back to the original frame: for the inverse view,
    // reverse the move order and invert each move.
    let mapped = sol;
    if (views[v].inv) mapped = mapped.map(moveInv).reverse();
    if (best === null || mapped.length < best.length) best = mapped;
  }
  // Premove pass REMOVED (experiment): 18 x 250k-node premoves never
  // improved any practice cube; the nodes go to the views instead.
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
    t.twFl = (axis.name === 'UD' || axis.name === 'FB') ? bfsPair(2187, 2048, ct.twM, ct.flM, 18, 0, 0) : null;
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
