// Rubik's Cube solver — Herbert Kociemba's two-phase algorithm, written from
// scratch for the make.fun bounty "Build the best Rubik's Cube solver, 6
// December 2026" (rubiks-cube-solver-01-run-20261206). Pure JavaScript, no
// dependencies, Node 22. Deterministic: the search is budgeted by node count,
// never by the wall clock.
//
// Design (Kociemba, two-phase):
//   Phase 1: IDA* to the subgroup G1 = <U, D, R2, F2, L2, B2> (all edges
//   oriented, all corners oriented, the four middle-slice edges in the slice).
//   Phase 2: IDA* inside G1 to the solved cube.
//   Coordinates: corner twist (3^7), edge flip (2^11), slice permutation
//   (495 x 24), corner permutation URF..DLF (20160), edge permutation
//   UR..DF (20160, via the URtoUL/UBtoDF merge), corner parity.
//   Pruning tables are built at runtime by BFS from the solved state.
//   The search keeps improving the best solution until a fixed node budget
//   is spent, and each single phase-2 attempt is capped so one bad
//   phase-1 candidate cannot eat the whole budget.
//
// Multi-orientation: the same cube is solved with three different faces as
// the phase-1 "up" axis (U/D, B/F, R/L), by renaming the faces, and the
// shortest of the three solutions wins. Different axes reach G1 at
// different depths, so the best of three is usually 1-2 moves shorter
// than any single axis. Each orientation's moves are mapped back to the
// original face labels before the result is used.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// ---------------------------------------------------------------- cube model
// Faces in Kociemba order. Corner positions 0..7: URF UFL ULB UBR DFR DLF DBL DRB.
// Edge positions 0..11: UR UF UL UB DR DF DL DB FR FL BL BR.
// A cube is (cp, co, ep, eo): which cubie sits at each position and its twist.
// Facelet indices: face f occupies 9*f..9*f+8, read row by row from outside.

const FACES = 'URFDLB';
const MOVE_NAMES = ['U', "U2", "U'", 'R', 'R2', "R'", 'F', 'F2', "F'", 'D', 'D2', "D'", 'L', 'L2', "L'", 'B', 'B2', "B'"];

// The six face turns, as cubie permutations (new[to] = old[from]) and the
// orientation change each turn adds. Derived from the cube geometry: a U turn
// cycles the four U corners/edges, an R turn cycles URF->UBR->DRB->DFR, etc.
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // U
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // R
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] }, // F
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // D
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, // L
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] }, // B
];

// Facelets of each corner position, [primary (U/D), then the other two in
// clockwise order around the corner]; and of each edge position, [first,
// second] facelet. From the standard Kociemba net.
const CORNER_FACELET = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELET = [
  [5, 10], [7, 19], [3, 37], [1, 46],
  [32, 16], [28, 25], [30, 43], [34, 52],
  [23, 12], [21, 41], [50, 39], [48, 14],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

// A cube state as four flat arrays. Kept as plain arrays of small ints;
// the hot search path works on coordinates, not on this.
function newCube() {
  return { cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] };
}

function applyBasic(c, b) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) { cp[i] = c.cp[b.cp[i]]; co[i] = (c.co[b.cp[i]] + b.co[i]) % 3; }
  for (let i = 0; i < 12; i++) { ep[i] = c.ep[b.ep[i]]; eo[i] = (c.eo[b.ep[i]] + b.eo[i]) % 2; }
  c.cp = cp; c.co = co; c.ep = ep; c.eo = eo;
  return c;
}

// Apply move number m (face*3 + power: 0 quarter, 1 half, 2 counter-quarter).
function applyMove(c, m) {
  const b = BASIC[(m / 3) | 0];
  const times = (m % 3) + 1;
  for (let k = 0; k < times; k++) applyBasic(c, b);
  return c;
}

function cubeToFacelets(c) {
  const out = new Array(54);
  for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
  for (let i = 0; i < 8; i++) for (let n = 0; n < 3; n++) out[CORNER_FACELET[i][(n + c.co[i]) % 3]] = CORNER_COLOR[c.cp[i]][n];
  for (let i = 0; i < 12; i++) for (let n = 0; n < 2; n++) out[EDGE_FACELET[i][(n + c.eo[i]) % 2]] = EDGE_COLOR[c.ep[i]][n];
  return out.join('');
}

function cubeFromFacelets(s) {
  if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const c = newCube();
  const seenC = new Set();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
    const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
    const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    c.cp[i] = j;
    c.co[i] = ori;
  }
  const seenE = new Set();
  for (let i = 0; i < 12; i++) {
    const a = s[EDGE_FACELET[i][0]];
    const b = s[EDGE_FACELET[i][1]];
    let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) { j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a); o = 1; }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    c.ep[i] = j;
    c.eo[i] = o;
  }
  if (cubeToFacelets(c) !== s) return null;
  return c;
}

