// Fetch/generate tree placements from satellite forest mask for RT3.
// Headless copy: TRACK_ID token is replaced by scripts/run-generator.mjs; the fs shim is provided by the harness.
// Run via execute_js eval wrapper:
//   const txt = await fs.readTextFile("src/tools/track-pipeline/fetch-trees.js");
//   const runner = eval("(async () => {" + txt + "})"); return await runner();
// Output: src/data/<TRACK_ID>-trees.json — { meta, trees:[{x,y,h,arch,rot,seed}] } in bundle metres.
// Method: z17 Esri stitch over the track bounds (+margin); forest mask = dark saturated green
// (greenness>=17, saturation>=32, bright<=125, sampled at centre + 2m offsets, >=3 of 5 forest);
// candidates on an 18m jittered grid (seeded per track), thinned representation of real canopy
// (~1 tree per cell vs real ~1 per 25-50 m2). Exclusions: <7m from measured track boundary,
// inside/near building footprints. Heights are best guesses by archetype for the regional
// mixed forest (southern Ontario: maple/oak broadleaf 12-25m, pine/spruce conifer 20-35m),
// randomised +-25% per tree; canopy radius = h * arch.rFrac (renderer-side).
const TRACK_ID = "__TRACK_ID__"; // replaced at runtime by scripts/run-generator.mjs
const MARGIN_M = 220;          // search beyond track bounds
const GRID_M = 18;             // candidate spacing (jittered)
const MAX_TREES = 2500;
const TRACK_CLEAR_M = 7;       // beyond measured boundary (centreline +- width/2)
// 10 archetypes — MUST match R3_TREE_ARCHS in index.html (type + rFrac used by renderer).
const ARCHS = [
  { name: "oak",     type: "broad",   baseH: 15, rFrac: 0.30, w: 3 },
  { name: "maple",   type: "broad",   baseH: 17, rFrac: 0.28, w: 3 },
  { name: "birch",   type: "broad",   baseH: 16, rFrac: 0.24, w: 2 },
  { name: "poplar",  type: "broad",   baseH: 20, rFrac: 0.18, w: 1 },
  { name: "pine",    type: "conifer", baseH: 26, rFrac: 0.16, w: 3 },
  { name: "spruce",  type: "conifer", baseH: 22, rFrac: 0.20, w: 2 },
  { name: "cedar",   type: "conifer", baseH: 20, rFrac: 0.22, w: 1 },
  { name: "fir",     type: "conifer", baseH: 24, rFrac: 0.17, w: 2 },
  { name: "old-oak", type: "broad",   baseH: 13, rFrac: 0.36, w: 1 },
  { name: "sparse",  type: "broad",   baseH: 14, rFrac: 0.20, w: 1 }
];
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
let seedHash = 2166136261;
for (const ch of TRACK_ID) { seedHash ^= ch.charCodeAt(0); seedHash = Math.imul(seedHash, 16777619); }
const rand = mulberry32(seedHash);

const reg = JSON.parse(await fs.readTextFile("src/tools/track-pipeline/work/" + TRACK_ID + "/registration.json"));
const fr = reg.frameRT3;
const bundle = JSON.parse(await fs.readTextFile("src/data/" + TRACK_ID + "-simulation.json"));
const C = bundle.centreline.sigma5Centreline, Wp = bundle.section6.widthProfileClampedM, N = C.length;
let buildings = [];
try { buildings = JSON.parse(await fs.readTextFile("src/data/" + TRACK_ID + "-buildings.json")).buildings || []; } catch (e) { buildings = []; }
const bldgBoxes = buildings.map(b => {
  let mnx = 1e18, mxx = -1e18, mny = 1e18, mxy = -1e18;
  for (const p of b.poly) { mnx = Math.min(mnx, p[0]); mxx = Math.max(mxx, p[0]); mny = Math.min(mny, p[1]); mxy = Math.max(mxy, p[1]); }
  return { mnx: mnx - 6, mxx: mxx + 6, mny: mny - 6, mxy: mxy + 6 };
});

