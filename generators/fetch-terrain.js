// Fetch DEM elevation around a track and store a corridor-blended heightfield for RT3 terrain.
// Run via execute_js eval wrapper:
//   const txt = await fs.readTextFile("src/tools/track-pipeline/fetch-terrain.js");
//   const runner = eval("(async () => {" + txt + "})"); return await runner();
// Output: src/data/<TRACK_ID>-terrain.json — { meta, heights:[row-major, row0=minY], trackProfileM:[per centreline point] }
// Heights are metres relative to meta.datumM (median smoothed track elevation). The grid is
// corridor-blended at generation: inside the track ribbon (+4 m shoulder) height = track profile,
// blending smoothly to the DEM over the next ~36 m, and tapering to datum 0 at the grid edges,
// so the ribbon, cornice verges, warp imagery and 3D terrain all meet with no steps.
const TRACK_ID = "__TRACK_ID__";
const MARGIN_M = 900;          // grid extends this far beyond track bounds
const CELL_M = 10;             // heightfield posting (m)
const TILE_Z = 15;             // terrarium tile zoom (~2.9 m/px at lat 53)
const PROFILE_SIGMA_M = 30;    // along-track smoothing of the elevation profile
const SHOULDER_M = 4;          // flat corridor beyond the ribbon edge
const BLEND_M = 36;            // blend band from corridor edge to raw DEM
const EDGE_TAPER_M = 200;      // taper to datum 0 within this distance of the grid edge

const reg = JSON.parse(await fs.readTextFile("src/tools/track-pipeline/work/" + TRACK_ID + "/registration.json"));
const fr = reg.frameRT3;
const bundle = JSON.parse(await fs.readTextFile("src/data/" + TRACK_ID + "-simulation.json"));
const C = bundle.centreline.sigma5Centreline;
const W = bundle.section6.widthProfileClampedM;
const NC = C.length;
let mnx = 1e18, mxx = -1e18, mny = 1e18, mxy = -1e18;
for (const p of C) { mnx = Math.min(mnx, p.x); mxx = Math.max(mxx, p.x); mny = Math.min(mny, p.y); mxy = Math.max(mxy, p.y); }
const gx0 = Math.floor((mnx - MARGIN_M) / CELL_M) * CELL_M, gy0 = Math.floor((mny - MARGIN_M) / CELL_M) * CELL_M;
const gx1 = Math.ceil((mxx + MARGIN_M) / CELL_M) * CELL_M, gy1 = Math.ceil((mxy + MARGIN_M) / CELL_M) * CELL_M;
const nx = Math.round((gx1 - gx0) / CELL_M) + 1, ny = Math.round((gy1 - gy0) / CELL_M) + 1;
const lonOf = x => fr.lon0 + x / fr.kx, latOf = y => fr.lat0 + y / fr.ky;
const lonToX = (lon, z) => (lon + 180) / 360 * Math.pow(2, z);
const latToY = (lat, z) => { const s = Math.sin(lat * Math.PI / 180); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * Math.pow(2, z); };