function isSolved(c) {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

// ---------------------------------------------------------------- combinatorics
// Small helpers for the coordinate indices. A coordinate that tracks a subset
// of cubies is (combination of the positions they occupy) x (their permutation
// among those positions), both in the standard combinatorial number system.

function cnk(n, k) {
  if (k < 0 || k > n) return 0;
  if (k > n - k) k = n - k;
  let s = 1;
  for (let i = 0; i < k; i++) { s = (s * (n - i)) / (i + 1); }
  return s;
}
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040];

// Rank of a sorted position list: sum C(p[i], i+1).
function combRank(pos) {
  let r = 0;
  for (let i = 0; i < pos.length; i++) r += cnk(pos[i], i + 1);
  return r;
}
// Inverse: the k-subset of [0,n) at rank r, ascending.
function combUnrank(r, k, n) {
  const out = new Array(k);
  let x = k - 1;
  for (let p = n - 1; p >= 0 && x >= 0; p--) {
    const c = cnk(p, x + 1);
    if (r >= c) { r -= c; out[x] = p; x--; }
  }
  return out;
}
// Lehmer rank of seq (a permutation of base, both ascending-sorted base).
function permRank(seq, base) {
  const rest = base.slice();
  let r = 0;
  for (let i = 0; i < seq.length; i++) {
    const j = rest.indexOf(seq[i]);
    r = r * (seq.length - i) + j;
    rest.splice(j, 1);
  }
  return r;
}
// Inverse Lehmer code.
function permUnrank(r, base) {
  const rest = base.slice();
  const out = new Array(base.length);
  for (let i = 0; i < base.length; i++) {
    const f = FACT[base.length - 1 - i];
    const j = (r / f) | 0;
    r -= j * f;
    out[i] = rest[j];
    rest.splice(j, 1);
  }
  return out;
}

// ---------------------------------------------------------------- coordinates
// All get/set pairs are bijections on their range; move tables are built by
// set -> apply move -> get, so the exact conventions only need to be
// self-consistent. Ranges: twist 2187, flip 2048, FRtoBR 11880,
// URFtoDLF 20160, URtoUL 1320, UBtoDF 1320, URtoDF 20160.