// --- z17 stitch over bounds + margin (same framing as pipeline Stage B) ---
const lat0 = fr.lat0, lon0 = fr.lon0, KX = fr.kx, KY = fr.ky;
const D2R = Math.PI / 180, TILE_Z = 17;
const toLL = (xy) => [lat0 + xy.y / KY, lon0 + xy.x / KX];
function llToPx(lat, lon) {
  const n = Math.pow(2, TILE_Z);
  const x = (lon + 180) / 360 * n * 256;
  const latR = lat * D2R;
  const y = (1 - Math.log(Math.tan(latR) + 1 / Math.cos(latR)) / Math.PI) / 2 * n * 256;
  return { x, y };
}
let mnx = 1e18, mxx = -1e18, mny = 1e18, mxy = -1e18;
for (const p of C) { mnx = Math.min(mnx, p.x); mxx = Math.max(mxx, p.x); mny = Math.min(mny, p.y); mxy = Math.max(mxy, p.y); }
const gx0 = mnx - MARGIN_M, gx1 = mxx + MARGIN_M, gy0 = mny - MARGIN_M, gy1 = mxy + MARGIN_M;
const tlPx = llToPx(lat0 + (gy1) / KY, lon0 + (gx0) / KX);
const brPx = llToPx(lat0 + (gy0) / KY, lon0 + (gx1) / KX);
const tileX0 = Math.floor(tlPx.x / 256), tileY0 = Math.floor(tlPx.y / 256);
const tileX1 = Math.floor(brPx.x / 256), tileY1 = Math.floor(brPx.y / 256);
const stitchW = (tileX1 - tileX0 + 1) * 256, stitchH = (tileY1 - tileY0 + 1) * 256;
const stitch = new OffscreenCanvas(stitchW, stitchH);
const sctx = stitch.getContext("2d");
for (let tx = tileX0; tx <= tileX1; tx++) for (let ty = tileY0; ty <= tileY1; ty++) {
  const url = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/" + TILE_Z + "/" + ty + "/" + tx;
  try {
    const resp = await fetch(url); if (!resp.ok) continue;
    const bytes = new Uint8Array(await resp.arrayBuffer()); if (bytes.length < 500) continue;
    const bmp = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    sctx.drawImage(bmp, (tx - tileX0) * 256, (ty - tileY0) * 256);
  } catch (e) { /* blank */ }
}
const img = sctx.getImageData(0, 0, stitchW, stitchH).data;
function pxOfXY(x, y) { const ll = toLL({ x, y }); const g = llToPx(ll[0], ll[1]); return { x: g.x - tileX0 * 256, y: g.y - tileY0 * 256 }; }
function sampleAt(x, y) {
  const g = pxOfXY(x, y);
  const px = Math.round(g.x), py = Math.round(g.y);
  if (px < 0 || py < 0 || px >= stitchW || py >= stitchH) return null;
  const i = (py * stitchW + px) * 4;
  const r = img[i], gg = img[i + 1], b = img[i + 2];
  const bright = (r + gg + b) / 3;
  const green = (2 * gg - r - b) / (2 * gg + r + b || 1) * 100;
  const sat = (Math.max(r, gg, b) - Math.min(r, gg, b)) / (Math.max(r, gg, b) || 1) * 100;
  return { bright, green, sat, forest: green >= 17 && sat >= 32 && bright <= 125 && bright >= 8 };
}
function isForest(x, y) {
  const offs = [[0, 0], [2, 0], [-2, 0], [0, 2], [0, -2]];
  let n = 0;
  for (const [dx, dy] of offs) { const s = sampleAt(x + dx, y + dy); if (s && s.forest) n++; }
  return n >= 3;
}
// distance to measured track boundary (sampled centreline)
const cSample = C.filter((_, i) => i % 4 === 0);
const cSampleW = Wp.filter((_, i) => i % 4 === 0);
function trackClearance(x, y) {
  let best = 1e18;
  for (let i = 0; i < cSample.length; i++) {
    const d = Math.hypot(cSample[i].x - x, cSample[i].y - y) - (cSampleW[i] || 12) / 2;
    if (d < best) best = d;
  }
  return best;
}
function nearBuilding(x, y) {
  for (const b of bldgBoxes) if (x >= b.mnx && x <= b.mxx && y >= b.mny && y <= b.mxy) return true;
  return false;
}
const wSum = ARCHS.reduce((a, b) => a + b.w, 0);
function pickArch() {
  let r = rand() * wSum;
  for (let i = 0; i < ARCHS.length; i++) { r -= ARCHS[i].w; if (r < 0) return i; }
  return 0;
}
const trees = [];
let nCand = 0, nForest = 0, nExclTrack = 0, nExclBldg = 0;
for (let gy = gy0; gy <= gy1; gy += GRID_M) {
  for (let gx = gx0; gx <= gx1; gx += GRID_M) {
    const x = gx + (rand() - 0.5) * GRID_M * 0.7;
    const y = gy + (rand() - 0.5) * GRID_M * 0.7;
    nCand++;
    if (!isForest(x, y)) continue;
    nForest++;
    if (trackClearance(x, y) < TRACK_CLEAR_M) { nExclTrack++; continue; }
    if (nearBuilding(x, y)) { nExclBldg++; continue; }
    const arch = pickArch();
    const h = Math.round(ARCHS[arch].baseH * (0.78 + rand() * 0.52) * 10) / 10;
    trees.push({ x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, h, arch, rot: Math.round(rand() * 360), seed: Math.floor(rand() * 1e9) });
  }
}
let truncated = 0;
if (trees.length > MAX_TREES) {
  // seeded shuffle truncate (rand already seeded — deterministic)
  for (let i = trees.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); const t = trees[i]; trees[i] = trees[j]; trees[j] = t; }
  truncated = trees.length - MAX_TREES;
  trees.length = MAX_TREES;
}
const archCounts = {};
for (const t of trees) archCounts[ARCHS[t.arch].name] = (archCounts[ARCHS[t.arch].name] || 0) + 1;
const hs = trees.map(t => t.h).sort((a, b) => a - b);
const out = {
  meta: {
    trackId: TRACK_ID, generated: new Date().toISOString().slice(0, 10),
    scope: "Pilot representation only: thinned seeded placements inside the satellite forest mask (not individual real trees); excluded <7m from the measured track boundary and near buildings; trees/vehicles user exclusion from the earlier trackside task does not apply to this explicit pilot.",
    method: "z17 Esri stitch; forest = greenness>=17 & saturation>=32 & 8<=bright<=125 at >=3 of 5 samples (centre + 2m offsets); " + GRID_M + "m jittered grid; heights best-guess by archetype (regional mixed forest; reference imagery not used per user instruction) randomised x0.78-1.30; canopy radius = h*arch.rFrac renderer-side; archetypes mirror R3_TREE_ARCHS in index.html.",
    candidates: nCand, forestCells: nForest, excludedTrack: nExclTrack, excludedBuildings: nExclBldg, truncated,
    treeCount: trees.length, archCounts,
    heightRangeM: hs.length ? [hs[0], hs[hs.length - 1]] : null,
    archs: ARCHS.map(a => ({ name: a.name, type: a.type, baseH: a.baseH, rFrac: a.rFrac }))
  },
  trees
};
const path = "src/data/" + TRACK_ID + "-trees.json";
await fs.writeTextFile(path, JSON.stringify(out));
return { path, count: trees.length, archCounts, heightRangeM: out.meta.heightRangeM, candidates: nCand, forestCells: nForest, excludedTrack: nExclTrack, excludedBuildings: nExclBldg, truncated, bytes: JSON.stringify(out).length };