// --- fetch terrarium tiles covering the grid bbox, stitch into one elevation raster ---
const tx0 = Math.floor(lonToX(lonOf(gx0), TILE_Z)), tx1 = Math.floor(lonToX(lonOf(gx1), TILE_Z));
const ty0 = Math.floor(latToY(latOf(gy1), TILE_Z)), ty1 = Math.floor(latToY(latOf(gy0), TILE_Z));
const TW = (tx1 - tx0 + 1) * 256, TH = (ty1 - ty0 + 1) * 256;
const raster = new Float32Array(TW * TH);
async function loadTile(tx, ty) {
  const url = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/" + TILE_Z + "/" + tx + "/" + ty + ".png";
  const r = await fetch(url);
  if (!r.ok) throw new Error("tile " + tx + "," + ty + " HTTP " + r.status);
  const bmp = await createImageBitmap(new Blob([new Uint8Array(await r.arrayBuffer())], { type: "image/png" }));
  const cv = new OffscreenCanvas(256, 256), g = cv.getContext("2d");
  g.drawImage(bmp, 0, 0);
  const d = g.getImageData(0, 0, 256, 256).data;
  const ox = (tx - tx0) * 256, oy = (ty - ty0) * 256;
  for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) {
    const i = (y * 256 + x) * 4;
    raster[(oy + y) * TW + ox + x] = d[i] * 256 + d[i + 1] + d[i + 2] / 256 - 32768;
  }
}
for (let ty = ty0; ty <= ty1; ty++) { const jobs = []; for (let tx = tx0; tx <= tx1; tx++) jobs.push(loadTile(tx, ty)); await Promise.all(jobs); }
function demAt(x, y) { // bilinear sample of the stitched raster at bundle metres
  const px = lonToX(lonOf(x), TILE_Z) * 256 - tx0 * 256, py = latToY(latOf(y), TILE_Z) * 256 - ty0 * 256;
  const x0 = Math.max(0, Math.min(TW - 2, Math.floor(px))), y0 = Math.max(0, Math.min(TH - 2, Math.floor(py)));
  const fx = Math.max(0, Math.min(1, px - x0)), fy = Math.max(0, Math.min(1, py - y0));
  const i = y0 * TW + x0;
  return (raster[i] * (1 - fx) + raster[i + 1] * fx) * (1 - fy) + (raster[i + TW] * (1 - fx) + raster[i + TW + 1] * fx) * fy;
}
// --- grid from DEM, smoothed (separable [1,2,1]/4, three passes ~ sigma 12 m) ---
let grid = new Float32Array(nx * ny);
for (let r = 0; r < ny; r++) for (let c = 0; c < nx; c++) grid[r * nx + c] = demAt(gx0 + c * CELL_M, gy0 + r * CELL_M);
function blurPass(src) {
  const tmp = new Float32Array(src.length), out = new Float32Array(src.length);
  for (let r = 0; r < ny; r++) for (let c = 0; c < nx; c++) {
    const i = r * nx + c;
    tmp[i] = (src[r * nx + Math.max(0, c - 1)] + 2 * src[i] + src[r * nx + Math.min(nx - 1, c + 1)]) / 4;
  }
  for (let r = 0; r < ny; r++) for (let c = 0; c < nx; c++) {
    const i = r * nx + c;
    out[i] = (tmp[Math.max(0, r - 1) * nx + c] + 2 * tmp[i] + tmp[Math.min(ny - 1, r + 1) * nx + c]) / 4;
  }
  return out;
}
for (let k = 0; k < 3; k++) grid = blurPass(grid);
function gridAt(x, y) {
  const fx = Math.max(0, Math.min(nx - 1.001, (x - gx0) / CELL_M)), fy = Math.max(0, Math.min(ny - 1.001, (y - gy0) / CELL_M));
  const x0 = Math.floor(fx), y0 = Math.floor(fy), ax = fx - x0, ay = fy - y0, i = y0 * nx + x0;
  return (grid[i] * (1 - ax) + grid[i + 1] * ax) * (1 - ay) + (grid[i + nx] * (1 - ax) + grid[i + nx + 1] * ax) * ay;
}
// --- track profile: smoothed DEM along the centreline (circular gaussian), datum = median ---
const profRaw = C.map(p => gridAt(p.x, p.y));
function gaussCirc(arr, sigma) {
  const n = arr.length, rad = Math.ceil(sigma * 3), w = [], out = new Float64Array(n);
  let ws = 0; for (let i = -rad; i <= rad; i++) { const v = Math.exp(-(i * i) / (2 * sigma * sigma)); w.push(v); ws += v; }
  for (let i = 0; i < n; i++) { let s = 0; for (let k = -rad; k <= rad; k++) s += arr[((i + k) % n + n) % n] * w[k + rad]; out[i] = s / ws; }
  return out;
}
const profSm = gaussCirc(gaussCirc(profRaw, PROFILE_SIGMA_M), 15); // second light pass tames DEM step artefacts (tree edges)
const sorted = Array.from(profSm).sort((a, b) => a - b);
const datum = sorted[Math.floor(sorted.length / 2)];
const profile = Array.from(profSm, v => Math.round((v - datum) * 20) / 20);
// --- corridor blend bake + edge taper (heights stored relative to datum) ---
const segGrid = new Map();
for (let i = 0; i < NC; i++) {
  const a = C[i], b = C[(i + 1) % NC];
  const mnx2 = Math.min(a.x, b.x) - 60, mxx2 = Math.max(a.x, b.x) + 60, mny2 = Math.min(a.y, b.y) - 60, mxy2 = Math.max(a.y, b.y) + 60;
  for (let gx = Math.floor(mnx2 / 25); gx <= Math.floor(mxx2 / 25); gx++) for (let gy = Math.floor(mny2 / 25); gy <= Math.floor(mxy2 / 25); gy++) {
    const k = gx + "," + gy; if (!segGrid.has(k)) segGrid.set(k, []); segGrid.get(k).push(i);
  }
}
const sstep = t => { t = Math.max(0, Math.min(1, t)); return t * t * (3 - 2 * t); };
const heights = new Array(nx * ny);
let pMin = 1e9, pMax = -1e9, maxGrade = 0;
for (const v of profile) { pMin = Math.min(pMin, v); pMax = Math.max(pMax, v); }
for (let i = 0; i < NC; i++) { const dz = Math.abs(profile[(i + 1) % NC] - profile[i]); maxGrade = Math.max(maxGrade, dz); }
for (let r = 0; r < ny; r++) for (let c = 0; c < nx; c++) {
  const x = gx0 + c * CELL_M, y = gy0 + r * CELL_M, idx = r * nx + c;
  let h = grid[idx] - datum;
  // nearest centreline segment via the 25 m spatial grid
  const gx = Math.floor(x / 25), gy = Math.floor(y / 25);
  let bd = 1e18, bi = 0;
  for (let ix = gx - 2; ix <= gx + 2; ix++) for (let iy = gy - 2; iy <= gy + 2; iy++) {
    const arr = segGrid.get(ix + "," + iy); if (!arr) continue;
    for (const si of arr) {
      const a = C[si], b = C[(si + 1) % NC], dx = b.x - a.x, dy = b.y - a.y, L2 = dx * dx + dy * dy || 1e-9;
      let t = ((x - a.x) * dx + (y - a.y) * dy) / L2; t = Math.max(0, Math.min(1, t));
      const dd = (x - (a.x + dx * t)) ** 2 + (y - (a.y + dy * t)) ** 2;
      if (dd < bd) { bd = dd; bi = si; }
    }
  }
  const dist = Math.sqrt(bd), halfW = (W[bi] || 12) / 2;
  if (dist < halfW + SHOULDER_M + BLEND_M) {
    const t = sstep((dist - (halfW + SHOULDER_M)) / BLEND_M);
    h = profile[bi] * (1 - t) + h * t;
  }
  const edge = Math.min(x - gx0, gx1 - x, y - gy0, gy1 - y);
  h *= sstep(edge / EDGE_TAPER_M);
  heights[idx] = Math.round(h * 10) / 10;
}
let gMin = 1e9, gMax = -1e9;
for (const v of heights) { if (v < gMin) gMin = v; if (v > gMax) gMax = v; }
const out = {
  meta: {
    trackId: TRACK_ID,
    source: "AWS Terrain Tiles terrarium PNGs (SRTM-derived DEM), z" + TILE_Z + ", sampled to a " + CELL_M + " m grid, gaussian-smoothed, corridor-blended to the track profile; profile = DEM along centreline smoothed sigma " + PROFILE_SIGMA_M + " m",
    attribution: "Elevation data: AWS Terrain Tiles / SRTM (USGS/NASA)",
    generated: new Date().toISOString().slice(0, 10),
    frame: fr, datumM: Math.round(datum * 10) / 10,
    cellM: CELL_M, minX: gx0, minY: gy0, nx, ny,
    marginM: MARGIN_M, shoulderM: SHOULDER_M, blendM: BLEND_M, edgeTaperM: EDGE_TAPER_M,
    profileRangeM: [pMin, pMax], maxGradePerM: Math.round(maxGrade * 1000) / 1000,
    gridRangeM: [gMin, gMax]
  },
  heights, trackProfileM: profile
};
const path = "src/data/" + TRACK_ID + "-terrain.json";
await fs.writeTextFile(path, JSON.stringify(out));
return {
  path, bytes: JSON.stringify(out).length, nx, ny, datumM: Math.round(datum * 10) / 10,
  profileRangeM: [pMin, pMax], maxGradePct: Math.round(maxGrade * 100), gridRangeM: [gMin, gMax],
  profileEvery100m: profile.filter((_, i) => i % 100 === 0).map(v => Math.round(v * 10) / 10)
};