function twistGet(c) {
  let v = 0;
  for (let i = 0; i < 7; i++) v = v * 3 + c.co[i];
  return v;
}
function twistSet(c, v) {
  let sum = 0;
  for (let i = 6; i >= 0; i--) { c.co[i] = v % 3; sum += c.co[i]; v = (v / 3) | 0; }
  c.co[7] = (3 - (sum % 3)) % 3;
  for (let i = 0; i < 8; i++) c.cp[i] = i;
}
function flipGet(c) {
  let v = 0;
  for (let i = 0; i < 11; i++) v = v * 2 + c.eo[i];
  return v;
}
function flipSet(c, v) {
  let sum = 0;
  for (let i = 10; i >= 0; i--) { c.eo[i] = v % 2; sum += c.eo[i]; v = (v / 2) | 0; }
  c.eo[11] = (2 - (sum % 2)) % 2;
  for (let i = 0; i < 12; i++) c.ep[i] = i;
}
const SLICE_EDGES = [8, 9, 10, 11];
// FRtoBR (slice) uses the "from the end" combination ranking: the solved
// cube has slice 0, so the pruning BFS can start at index 0. The rank of
// positions [p0<p1<p2<p3] is the plain combRank of the reversed positions
// [11-p3, 11-p2, 11-p1, 11-p0].
function frtoBRGet(c) {
  const pos = [], seq = [];
  for (let p = 0; p < 12; p++) if (c.ep[p] >= 8) { pos.push(p); seq.push(c.ep[p]); }
  const rev = [11 - pos[3], 11 - pos[2], 11 - pos[1], 11 - pos[0]];
  return combRank(rev) * 24 + permRank(seq, SLICE_EDGES);
}
function frtoBRSet(c, v) {
  const perm = v % 24, comb = (v / 24) | 0;
  const rev = combUnrank(comb, 4, 12);
  const pos = [11 - rev[3], 11 - rev[2], 11 - rev[1], 11 - rev[0]];
  const seq = permUnrank(perm, SLICE_EDGES);
  for (let i = 0; i < 12; i++) { c.ep[i] = -1; c.eo[i] = 0; }
  for (let k = 0; k < 4; k++) c.ep[pos[k]] = seq[k];
}
const CORNERS_6 = [0, 1, 2, 3, 4, 5];
function urftodlfGet(c) {
  const pos = [], seq = [];
  for (let p = 0; p < 8; p++) if (c.cp[p] >= 0 && c.cp[p] <= 5) { pos.push(p); seq.push(c.cp[p]); }
  return combRank(pos) * 720 + permRank(seq, CORNERS_6);
}
function urftodlfSet(c, v) {
  const perm = v % 720, comb = (v / 720) | 0;
  const pos = combUnrank(comb, 6, 8);
  const seq = permUnrank(perm, CORNERS_6);
  for (let i = 0; i < 8; i++) { c.cp[i] = -1; c.co[i] = 0; }
  for (let k = 0; k < 6; k++) c.cp[pos[k]] = seq[k];
}
function urtoulGet(c) {
  const pos = [], seq = [];
  for (let p = 0; p < 12; p++) if (c.ep[p] >= 0 && c.ep[p] <= 2) { pos.push(p); seq.push(c.ep[p]); }
  return combRank(pos) * 6 + permRank(seq, [0, 1, 2]);
}
function urtoulSet(c, v) {
  const perm = v % 6, comb = (v / 6) | 0;
  const pos = combUnrank(comb, 3, 12);
  const seq = permUnrank(perm, [0, 1, 2]);
  for (let i = 0; i < 12; i++) { c.ep[i] = -1; c.eo[i] = 0; }
  for (let k = 0; k < 3; k++) c.ep[pos[k]] = seq[k];
}
function ubtodfGet(c) {
  const pos = [], seq = [];
  for (let p = 0; p < 12; p++) if (c.ep[p] >= 3 && c.ep[p] <= 5) { pos.push(p); seq.push(c.ep[p]); }
  return combRank(pos) * 6 + permRank(seq, [3, 4, 5]);
}
function ubtodfSet(c, v) {
  const perm = v % 6, comb = (v / 6) | 0;
  const pos = combUnrank(comb, 3, 12);
  const seq = permUnrank(perm, [3, 4, 5]);
  for (let i = 0; i < 12; i++) { c.ep[i] = -1; c.eo[i] = 0; }
  for (let k = 0; k < 3; k++) c.ep[pos[k]] = seq[k];
}
// Edges UR..DF among the eight non-slice positions (0..7). -1 when one of
// them sits in the slice (only possible outside phase 2).
function urtodfGet(c) {
  const pos = [], seq = [];
  for (let p = 0; p < 8; p++) if (c.ep[p] >= 0 && c.ep[p] <= 5) { pos.push(p); seq.push(c.ep[p]); }
  if (pos.length !== 6) return -1;
  return combRank(pos) * 720 + permRank(seq, CORNERS_6);
}
function urtodfSet(c, v) {
  const perm = v % 720, comb = (v / 720) | 0;
  const pos = combUnrank(comb, 6, 8);
  const seq = permUnrank(perm, CORNERS_6);
  for (let i = 0; i < 12; i++) { c.ep[i] = -1; c.eo[i] = 0; }
  for (let k = 0; k < 6; k++) c.ep[pos[k]] = seq[k];
}
function parityGet(c) {
  let s = 0;
  for (let i = 7; i >= 1; i--) for (let j = i - 1; j >= 0; j--) if (c.cp[j] > c.cp[i]) s++;
  return s % 2;
}

// ---------------------------------------------------------------- tables
const N_TWIST = 2187, N_FLIP = 2048, N_FRTOBR = 11880, N_SLICE = 495;
const N_URFTODLF = 20160, N_URTODF = 20160, N_URTOUL = 1320, N_UBTODF = 1320;
// Phase-2 moves: U U2 U' R2 F2 D D2 D' L2 B2.
const MOVES2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];
const IN_MOVES2 = new Uint8Array(18);
for (const m of MOVES2) IN_MOVES2[m] = 1;
// Moves allowed after a move of face f (no face twice running, opposite
// faces only in the order U D, R L, F B). last=6 means "no previous move".
function nextMoves(last, moves2) {
  const out = [];
  for (let f = 0; f < 6; f++) {
    if (last !== 6 && (f === last || f === last - 3)) continue;
    if (moves2) { if (f === 0 || f === 3) { out.push(f * 3, f * 3 + 1, f * 3 + 2); } else { out.push(f * 3 + 1); } }
    else { out.push(f * 3, f * 3 + 1, f * 3 + 2); }
  }
  return out;
}
const NEXT1 = [];
const NEXT2 = [];
for (let last = 0; last < 7; last++) {
  NEXT1.push(Int8Array.from(nextMoves(last, false)));
  NEXT2.push(Int8Array.from(nextMoves(last, true)));
}

// Build a move table by set -> apply -> get, reusing one work cube.
function buildMoveTable(size, setFn, getFn) {
  const table = new Int32Array(size * 18);
  const c = newCube();
  for (let i = 0; i < size; i++) {
    setFn(c, i);
    for (let f = 0; f < 6; f++) {
      for (let p = 0; p < 3; p++) {
        applyBasic(c, BASIC[f]);
        table[i * 18 + f * 3 + p] = getFn(c);
      }
      applyBasic(c, BASIC[f]);
    }
  }
  return table;
}

// BFS pruning table with a queue (frontier only).
function buildPruning(size, moves, nextFn) {
  const table = new Int8Array(size).fill(-1);
  table[0] = 0;
  const queue = new Int32Array(size);
  let qh = 0, qt = 0, done = 1;
  queue[qt++] = 0;
  let depth = 0;
  while (done < size) {
    depth++;
    if (depth > 40) throw new Error('pruning BFS: unreachable states, done=' + done + '/' + size);
    const levelEnd = qt;
    if (qh === levelEnd) throw new Error('pruning BFS: frontier empty, done=' + done + '/' + size);
    while (qh < levelEnd) {
      const i = queue[qh++];
      for (let k = 0; k < moves.length; k++) {
        const j = nextFn(i, moves[k]);
        if (j >= 0 && j < size && table[j] === -1) {
          table[j] = depth;
          queue[qt++] = j;
          done++;
        }
      }
    }
  }
  return table;
}

const T = {};
function initTables() {
  if (T.ready) return;
  T.twist = buildMoveTable(N_TWIST, twistSet, twistGet);
  T.flip = buildMoveTable(N_FLIP, flipSet, flipGet);
  T.frtoBR = buildMoveTable(N_FRTOBR, frtoBRSet, frtoBRGet);
  T.urftodlf = buildMoveTable(N_URFTODLF, urftodlfSet, urftodlfGet);
  T.urtodf = buildMoveTable(N_URTODF, urtodfSet, urtodfGet);
  T.urtoul = buildMoveTable(N_URTOUL, urtoulSet, urtoulGet);
  T.ubtodf = buildMoveTable(N_UBTODF, ubtodfSet, ubtodfGet);
  // Slice (which positions the slice edges occupy) after a move: the new
  // slice depends only on the old slice, so read it off the FRtoBR table
  // with the permutation part set to 0.
  T.slice = new Int32Array(N_SLICE * 18);
  for (let s = 0; s < N_SLICE; s++) for (let m = 0; m < 18; m++) T.slice[s * 18 + m] = (T.frtoBR[(s * 24) * 18 + m] / 24) | 0;
  // Slice-permutation (FRtoBR mod 24) after a phase-2 move. In G1 the
  // slice combination is fixed at 0 (edges at positions 8,9,10,11).
  T.slicePerm = new Int32Array(24 * 18);
  for (let p = 0; p < 24; p++) for (const m of MOVES2) T.slicePerm[p * 18 + m] = T.frtoBR[p * 18 + m] % 24;
  // Merge (URtoUL, UBtoDF) -> URtoDF, each side restricted to the 336
  // values whose edges sit in the eight non-slice positions.
  T.merge = new Int32Array(336 * 336).fill(-1);
  const a = newCube(), b = newCube(), c2 = newCube();
  for (let x = 0; x < 336; x++) {
    urtoulSet(a, x);
    for (let y = 0; y < 336; y++) {
      ubtodfSet(b, y);
      for (let i = 0; i < 12; i++) c2.ep[i] = -1;
      let ok = true;
      for (let i = 0; i < 12; i++) if (a.ep[i] !== -1) c2.ep[i] = a.ep[i];
      for (let i = 0; i < 12; i++) {
        if (b.ep[i] !== -1) {
          if (c2.ep[i] !== -1) { ok = false; break; }
          c2.ep[i] = b.ep[i];
        }
      }
      T.merge[x * 336 + y] = ok ? urtodfGet(c2) : -1;
    }
  }
  const ALL = Array.from({ length: 18 }, (_, m) => m);
  T.sliceFlip = buildPruning(N_SLICE * N_FLIP, ALL, (i, m) => {
    const slice = i % N_SLICE, flip = (i / N_SLICE) | 0;
    return T.flip[flip * 18 + m] * N_SLICE + T.slice[slice * 18 + m];
  });
  T.sliceTwist = buildPruning(N_SLICE * N_TWIST, ALL, (i, m) => {
    const slice = i % N_SLICE, twist = (i / N_SLICE) | 0;
    return T.twist[twist * 18 + m] * N_SLICE + T.slice[slice * 18 + m];
  });
  T.sliceURtoDFParity = buildPruning(24 * N_URTODF * 2, MOVES2, (i, m) => {
    const parity = i % 2, p = ((i / 2) | 0) % 24, c = ((i / 48) | 0);
    const nc = T.urtodf[c * 18 + m];
    if (nc < 0) return -1;
    return (nc * 24 + T.slicePerm[p * 18 + m]) * 2 + (parity ^ (m % 3 === 1 ? 0 : 1));
  });
  T.sliceURFtoDLFParity = buildPruning(24 * N_URFTODLF * 2, MOVES2, (i, m) => {
    const parity = i % 2, p = ((i / 2) | 0) % 24, c = ((i / 48) | 0);
    return (T.urftodlf[c * 18 + m] * 24 + T.slicePerm[p * 18 + m]) * 2 + (parity ^ (m % 3 === 1 ? 0 : 1));
  });
  T.ready = true;
}

// ---------------------------------------------------------------- rotations
// Multi-orientation: the cube is solved with three different faces as the
// phase-1 "up" axis. A rotation renames the faces: stickers move by the
// rotation and their colours are renamed by the face permutation it induces,
// so the relabelled facelet string parses as a valid cube whose "up" axis
// is a different one. Solving the relabelled cube and mapping each move's
// face back through the inverse face permutation gives a solution of the
// original cube (relabelling is a symmetry of the cube group).
//
// Each facelet gets a 3D position and outward normal. Face f, row r, col c:
//   U: (c-1, +1, r-1)  R: (+1, 1-r, 1-c)  F: (c-1, 1-r, +1)
//   D: (c-1, -1, 1-r)  L: (-1, 1-r, c-1)  B: (1-c, 1-r, -1)
// This assignment matches the Kociemba net (checked: every corner/edge
// facelet triple shares one 3D position). Rotations:
//   Rx: (x,y,z) -> (x,-z,y)  (U->F, B->U; the B/F axis becomes "up")
//   Rz: (x,y,z) -> (-y,x,z) (R->U; the R/L axis becomes "up")
// Together with the identity (U/D axis) these are the three axes.

const FACE_POS = new Array(54), FACE_NOR = new Array(54);
for (let f = 0; f < 6; f++) for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
  const i = 9 * f + 3 * r + c;
  if (f === 0) { FACE_POS[i] = [c - 1, 1, r - 1]; FACE_NOR[i] = [0, 1, 0]; }
  if (f === 1) { FACE_POS[i] = [1, 1 - r, 1 - c]; FACE_NOR[i] = [1, 0, 0]; }
  if (f === 2) { FACE_POS[i] = [c - 1, 1 - r, 1]; FACE_NOR[i] = [0, 0, 1]; }
  if (f === 3) { FACE_POS[i] = [c - 1, -1, 1 - r]; FACE_NOR[i] = [0, -1, 0]; }
  if (f === 4) { FACE_POS[i] = [-1, 1 - r, c - 1]; FACE_NOR[i] = [-1, 0, 0]; }
  if (f === 5) { FACE_POS[i] = [1 - c, 1 - r, -1]; FACE_NOR[i] = [0, 0, -1]; }
}
const _key3 = (v) => v.join(',');
const _byPosNor = new Map();
for (let i = 0; i < 54; i++) _byPosNor.set(_key3(FACE_POS[i]) + '|' + _key3(FACE_NOR[i]), i);

// Rotation matrix -> facelet permutation P (the sticker at i moves to P[i]).
function rotPerm(M) {
  const P = new Array(54);
  for (let i = 0; i < 54; i++) {
    const p = M(FACE_POS[i]), n = M(FACE_NOR[i]);
    const j = _byPosNor.get(_key3(p) + '|' + _key3(n));
    if (j === undefined) throw new Error('rotation lookup failed for facelet ' + i);
    P[i] = j;
  }
  return P;
}
// Which face the rotation sends old face f to (via the centre facelet).
function faceMap(P) {
  const fm = new Array(6);
  for (let f = 0; f < 6; f++) fm[f] = (P[9 * f + 4] / 9) | 0;
  return fm;
}
function invFaceMap(P) {
  const fm = faceMap(P), inv = new Array(6);
  for (let f = 0; f < 6; f++) inv[fm[f]] = f;
  return inv;
}
// Relabel a facelet string by a rotation: stickers move by P, colours are
// renamed by sigma = faceMap(P) so the centres match again.
function rotateFacelets(s, P) {
  const sigma = faceMap(P);
  const out = new Array(54);
  for (let i = 0; i < 54; i++) {
    const oldFace = FACES.indexOf(s[i]);
    out[P[i]] = FACES[sigma[oldFace]];
  }
  return out.join('');
}
// A move in the relabelled frame (face g, same power) is a move of face
// invFm[g] in the original frame. A rotation preserves the sense of a turn.
function mapMoveBack(m, invFm) {
  return invFm[(m / 3) | 0] * 3 + (m % 3);
}

const ROTS = (() => {
  const id = Array.from({ length: 54 }, (_, i) => i);
  const rx = rotPerm(([x, y, z]) => [x, -z, y]);
  const rz = rotPerm(([x, y, z]) => [-y, x, z]);
  return [
    { name: 'id', P: id, invFm: invFaceMap(id) },
    { name: 'Rx', P: rx, invFm: invFaceMap(rx) },
    { name: 'Rz', P: rz, invFm: invFaceMap(rz) },
  ];
})();

// ---------------------------------------------------------------- the search
// Two-phase search (Kociemba's algorithm), interleaved: phase 1 walks to
// the subgroup <U, D, R2, F2, L2, B2> by iterative deepening, and every
// phase-1 solution is immediately tried in phase 2; whenever a shorter
// solution turns up the bound tightens and the search goes on for an even
// shorter one until the node budget is spent. One phase-2 attempt is
// capped, so a dead-end G1 state cannot eat the whole budget proving that
// no short completion exists. maxLen caps the accepted length: a later
// orientation only searches for solutions strictly shorter than the best
// one found so far, which prunes its search hard.
// All budgets are node counts, never wall time, so two runs agree byte for
// byte.

const MAXLEN = 22;

function solveCube(cube, budget, maxLen) {
  initTables();
  const limit = maxLen === undefined ? MAXLEN + 1 : maxLen;
  const flip0 = flipGet(cube), twist0 = twistGet(cube);
  const frtobr0 = frtoBRGet(cube), slice0 = (frtobr0 / 24) | 0;
  const urftodlf0 = urftodlfGet(cube), urtoul0 = urtoulGet(cube), ubtodf0 = ubtodfGet(cube);
  const parity0 = parityGet(cube);

  let best = null;
  let bestLen = limit;
  let spent = 0;
  let stop = false;

  const dist1 = (flip, twist, slice) => Math.max(T.sliceFlip[flip * N_SLICE + slice], T.sliceTwist[twist * N_SLICE + slice]);
  const dist2 = (urtodf, urftodlf, sp, parity) =>
    Math.max(T.sliceURtoDFParity[(urtodf * 24 + sp) * 2 + parity], T.sliceURFtoDLFParity[(urftodlf * 24 + sp) * 2 + parity]);

  const path = new Int8Array(64);
  // Nodes one phase-2 attempt (one G1 state, all d2 values) may spend.
  // A dead-end G1 state can otherwise eat the whole budget proving that
  // no short completion exists; capping it lets the search move on to
  // the next phase-1 solution.
  const ATTEMPT_CAP = 50000;

  function phase2(depth, togo, urtodf, urftodlf, sp, parity, last, att) {
    if (++spent > budget || ++att.n > ATTEMPT_CAP) { if (att.n > ATTEMPT_CAP) att.capped = true; if (spent > budget) stop = true; return false; }
    if (togo === 0) return dist2(urtodf, urftodlf, sp, parity) === 0;
    if (dist2(urtodf, urftodlf, sp, parity) > togo) return false;
    const next = NEXT2[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      if (phase2(depth + 1, togo - 1, T.urtodf[urtodf * 18 + m], T.urftodlf[urftodlf * 18 + m], T.slicePerm[sp * 18 + m], parity ^ (m % 3 === 1 ? 0 : 1), (m / 3) | 0, att)) return true;
      if (stop || att.capped) return false;
    }
    return false;
  }

  function startPhase2(d1) {
    let urftodlf = urftodlf0, frtobr = frtobr0, parity = parity0, urtoul = urtoul0, ubtodf = ubtodf0;
    for (let i = 0; i < d1; i++) {
      const m = path[i];
      urftodlf = T.urftodlf[urftodlf * 18 + m];
      frtobr = T.frtoBR[frtobr * 18 + m];
      parity = parity ^ (m % 3 === 1 ? 0 : 1);
      urtoul = T.urtoul[urtoul * 18 + m];
      ubtodf = T.ubtodf[ubtodf * 18 + m];
    }
    const urtodf = T.merge[urtoul * 336 + ubtodf];
    if (urtodf < 0) return;
    const last = d1 === 0 ? 6 : (path[d1 - 1] / 3) | 0;
    const d2min = dist2(urtodf, urftodlf, frtobr % 24, parity);
    const att = { n: 0, capped: false };
    for (let d2 = d2min; d1 + d2 < bestLen; d2++) {
      if (phase2(d1, d2, urtodf, urftodlf, frtobr % 24, parity, last, att)) {
        best = Array.from(path.subarray(0, d1 + d2));
        bestLen = d1 + d2;
        return;
      }
      if (stop || att.capped) return;
    }
  }

  function phase1(depth, togo, flip, twist, slice, last) {
    if (++spent > budget) { stop = true; return; }
    if (togo === 0) {
      if (dist1(flip, twist, slice) === 0 && (depth === 0 || !IN_MOVES2[path[depth - 1]])) startPhase2(depth);
      return;
    }
    if (dist1(flip, twist, slice) > togo) return;
    const next = NEXT1[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      phase1(depth + 1, togo - 1, T.flip[flip * 18 + m], T.twist[twist * 18 + m], T.slice[slice * 18 + m], (m / 3) | 0);
      if (stop) return;
    }
  }

  for (let d1 = 0; d1 < bestLen && !stop; d1++) phase1(0, d1, flip0, twist0, slice0, 6);

  // Fallback: if nothing solved yet, take the first solution the plain
  // interleaved search finds (as the house baseline does).
  if (best === null) {
    const fb = firstSolution(cube, Math.max(200000, budget - spent));
    spent += fb.nodes;
    if (fb.moves) { best = fb.moves; bestLen = fb.moves.length; }
  }
  return { moves: best, nodes: spent };
}

function firstSolution(cube, nodeCap) {
  initTables();
  const flip0 = flipGet(cube), twist0 = twistGet(cube);
  const frtobr0 = frtoBRGet(cube), slice0 = (frtobr0 / 24) | 0;
  const urftodlf0 = urftodlfGet(cube), urtoul0 = urtoulGet(cube), ubtodf0 = ubtodfGet(cube);
  const parity0 = parityGet(cube);
  const dist1 = (flip, twist, slice) => Math.max(T.sliceFlip[flip * N_SLICE + slice], T.sliceTwist[twist * N_SLICE + slice]);
  const dist2 = (urtodf, urftodlf, sp, parity) =>
    Math.max(T.sliceURtoDFParity[(urtodf * 24 + sp) * 2 + parity], T.sliceURFtoDLFParity[(urftodlf * 24 + sp) * 2 + parity]);
  const path = new Int8Array(64);
  let spent = 0, stop = false, best = null;
  function phase2(depth, togo, urtodf, urftodlf, sp, parity, last) {
    if (++spent > nodeCap) { stop = true; return false; }
    if (togo === 0) return dist2(urtodf, urftodlf, sp, parity) === 0;
    if (dist2(urtodf, urftodlf, sp, parity) > togo) return false;
    const next = NEXT2[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      if (phase2(depth + 1, togo - 1, T.urtodf[urtodf * 18 + m], T.urftodlf[urftodlf * 18 + m], T.slicePerm[sp * 18 + m], parity ^ (m % 3 === 1 ? 0 : 1), (m / 3) | 0)) return true;
      if (stop) return false;
    }
    return false;
  }
  function startPhase2(d1) {
    let urftodlf = urftodlf0, frtobr = frtobr0, parity = parity0, urtoul = urtoul0, ubtodf = ubtodf0;
    for (let i = 0; i < d1; i++) {
      const m = path[i];
      urftodlf = T.urftodlf[urftodlf * 18 + m];
      frtobr = T.frtoBR[frtobr * 18 + m];
      parity = parity ^ (m % 3 === 1 ? 0 : 1);
      urtoul = T.urtoul[urtoul * 18 + m];
      ubtodf = T.ubtodf[ubtodf * 18 + m];
    }
    const urtodf = T.merge[urtoul * 336 + ubtodf];
    if (urtodf < 0) return;
    const last = d1 === 0 ? 6 : (path[d1 - 1] / 3) | 0;
    const d2min = dist2(urtodf, urftodlf, frtobr % 24, parity);
    for (let d2 = d2min; d1 + d2 <= MAXLEN; d2++) {
      if (phase2(d1, d2, urtodf, urftodlf, frtobr % 24, parity, last)) {
        best = Array.from(path.subarray(0, d1 + d2));
        stop = true;
        return;
      }
      if (stop) return;
    }
  }
  function phase1(depth, togo, flip, twist, slice, last) {
    if (++spent > nodeCap) { stop = true; return; }
    if (togo === 0) {
      if (dist1(flip, twist, slice) === 0 && (depth === 0 || !IN_MOVES2[path[depth - 1]])) startPhase2(depth);
      return;
    }
    if (dist1(flip, twist, slice) > togo) return;
    const next = NEXT1[last];
    for (let k = 0; k < next.length; k++) {
      const m = next[k];
      path[depth] = m;
      phase1(depth + 1, togo - 1, T.flip[flip * 18 + m], T.twist[twist * 18 + m], T.slice[slice * 18 + m], (m / 3) | 0);
      if (stop) return;
    }
  }
  for (let d1 = 0; d1 <= MAXLEN && !stop; d1++) phase1(0, d1, flip0, twist0, slice0, 6);
  return { moves: best, nodes: spent };
}

// Solve with all three orientations and keep the shortest solution.
// The identity orientation gets half the budget (it is the fallback and
// needs enough nodes to find a good solution on its own); the other two
// get a quarter each. A later orientation only looks for solutions
// strictly shorter than the best found so far (the maxLen bound), so it
// prunes hard and either improves the answer quickly or spends little
// proving it cannot.
const ORI_WEIGHTS = [1 / 2, 1 / 4, 1 / 4];
function solveCubeMulti(cube, budget) {
  initTables();
  const facelets = cubeToFacelets(cube);
  let best = null;
  let bestLen = MAXLEN + 1;
  let spent = 0;
  for (let r = 0; r < ROTS.length; r++) {
    if (spent >= budget) break;
    const planned = r < ROTS.length - 1 ? Math.floor(budget * ORI_WEIGHTS[r]) : (budget - spent);
    const share = Math.min(planned, budget - spent);
    const rot = ROTS[r];
    const rc = cubeFromFacelets(rotateFacelets(facelets, rot.P));
    if (!rc) continue;
    const res = solveCube(rc, share, bestLen);
    spent += res.nodes;
    if (res.moves && res.moves.length < bestLen) {
      best = res.moves.map((m) => mapMoveBack(m, rot.invFm));
      bestLen = res.moves.length;
    }
  }
  // Safety net: if no orientation produced a solution, fall back to the
  // plain first-solution search on the original orientation.
  if (best === null) {
    const fb = firstSolution(cube, Math.max(200000, budget - spent));
    spent += fb.nodes;
    if (fb.moves) { best = fb.moves; bestLen = fb.moves.length; }
  }
  return { moves: best, nodes: spent };
}

// ---------------------------------------------------------------- the driver
// Reads every /input/<id>/cube.txt, solves it with all three orientations,
// writes /output/<id>/solution.txt. One shared node budget for the whole
// set; each cube gets an equal share of what is left, and a cube that
// finishes early leaves its share to the harder cubes behind it.

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// 450M nodes total for the set: ~24 s of search on this machine plus
// ~2 s of table build, well inside the 60 s wall even on a slower grader.
// Three orientations share each cube's budget, so each gets about 15M
// nodes on an average cube.
const TOTAL_BUDGET = 450000000;

const MOVES = ['U', 'U2', "U'", 'R', 'R2', "R'", 'F', 'F2', "F'", 'D', 'D2', "D'", 'L', 'L2', "L'", 'B', 'B2', "B'"];

function main() {
  initTables();
  const ids = readdirSync(I).sort();
  let pool = TOTAL_BUDGET;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const facelets = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
    const cube = cubeFromFacelets(facelets);
    const budget = Math.floor(pool / (ids.length - i));
    const r = solveCubeMulti(cube, budget);
    pool -= r.nodes;
    mkdirSync(join(O, id), { recursive: true });
    const text = r.moves ? r.moves.map((m) => MOVES[m]).join(' ') : '';
    writeFileSync(join(O, id, 'solution.txt'), text + '\n');
  }
}

// Run only when executed directly as `node main.ts` (the grader's
// invocation); importing this file for tests must not start the driver.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();

export { newCube, applyMove, applyBasic, cubeToFacelets, cubeFromFacelets, isSolved, BASIC, MOVE_NAMES, FACES, twistGet, twistSet, flipGet, flipSet, frtoBRGet, frtoBRSet, urftodlfGet, urftodlfSet, urtoulGet, urtoulSet, ubtodfGet, ubtodfSet, urtodfGet, urtodfSet, parityGet, initTables, T, MOVES2, NEXT1, NEXT2, N_TWIST, N_FLIP, N_FRTOBR, N_SLICE, N_URFTODLF, N_URTODF, N_URTOUL, N_UBTODF, solveCube, firstSolution, solveCubeMulti, rotateFacelets, mapMoveBack, ROTS };
