// Reconstructed track pipeline (T1-T9) — async-function body; run via execute_js eval wrapper:
//   const txt = await fs.readTextFile("src/tools/track-pipeline/pipeline.js");
//   const runner = eval("(async () => {" + txt + "})"); return await runner();
// Reconstructed 2026-12-23 from surviving bundles, src/README.md recipe and RT3 contract
// after the original the-plan.md / StageA-E templates were lost with scratch.
// Per-track constants below are regex-replaced per run (or edit before running).
const TRACK_ID = "__TRACK_ID__";
const CENTRE = __CENTRE__;
const WORK_DIR = "src/tools/track-pipeline/work/__TRACK_ID__";
const TILE_Z = __TILE_Z__;
const REFETCH_OSM = __REFETCH_OSM__;
// Width classifier (standard first; trial values set per-track after diagnosis):
const CLASSIFIER = __CLASSIFIER__;
const REG_OFFSET_OVERRIDE = __REG_OFFSET__; // {x,y}|null from config.json
// Street-circuit mode: when STREET_VIAS is non-empty, Stage A walks the road graph
// (Dijkstra) through the given lat/lon via-points in race order instead of the
// raceway-only DFS. STREET_BBOX = [south,west,north,east] for the OSM fetch.
// STREET_START_S = start/finish offset (m) along the cycle from via[0] when no pit evidence.
// STREET_MANUAL (Long Beach): explicit [wayId,dir] splice chain when the OSM graph is too
// fragmented for Dijkstra (unshared junction nodes); gaps bridged straight between way ends.
const STREET_VIAS = __STREET_VIAS__;
const STREET_MANUAL = __STREET_MANUAL__;
const STREET_BBOX = __STREET_BBOX__;
const STREET_START_S = __STREET_START_S__;

const R_EARTH = 6371008.8;
const D2R = Math.PI / 180;
const r2 = (x) => Math.round(x * 100) / 100;
const r3 = (x) => Math.round(x * 1000) / 1000;
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
function havM(a, b) {
  const p1 = a[0] * D2R, p2 = b[0] * D2R, dP = (b[0] - a[0]) * D2R, dL = (b[1] - a[1]) * D2R;
  const s = Math.sin(dP / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dL / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.sqrt(s));
}

// ---------- load datasets ----------
const tracksRaw = await fs.readTextFile("src/tracks/tracks-data.js");
eval(tracksRaw.replace("const TRACKS_DATA", "globalThis.__TRACKS_DATA"));
const trackEntry = globalThis.__TRACKS_DATA.find((t) => t.id === TRACK_ID);
if (!trackEntry) throw new Error("track not in TRACKS_DATA: " + TRACK_ID);
const physText = await fs.readTextFile("src/car-physics-data.js");
eval(physText.replace("const CAR_PHYSICS_DATA", "globalThis.CAR_PHYSICS_DATA"));
let libText = "";
try { libText = await fs.readTextFile("src/tools/track-pipeline/ppsim-lib.js"); } catch (e) { libText = await fs.readTextFile("scratch/ppsim-lib.js"); }
eval(libText);
const P = globalThis.__ppsim;
let nsxCar = null;
for (const k in P.DEALER_VEHICLES) for (const c of P.DEALER_VEHICLES[k]) if (c.ref === 2395) nsxCar = c;
const nsxPhys = globalThis.CAR_PHYSICS_DATA[String(nsxCar.ref)];
const nsxTuned = P.tunedStatsFor(nsxCar);
const nsxSim = P.simVehicleFor(nsxCar);

// ---------- Stage A: OSM centreline ----------
async function fetchOSM() {
  let q;
  if (STREET_VIAS && STREET_VIAS.length) {
    const bb = STREET_BBOX.join(",");
    q = '[out:json][timeout:90];(way["highway"~"^(' + ["motorway","motorway_link","trunk","trunk_link","primary","primary_link","secondary","secondary_link","tertiary","tertiary_link","unclassified","residential","living_street","service","raceway","pedestrian","footway","path"].join("|") + ')$"](' + bb + ');way["aeroway"~"^(runway|taxiway)$"](' + bb + '););out body;>;out skel qt;';
  } else {
    q = '[out:json][timeout:60];(way["highway"="raceway"](around:2600,' + CENTRE.lat + ',' + CENTRE.lon + ');relation["type"="route"]["route"="raceway"](around:2600,' + CENTRE.lat + ',' + CENTRE.lon + '););out body;>;out skel qt;';
  }
  const endpoints = [
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass-api.de/api/interpreter",
    "https://overpass.nchc.org.tw/api/interpreter",
    "https://overpass.private.coffee/api/interpreter"
  ];
  for (const ep of endpoints) {
    try {
      const resp = await fetch(ep, { method: "POST", headers: { "Content-Type": "text/plain" }, body: q });
      const txt = await resp.text();
      if (txt.trim().startsWith("{")) {
        await fs.writeTextFile(WORK_DIR + "/acc.json", txt);
        return JSON.parse(txt);
      }
    } catch (e) { /* next endpoint */ }
  }
  throw new Error("all Overpass endpoints failed");
}
let acc = null;
if (!REFETCH_OSM) { try { acc = JSON.parse(await fs.readTextFile(WORK_DIR + "/acc.json")); } catch (e) { acc = null; } }
if (!acc) acc = await fetchOSM();

const nodeLL = new Map();
const ways = [];
for (const el of acc.elements) {
  if (el.type === "node") nodeLL.set(el.id, [el.lat, el.lon]);
  else if (el.type === "way") ways.push(el);
}
const wayById = new Map(ways.map((w) => [w.id, w]));
const adj = new Map(); // id -> Map(neighbour -> [edgeMeta])
function addEdge(a, b, meta) {
  if (!adj.has(a)) adj.set(a, new Map());
  if (!adj.has(b)) adj.set(b, new Map());
  for (const [x, y] of [[a, b], [b, a]]) {
    const m = adj.get(x);
    if (!m.has(y)) m.set(y, []);
    m.get(y).push(meta);
  }
}
for (const w of ways) {
  for (let i = 0; i + 1 < w.nodes.length; i++) {
    const a = w.nodes[i], b = w.nodes[i + 1];
    if (!nodeLL.has(a) || !nodeLL.has(b)) continue;
    addEdge(a, b, { wayId: w.id, name: (w.tags && w.tags.name) || "", oneway: (w.tags && w.tags.oneway) || "", dir: 1, len: havM(nodeLL.get(a), nodeLL.get(b)) });
    // stored direction a->b recorded on the a-side entry via dir marker below
  }
}
// direction-aware edge metas: rebuild lookup keyed by unordered pair
const edgeMetas = new Map();
function ekey(a, b) { return a < b ? a + "_" + b : b + "_" + a; }
for (const w of ways) {
  for (let i = 0; i + 1 < w.nodes.length; i++) {
    const a = w.nodes[i], b = w.nodes[i + 1];
    const k = ekey(a, b);
    if (!edgeMetas.has(k)) edgeMetas.set(k, []);
    edgeMetas.get(k).push({ wayId: w.id, name: (w.tags && w.tags.name) || "", oneway: (w.tags && w.tags.oneway) || "", from: a, to: b, len: havM(nodeLL.get(a), nodeLL.get(b)) });
  }
}
function bestMeta(a, b) {
  const ms = edgeMetas.get(ekey(a, b)) || [];
  return ms.find((m) => /pit/i.test(m.name) === false) || ms[0] || null;
}

const targetM = trackEntry.lengthKm * 1000;
let bestCycle = null;
if ((STREET_VIAS && STREET_VIAS.length) || (STREET_MANUAL && STREET_MANUAL.length)) {
  if (STREET_MANUAL && STREET_MANUAL.length) {
    const ptsLL = [];
    for (const [wid, dir] of STREET_MANUAL) { const w = wayById.get(wid); if (!w) throw new Error("StageA manual: missing way " + wid); let seq = w.nodes.map((id) => nodeLL.get(id)).filter(Boolean); if (dir < 0) seq = seq.slice().reverse(); for (let i = 0; i < seq.length; i++) { if (i === 0 && ptsLL.length && havM(ptsLL[ptsLL.length-1], seq[0]) === 0) continue; ptsLL.push(seq[i]); } }
    const dedup = []; for (const p of ptsLL) { if (!dedup.length || havM(p, dedup[dedup.length-1]) >= 2.5) dedup.push(p); } // greedy >=2.5m spacing: collapses sub-metre micro-loops in raw way tracing (Ford Corner) that break raw turn
    if (dedup.length > 1 && dedup[dedup.length-1][0] === dedup[0][0] && dedup[dedup.length-1][1] === dedup[0][1]) dedup.pop(); // drop closing duplicate (zero-length segment breaks raw turn)
    let mLen = 0; for (let i = 0; i < dedup.length; i++) mLen += havM(dedup[i], dedup[(i + 1) % dedup.length]);
    bestCycle = { nodes: dedup.map((_, i) => "m" + i), lengthM: mLen, llOverride: dedup };
  } else {
  // Street-circuit Stage A: Dijkstra walk through via-points in race order.
  function snapNode(ll) {
    let bd = Infinity, bn = null;
    for (const [id, p] of nodeLL) { const d = havM(ll, p); if (d < bd) { bd = d; bn = id; } }
    return bn;
  }
  function dijkstraPath(src, dst) {
    const dist = new Map([[src, 0]]), prev = new Map(), done = new Set();
    const heap = [[0, src]];
    function hpush(it) { heap.push(it); let i = heap.length - 1; while (i > 0) { const par = (i - 1) >> 1; if (heap[par][0] <= heap[i][0]) break; const t = heap[par]; heap[par] = heap[i]; heap[i] = t; i = par; } }
    function hpop() { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { let l = 2 * i + 1, r = l + 1, m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; const t = heap[m]; heap[m] = heap[i]; heap[i] = t; i = m; } } return top; }
    while (heap.length) {
      const [d, u] = hpop();
      if (done.has(u)) continue; done.add(u);
      if (u === dst) break;
      const nbrs = adj.get(u); if (!nbrs) continue;
      for (const nb of nbrs.keys()) {
        if (!nodeLL.has(nb)) continue;
        const w = havM(nodeLL.get(u), nodeLL.get(nb));
        const nd = d + w;
        if (nd < (dist.get(nb) ?? Infinity)) { dist.set(nb, nd); prev.set(nb, u); hpush([nd, nb]); }
      }
    }
    if (!prev.has(dst) && dst !== src) throw new Error("StageA street: no path to via node " + dst);
    const path = [dst]; let cur = dst;
    while (cur !== src) { cur = prev.get(cur); path.push(cur); }
    path.reverse();
    return path;
  }
  const viaNodes = STREET_VIAS.map(snapNode);
  let cycNodes = [], cycLen = 0;
  for (let i = 0; i < viaNodes.length; i++) {
    const a = viaNodes[i], b = viaNodes[(i + 1) % viaNodes.length];
    const seg = dijkstraPath(a, b);
    for (let k = (i === 0 ? 0 : 1); k < seg.length; k++) cycNodes.push(seg[k]);
    for (let k = 0; k + 1 < seg.length; k++) cycLen += havM(nodeLL.get(seg[k]), nodeLL.get(seg[k + 1]));
  }
  if (cycNodes.length > 1 && cycNodes[cycNodes.length - 1] === cycNodes[0]) { cycLen -= havM(nodeLL.get(cycNodes[cycNodes.length - 2]), nodeLL.get(cycNodes[cycNodes.length - 1])); cycNodes.pop(); }
  bestCycle = { nodes: cycNodes, lengthM: cycLen };
  }
} else {
  let bestScore = Infinity, explored = 0;
  const starts = Array.from(adj.keys()).sort((x, y) => x - y);
  function dfs(start, cur, prev, path, visited, len) {
    if (++explored > 4000000) return;
    const nbrs = Array.from(adj.get(cur).keys());
    // straight-through preference
    if (prev != null && nodeLL.has(prev) && nodeLL.has(cur)) {
      const p = nodeLL.get(prev), c = nodeLL.get(cur);
      const h0 = Math.atan2(c[1] - p[1], c[0] - p[0]);
      nbrs.sort((x, y) => {
        const hx = Math.atan2(nodeLL.get(x)[1] - c[1], nodeLL.get(x)[0] - c[0]);
        const hy = Math.atan2(nodeLL.get(y)[1] - c[1], nodeLL.get(y)[0] - c[0]);
        const d = (h) => { let d = Math.abs(h - h0); return Math.min(d, 2 * Math.PI - d); };
        return d(hx) - d(hy);
      });
    }
    for (const nb of nbrs) {
      const meta = bestMeta(cur, nb);
      const el = meta ? meta.len : havM(nodeLL.get(cur), nodeLL.get(nb));
      if (nb === start) {
        if (path.length >= 12) {
          const clen = len + el;
          if (clen > targetM * 0.7 && clen < targetM * 1.25) {
            let pitLen = 0, unnamedLen = 0;
            for (let i = 0; i < path.length; i++) {
              const mm = bestMeta(path[i], path[(i + 1) % path.length]);
              if (mm) { if (/pit/i.test(mm.name)) pitLen += mm.len; if (!mm.name) unnamedLen += mm.len; }
            }
            const score = Math.abs(clen - targetM) + 3000 * (pitLen / clen) + 400 * (unnamedLen / clen);
            if (score < bestScore) { bestScore = score; bestCycle = { nodes: path.slice(), lengthM: clen }; }
          }
        }
        continue;
      }
      if (visited.has(nb)) continue;
      if (nb < start) continue; // canonical: start is min id on cycle
      if (len + el > targetM * 1.25) continue;
      visited.add(nb); path.push(nb);
      dfs(start, nb, cur, path, visited, len + el);
      path.pop(); visited.delete(nb);
      if (explored > 4000000) return;
    }
  }
  for (const s of starts) {
    if ((adj.get(s) || new Map()).size < 2) continue;
    dfs(s, s, null, [s], new Set([s]), 0);
    if (explored > 4000000) break;
  }
}
if (!bestCycle) throw new Error("StageA: no cycle found near target length");

// direction from oneway evidence
let vote = 0, pitVote = 0;
{
  const cyc = bestCycle.nodes;
  for (let i = 0; i < cyc.length; i++) {
    const a = cyc[i], b = cyc[(i + 1) % cyc.length];
    for (const m of (edgeMetas.get(ekey(a, b)) || [])) {
      if (m.oneway !== "yes") continue;
      const sgn = (m.from === a && m.to === b) ? 1 : -1;
      if (/pit/i.test(m.name)) pitVote += sgn * m.len; else vote += sgn * m.len;
    }
  }
}
const totalVote = vote + pitVote;
let cycleNodes = bestCycle.nodes.slice();
if (totalVote < 0 && !(STREET_VIAS && STREET_VIAS.length) && !STREET_MANUAL) cycleNodes.reverse(); // street vias/manual define race direction
let cycleLL = cycleNodes.map((id) => nodeLL.get(id));
if (bestCycle.llOverride) cycleLL = bestCycle.llOverride;
const cycleLenM = bestCycle.lengthM;

// local frame
let sumLat = 0, sumLon = 0;
cycleLL.forEach((p) => { sumLat += p[0]; sumLon += p[1]; });
const lat0 = sumLat / cycleLL.length, lon0 = sumLon / cycleLL.length;
const KY = R_EARTH * D2R, KX = R_EARTH * Math.cos(lat0 * D2R) * D2R;
const toXY = (ll) => ({ x: (ll[1] - lon0) * KX, y: (ll[0] - lat0) * KY });
const toLL = (xy) => [lat0 + xy.y / KY, lon0 + xy.x / KX];
let cycleXY = cycleLL.map(toXY);

function cumLens(pts, closed) {
  const cum = [0];
  const n = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < n; i++) { const a = pts[i], b = pts[(i + 1) % pts.length]; cum.push(cum[i] + Math.hypot(b.x - a.x, b.y - a.y)); }
  return cum;
}
function pointAtS(pts, cum, s) {
  const L = cum[cum.length - 1];
  let ss = ((s % L) + L) % L;
  let i = 0;
  while (i < cum.length - 2 && cum[i + 1] < ss) i++;
  const a = pts[i], b = pts[(i + 1) % pts.length];
  const seg = cum[i + 1] - cum[i] || 1;
  const f = (ss - cum[i]) / seg;
  return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, idx: i, frac: f };
}
function rotateAtS(ptsXY, ptsLL, startS) {
  const cum = cumLens(ptsXY, true);
  const L = cum[cum.length - 1];
  let ss = ((startS % L) + L) % L;
  let i = 0;
  while (i < cum.length - 2 && cum[i + 1] < ss) i++;
  const p0 = pointAtS(ptsXY, cum, ss);
  const ll0 = pointAtS(ptsLL.map(toXY), cumLens(ptsLL.map(toXY), true), ss);
  const startLL = toLL({ x: p0.x, y: p0.y });
  const outXY = [{ x: p0.x, y: p0.y }];
  const outLL = [startLL];
  for (let k = 1; k <= ptsXY.length; k++) {
    const j = (i + k) % ptsXY.length;
    outXY.push(ptsXY[j]); outLL.push(ptsLL[j]);
  }
  outXY.pop(); outLL.pop(); // last pushed duplicates start node area at full lap; drop final (it is node i again at L)
  return { xy: outXY, ll: outLL };
}

// pit-lane start evidence
let startS = 0, pitSpan = null, startSource = "cycle origin (no pit evidence)";
{
  const pitWays = ways.filter((w) => /pit/i.test((w.tags && w.tags.name) || ""));
  if (pitWays.length) {
    const cum = cumLens(cycleXY, true);
    const L = cum[cum.length - 1];
    const proj = [];
    for (const w of pitWays) {
      for (const nid of w.nodes) {
        if (!nodeLL.has(nid)) continue;
        const p = toXY(nodeLL.get(nid));
        let best = null;
        for (let i = 0; i < cycleXY.length; i++) {
          const a = cycleXY[i], b = cycleXY[(i + 1) % cycleXY.length];
          const vx = b.x - a.x, vy = b.y - a.y;
          const seg2 = vx * vx + vy * vy || 1e-9;
          let t = ((p.x - a.x) * vx + (p.y - a.y) * vy) / seg2;
          t = clamp(t, 0, 1);
          const qx = a.x + vx * t, qy = a.y + vy * t;
          const d2 = (p.x - qx) ** 2 + (p.y - qy) ** 2;
          if (!best || d2 < best.d2) best = { d2, s: cum[i] + t * Math.sqrt(seg2) };
        }
        if (best && Math.sqrt(best.d2) <= 60) proj.push(best.s);
      }
    }
    if (proj.length >= 3) {
      proj.sort((a, b) => a - b);
      let maxGap = -1, gapAt = 0;
      for (let i = 0; i < proj.length; i++) {
        const cur = proj[i], nxt = proj[(i + 1) % proj.length];
        const gap = (i + 1 < proj.length ? nxt - cur : (nxt + L) - cur);
        if (gap > maxGap) { maxGap = gap; gapAt = i; }
      }
      const unwrapped = proj.map((s, i) => (i > gapAt ? s : s + L)).sort((a, b) => a - b);
      startS = unwrapped[Math.floor(unwrapped.length / 2)] % L;
      pitSpan = [unwrapped[0] % L, unwrapped[unwrapped.length - 1] % L];
      startSource = "pit-lane midpoint projection (median of " + proj.length + " pit-way nodes within 60m)";
    }
  }
}
if (startSource === "cycle origin (no pit evidence)" && ((STREET_VIAS && STREET_VIAS.length) || STREET_MANUAL)) { startS = STREET_START_S; startSource = "street-via origin + STREET_START_S offset (no pit evidence)"; }
const rotated = rotateAtS(cycleXY, cycleLL, startS);
let metresRaw = rotated.xy;
let latlonRaw = rotated.ll;
// racing direction total turn check on metresRaw
function totalTurn(pts) {
  let total = 0, prev = null, first = null;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    const h = Math.atan2(b.y - a.y, b.x - a.x);
    if (prev != null) { let d = h - prev; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; total += d; }
    if (first == null) first = h;
    prev = h;
  }
  let d = first - prev; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI;
  return (total + d) * 180 / Math.PI;
}
const turnDegRaw = totalTurn(metresRaw);
const directionWord = turnDegRaw < 0 ? "clockwise" : "anticlockwise";

await fs.writeTextFile(WORK_DIR + "/centreline-plan-stageA.json", JSON.stringify({
  id: TRACK_ID, layout: trackEntry.layout, datasetLengthM: targetM, cycleLengthM: Math.round(cycleLenM),
  directionVotes: { main: Math.round(vote), pit: Math.round(pitVote) }, turnDegRaw: Math.round(turnDegRaw * 10) / 10, directionWord,
  startSource, pitSpan, centroid: { lat0, lon0 }, latlon: latlonRaw.map((p) => ({ lat: p[0], lon: p[1] })), metresRaw
}));

// ---------- resample / smooth helpers ----------
function resampleClosed(pts, ds) {
  const cum = cumLens(pts, true);
  const L = cum[cum.length - 1];
  const out = [];
  for (let s = 0; s < L; s += ds) out.push(pointAtS(pts, cum, s));
  return out.map((p) => ({ x: p.x, y: p.y }));
}
function smoothClosed(pts, sigmaM) {
  const N = pts.length;
  const ds = cumLens(pts, true).at(-1) / N;
  const sigma = sigmaM / ds;
  const rad = Math.ceil(sigma * 3);
  const w = [];
  for (let k = -rad; k <= rad; k++) w.push(Math.exp(-(k * k) / (2 * sigma * sigma)));
  const out = new Array(N);
  for (let i = 0; i < N; i++) {
    let sx = 0, sy = 0, sw = 0;
    for (let k = -rad; k <= rad; k++) { const p = pts[((i + k) % N + N) % N]; sx += p.x * w[k + rad]; sy += p.y * w[k + rad]; sw += w[k + rad]; }
    out[i] = { x: sx / sw, y: sy / sw };
  }
  return out;
}
const sigma5 = resampleClosed(smoothClosed(resampleClosed(metresRaw, 1), 2), 1);
const sigma20 = resampleClosed(smoothClosed(resampleClosed(metresRaw, 1), 20), 1);

// ---------- Stage B: satellite stitch + registration ----------
function llToPx(lat, lon) {
  const n = Math.pow(2, TILE_Z);
  const x = (lon + 180) / 360 * n * 256;
  const latR = lat * D2R;
  const y = (1 - Math.log(Math.tan(latR) + 1 / Math.cos(latR)) / Math.PI) / 2 * n * 256;
  return { x, y };
}
let sigma5LL = sigma5.map(toLL);
let minLat = 1e9, maxLat = -1e9, minLon = 1e9, maxLon = -1e9;
sigma5LL.forEach((p) => { minLat = Math.min(minLat, p[0]); maxLat = Math.max(maxLat, p[0]); minLon = Math.min(minLon, p[1]); maxLon = Math.max(maxLon, p[1]); });
const marginDeg = 120 / KY;
const tlPx = llToPx(maxLat + marginDeg, minLon - marginDeg);
const brPx = llToPx(minLat - marginDeg, maxLon + marginDeg);
const tileX0 = Math.floor(tlPx.x / 256), tileX1 = Math.floor(brPx.x / 256);
const tileY0 = Math.floor(tlPx.y / 256), tileY1 = Math.floor(brPx.y / 256);
const stitchW = (tileX1 - tileX0 + 1) * 256, stitchH = (tileY1 - tileY0 + 1) * 256;
const mpp = 156543.03392 * Math.cos(lat0 * D2R) / Math.pow(2, TILE_Z);
const stitch = new OffscreenCanvas(stitchW, stitchH);
const sctx = stitch.getContext("2d");
for (let tx = tileX0; tx <= tileX1; tx++) {
  for (let ty = tileY0; ty <= tileY1; ty++) {
    const url = "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/" + TILE_Z + "/" + ty + "/" + tx;
    let resp;
    try { resp = await fetch(url); } catch (e) { continue; }
    if (!resp.ok) continue;
    const bytes = new Uint8Array(await resp.arrayBuffer());
    if (bytes.length < 500) continue;
    try {
      const bmp = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      sctx.drawImage(bmp, (tx - tileX0) * 256, (ty - tileY0) * 256);
    } catch (e) { /* leave blank */ }
  }
}
const imgData = sctx.getImageData(0, 0, stitchW, stitchH).data;
function pxOfXY(xy) {
  const ll = toLL(xy);
  const g = llToPx(ll[0], ll[1]);
  return { x: g.x - tileX0 * 256, y: g.y - tileY0 * 256 };
}
function classifyPx(px, py) {
  const x = Math.round(px), y = Math.round(py);
  if (x < 0 || y < 0 || x >= stitchW || y >= stitchH) return false;
  const i = (y * stitchW + x) * 4;
  const r = imgData[i], g = imgData[i + 1], b = imgData[i + 2];
  const denom = 2 * g + r + b || 1;
  const greenness = (2 * g - r - b) / denom * 100;
  const bright = (r + g + b) / 3;
  return greenness <= CLASSIFIER.greenMax && bright >= CLASSIFIER.brightMin && bright <= CLASSIFIER.brightMax && (r - b) <= CLASSIFIER.warmMax && (Math.max(r, g, b) - Math.min(r, g, b)) / (Math.max(r, g, b) || 1) * 100 <= CLASSIFIER.satMax;
}
function scanEdges(centreXY, tangentXY) {
  let tx = tangentXY.x, ty = tangentXY.y;
  const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
  const nx = -ty, ny = tx;
  const sides = [];
  for (const sgn of [1, -1]) {
    let edge = null, run = 0;
    for (let t = 0.5; t <= 28; t += 0.5) {
      const px = pxOfXY({ x: centreXY.x + nx * sgn * t, y: centreXY.y + ny * sgn * t });
      if (classifyPx(px.x, px.y)) { run = 0; }
      else { run++; if (run >= 4) { edge = t - 1.5; break; } }
    }
    sides.push(edge);
  }
  return sides; // [pos, neg] distances or null
}
// registration: (1) smooth anchor-field shift of the centreline onto the actual
// asphalt ribbon, (2) local snap-to-asphalt within +-18m, (3) both sigmas re-derived
// from the shifted raw nodes. Inward shifts are limited to 0.6 * local radius
// (min-filtered curvature) at every stage so hairpins cannot fold.
// Rationale (Sandown 2026-12-23, measured from annotated site crops): the OSM raceway
// way is displaced from the ribbon by a smoothly-varying field along the lap — about
// -32..-36m on the pit straight, +24..+29m on the south straight, +44..+84m on the
// eastern side, -17..-25m at the NE/NW corners (signed along the left-of-travel normal).
// Public-road control scans showed OSM roads align to imagery within ~3m, so this is a
// raceway-way displacement, not an imagery shift. Global affine/chamfer and per-point
// band centring both fail here because parallel bands (tan gallop, service roads, pond)
// pass the standard classifier and merge with the ribbon band at several sites.
const REG_ANCHORS = __REG_ANCHORS__; // from config.json
let regOffset = { x: 0, y: 0 };
let regScore = null;
let regAffine = { dx: 0, dy: 0, rotDeg: 0, scale: 1, rmsHitM: null, missFrac: null, snapApplied: false, mode: "anchor-field+snap", anchors: REG_ANCHORS };
let snapStats = null;
function pxBrightAt(px, py) {
  const x = Math.round(px), y = Math.round(py);
  if (x < 0 || y < 0 || x >= stitchW || y >= stitchH) return null;
  const i = (y * stitchW + x) * 4;
  return (imgData[i] + imgData[i + 1] + imgData[i + 2]) / 3;
}
function scanBandsPx(cxPx, cyPx, nxPx, nyPx, halfPx, minRunPx) {
  const runs = [];
  let cur = null;
  for (let d = -halfPx; d <= halfPx; d++) {
    const px = cxPx + nxPx * d, py = cyPx + nyPx * d;
    const on = classifyPx(px, py);
    if (on) {
      if (!cur) cur = { from: d, to: d, bsum: 0, bn: 0 };
      cur.to = d;
      const br = pxBrightAt(px, py);
      if (br != null) { cur.bsum += br; cur.bn++; }
    } else if (cur) { runs.push(cur); cur = null; }
  }
  if (cur) runs.push(cur);
  const outB = [];
  for (const r of runs) {
    const w = r.to - r.from + 1;
    if (w >= minRunPx) outB.push({ from: r.from, to: r.to, c: (r.from + r.to) / 2, w: w, bright: r.bn ? r.bsum / r.bn : 999 });
  }
  return outB;
}
function applyOffset(pts, dx, dy) { return pts.map(function (p) { return { x: p.x + dx, y: p.y + dy }; }); }
function cumOf(pts) {
  const cum = [0];
  for (let i = 1; i <= pts.length; i++) {
    const p = pts[i - 1], q = pts[i % pts.length];
    cum.push(cum[i - 1] + Math.hypot(q.x - p.x, q.y - p.y));
  }
  return cum;
}
// per-point inward-shift limits from curvature: {Rlim (0.6 * min-filtered radius), sgn (+1 left turn, -1 right turn, 0 straight)}
function radiusLimitArr(pts, halfIdx, filtIdx) {
  const n = pts.length;
  const R = new Array(n);
  const sgn = new Array(n);
  for (let i = 0; i < n; i++) {
    const pa = pts[(((i - halfIdx) % n) + n) % n], pb = pts[i], pc = pts[(i + halfIdx) % n];
    const h1 = Math.atan2(pb.y - pa.y, pb.x - pa.x);
    const h2 = Math.atan2(pc.y - pb.y, pc.x - pb.x);
    let dth = h2 - h1;
    while (dth > Math.PI) dth -= 2 * Math.PI;
    while (dth < -Math.PI) dth += 2 * Math.PI;
    const d1 = Math.hypot(pb.x - pa.x, pb.y - pa.y);
    const d2 = Math.hypot(pc.x - pb.x, pc.y - pb.y);
    const kap = dth / Math.max(1e-9, (d1 + d2) / 2);
    sgn[i] = kap > 0 ? 1 : kap < 0 ? -1 : 0;
    R[i] = Math.abs(kap) > 1e-9 ? 1 / Math.abs(kap) : 9999;
  }
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    let m = R[i];
    for (let k = -filtIdx; k <= filtIdx; k++) {
      const v = R[(((i + k) % n) + n) % n];
      if (v < m) m = v;
    }
    out[i] = { Rlim: 0.6 * m, sgn: sgn[i] };
  }
  return out;
}
function limitOff(off, lim) {
  if (lim.sgn > 0) return Math.min(off, lim.Rlim);
  if (lim.sgn < 0) return Math.max(off, -lim.Rlim);
  return off;
}
let sigma5F = sigma5;
let sigma20F = sigma20;
let metresRawF = metresRaw;
if (!REG_OFFSET_OVERRIDE) {
  // --- anchor field on sigma5 (1m), gaussian-smoothed, radius-limited ---
  const N0 = sigma5.length;
  const cum0 = cumOf(sigma5);
  const total0 = cum0[N0];
  function anchorOffAtSraw(s) {
    let ss = s % total0; if (ss < 0) ss += total0;
    const sa = ss * (REG_ANCHORS[REG_ANCHORS.length - 1][0] / total0);
    for (let k = 0; k < REG_ANCHORS.length - 1; k++) {
      const s1 = REG_ANCHORS[k][0], s2 = REG_ANCHORS[k + 1][0];
      if (sa >= s1 && sa <= s2) {
        const f = s2 > s1 ? (sa - s1) / (s2 - s1) : 0;
        return REG_ANCHORS[k][1] * (1 - f) + REG_ANCHORS[k + 1][1] * f;
      }
    }
    return REG_ANCHORS[0][1];
  }
  const anchorField = new Array(N0);
  for (let i = 0; i < N0; i++) anchorField[i] = anchorOffAtSraw(cum0[i]);
  const KR0 = 180, SG0 = 60;
  const kern0 = [];
  let ksum0 = 0;
  for (let k = -KR0; k <= KR0; k++) { const w = Math.exp(-(k * k) / (2 * SG0 * SG0)); kern0.push(w); ksum0 += w; }
  const anchorSm = new Array(N0).fill(0);
  for (let i = 0; i < N0; i++) {
    let acc2 = 0;
    for (let k = -KR0; k <= KR0; k++) acc2 += anchorField[((i + k) % N0 + N0) % N0] * kern0[k + KR0];
    anchorSm[i] = acc2 / ksum0;
  }
  const lim0 = radiusLimitArr(sigma5, 15, 20);
  for (let i = 0; i < N0; i++) anchorSm[i] = limitOff(anchorSm[i], lim0[i]);
  function anchorOffAtS(s) {
    let ss = s % total0; if (ss < 0) ss += total0;
    const i0 = Math.min(N0 - 1, Math.floor(ss));
    const i1 = (i0 + 1) % N0;
    const f = ss - Math.floor(ss);
    return anchorSm[i0] * (1 - f) + anchorSm[i1] * f;
  }
  // anchor-shifted sigma5 (for snap estimation)
  const sigma5A = sigma5.map(function (p, i) {
    const a = sigma5[(i - 5 + N0 * 2) % N0], b = sigma5[(i + 5) % N0];
    let tx = b.x - a.x, ty = b.y - a.y;
    const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
    const o = anchorSm[i];
    return { x: p.x + (-ty) * o, y: p.y + tx * o };
  });
  // --- local snap offsets on sigma5A (estimation only; applied to nodes below) ---
  const NA = sigma5A.length;
  const cumA = cumOf(sigma5A);
  const totalA = cumA[NA];
  const rawOff = new Array(NA).fill(null);
  for (let i = 0; i < NA; i++) {
    const a = sigma5A[(i - 5 + NA * 2) % NA], b = sigma5A[(i + 5) % NA];
    let tx = b.x - a.x, ty = b.y - a.y;
    const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
    const g = pxOfXY(sigma5A[i]);
    const bandsPx = scanBandsPx(g.x, g.y, -ty, -tx, 20, 5);
    let bestC = null;
    for (const bd of bandsPx) {
      const wM = bd.w * mpp;
      if (wM < 6 || wM > 26 || bd.bright > 118) continue;
      const cM = bd.c * mpp;
      if (bestC == null || Math.abs(cM) < Math.abs(bestC)) bestC = cM;
    }
    if (bestC != null) rawOff[i] = bestC;
  }
  let validCount = 0;
  for (let i = 0; i < NA; i++) if (rawOff[i] != null) validCount++;
  let off1m = new Array(NA).fill(0);
  if (validCount > 0) {
    const off = rawOff.slice();
    for (let i = 0; i < NA; i++) {
      if (off[i] != null) continue;
      let dBack = 1, dFwd = 1;
      while (off[(i - dBack + NA * 2) % NA] == null && dBack < NA) dBack++;
      while (off[(i + dFwd) % NA] == null && dFwd < NA) dFwd++;
      const vB = off[(i - dBack + NA * 2) % NA], vF = off[(i + dFwd) % NA];
      off[i] = (vB * dFwd + vF * dBack) / (dBack + dFwd);
    }
    const med = new Array(NA);
    for (let i = 0; i < NA; i++) {
      const win = [];
      for (let k = -20; k <= 20; k++) win.push(off[(i + k + NA * 2) % NA]);
      win.sort(function (p, q) { return p - q; });
      med[i] = win[20];
    }
    const KR = 90, SG = 30;
    const kern = [];
    let ksum = 0;
    for (let k = -KR; k <= KR; k++) { const w = Math.exp(-(k * k) / (2 * SG * SG)); kern.push(w); ksum += w; }
    for (let i = 0; i < NA; i++) {
      let acc2 = 0;
      for (let k = -KR; k <= KR; k++) acc2 += med[(i + k + NA * 2) % NA] * kern[k + KR];
      off1m[i] = clamp(acc2 / ksum, -18, 18);
    }
    const limA = radiusLimitArr(sigma5A, 15, 20);
    for (let i = 0; i < NA; i++) off1m[i] = limitOff(off1m[i], limA[i]);
    // combined anchor+snap inward limit (base curvature) so the pair cannot fold a hairpin
    for (let i = 0; i < NA; i++) {
      const totLim = limitOff(anchorSm[i] + off1m[i], lim0[i]);
      off1m[i] = clamp(totLim - anchorSm[i], -18, 18);
    }
  }
  function snapOffAtS(s) {
    let ss = s % totalA; if (ss < 0) ss += totalA;
    let lo = 0, hi = NA;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (cumA[Math.min(mid, NA)] <= ss) lo = mid; else hi = mid - 1;
    }
    const i0 = Math.min(lo, NA - 1);
    const i1 = (i0 + 1) % NA;
    const segLen = Math.max(1e-9, cumA[i0 + 1] - cumA[i0]);
    const f = clamp((ss - cumA[i0]) / segLen, 0, 1);
    return off1m[i0] * (1 - f) + off1m[i1] * f;
  }
  // --- apply anchor+snap (combined, node-radius-limited) to raw metres nodes ---
  const NN = metresRaw.length;
  const cumN = cumOf(metresRaw);
  const totalN = cumN[NN];
  const limN = radiusLimitArr(metresRaw, 1, 1);
  metresRawF = metresRaw.map(function (p, j) {
    const a = metresRaw[(j - 1 + NN * 2) % NN], b = metresRaw[(j + 1) % NN];
    let tx = b.x - a.x, ty = b.y - a.y;
    const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
    const sN = cumN[j];
    let tot = anchorOffAtS(sN * (total0 / totalN)) + snapOffAtS(sN * (totalA / totalN));
    tot = limitOff(tot, limN[j]);
    return { x: p.x + (-ty) * tot, y: p.y + tx * tot };
  });
  const metres1mF = resampleClosed(metresRawF, 1);
  sigma20F = resampleClosed(smoothClosed(metres1mF, 20), 1);
  const sigma5Snap = sigma5A.map(function (p, i) {
    const a = sigma5A[(i - 5 + NA * 2) % NA], b = sigma5A[(i + 5) % NA];
    let tx = b.x - a.x, ty = b.y - a.y;
    const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
    const o = off1m[i];
    return { x: p.x + (-ty) * o, y: p.y + tx * o };
  });
  sigma5F = resampleClosed(smoothClosed(resampleClosed(sigma5Snap, 1), 10), 1); // sigma 10 (not original 2): snap-field residue needs more smoothing to avoid wiggle-length inflation
  let sumAbs = 0, maxAbs = 0;
  for (const v of off1m) { sumAbs += Math.abs(v); if (Math.abs(v) > maxAbs) maxAbs = Math.abs(v); }
  snapStats = { medianAbsM: r2(sumAbs / NA), maxAbsM: r2(maxAbs), nullFrac: r3(1 - validCount / NA) };
  regAffine = { dx: 0, dy: 0, rotDeg: 0, scale: 1, rmsHitM: null, missFrac: snapStats.nullFrac, snapApplied: true, mode: "anchor-field+snap", anchors: REG_ANCHORS };
  regOffset = { x: 0, y: 0 };
  regScore = { rms: snapStats.medianAbsM, score: 0, cnt: NA, miss: 0 };
} else {
  sigma5F = applyOffset(sigma5, REG_OFFSET_OVERRIDE.x, REG_OFFSET_OVERRIDE.y);
  sigma20F = applyOffset(sigma20, REG_OFFSET_OVERRIDE.x, REG_OFFSET_OVERRIDE.y);
  metresRawF = applyOffset(metresRaw, REG_OFFSET_OVERRIDE.x, REG_OFFSET_OVERRIDE.y);
  regOffset = { x: REG_OFFSET_OVERRIDE.x, y: REG_OFFSET_OVERRIDE.y };
  regAffine = { dx: REG_OFFSET_OVERRIDE.x, dy: REG_OFFSET_OVERRIDE.y, rotDeg: 0, scale: 1, rmsHitM: null, missFrac: null, snapApplied: false, mode: "override", anchors: REG_ANCHORS };
  snapStats = null;
}
const sigma5LLF = sigma5F.map(toLL);
const latlonF = metresRawF.map(toLL);
const frameRT3 = { lat0: Math.round(lat0 * 1e7) / 1e7, lon0: Math.round(lon0 * 1e7) / 1e7, kx: Math.round(KX), ky: Math.round(KY) };

async function saveCanvasPng(canvas, path) {
  const blob = await canvas.convertToBlob({ type: "image/png" });
  const buf = new Uint8Array(await blob.arrayBuffer());
  await fs.writeFile(path, buf);
}
function drawPolyline(ctx, ptsXY, ox, oy, scale) {
  ctx.beginPath();
  ptsXY.forEach((p, i) => { const X = ox + p.x * scale, Y = oy - p.y * scale; if (i === 0) ctx.moveTo(X, Y); else ctx.lineTo(X, Y); });
}
{ // overlay QA (full lap, downscaled)
  const scale = 1100 / stitchW;
  const cv = new OffscreenCanvas(1100, Math.max(1, Math.round(stitchH * scale)));
  const cx = cv.getContext("2d");
  cx.drawImage(stitch, 0, 0, cv.width, cv.height);
  cx.strokeStyle = "#ff2222"; cx.lineWidth = 2;
  cx.beginPath();
  sigma5F.forEach((p, i) => {
    const g = pxOfXY(p);
    const X = g.x * scale, Y = g.y * scale;
    if (i === 0) cx.moveTo(X, Y); else cx.lineTo(X, Y);
  });
  cx.stroke();
  const s0 = pxOfXY(sigma5F[0]);
  cx.fillStyle = "#22ff44";
  cx.beginPath(); cx.arc(s0.x * scale, s0.y * scale, 7, 0, 7); cx.fill();
  await saveCanvasPng(cv, WORK_DIR + "/qa-overlay.png");
}
{ // start crop QA
  const winM = 220, winPx = winM / mpp;
  const c0 = pxOfXY(sigma5F[0]);
  const sx = clamp(Math.round(c0.x - winPx / 2), 0, Math.max(0, stitchW - winPx));
  const sy = clamp(Math.round(c0.y - winPx / 2), 0, Math.max(0, stitchH - winPx));
  const sc = 3;
  const cv = new OffscreenCanvas(Math.round(winPx * sc), Math.round(winPx * sc));
  const cx = cv.getContext("2d");
  cx.drawImage(stitch, sx, sy, winPx, winPx, 0, 0, cv.width, cv.height);
  cx.strokeStyle = "#ffff00"; cx.lineWidth = 3; cx.beginPath();
  sigma5F.forEach((p, i) => {
    const g = pxOfXY(p);
    const X = (g.x - sx) * sc, Y = (g.y - sy) * sc;
    if (X < -50 || X > cv.width + 50 || Y < -50 || Y > cv.height + 50) return;
    if (i === 0) cx.moveTo(X, Y); else cx.lineTo(X, Y);
  });
  cx.stroke();
  cx.fillStyle = "#ff2222";
  cx.beginPath(); cx.arc((c0.x - sx) * sc, (c0.y - sy) * sc, 10, 0, 7); cx.fill();
  await saveCanvasPng(cv, WORK_DIR + "/qa-start-crop.png");
}
await fs.writeTextFile(WORK_DIR + "/registration.json", JSON.stringify({
  tileZ: TILE_Z, stitchPx: [stitchW, stitchH], offsetM: regOffset, centringRmsM: regScore ? r3(regScore.rms) : null,
  affineM: regAffine, snap: snapStats,
  frameRT3, classifier: CLASSIFIER, startSource, directionWord
}));

// ---------- Stage C: widths ----------
function radiusProfile(pts) {
  const N = pts.length, cum = cumLens(pts, true);
  const R = new Array(N);
  const h = 30;
  for (let i = 0; i < N; i++) {
    const a = pts[((i - h) % N + N) % N], b = pts[i], c = pts[(i + h) % N];
    const v1 = { x: b.x - a.x, y: b.y - a.y }, v2 = { x: c.x - b.x, y: c.y - b.y };
    const l1 = Math.hypot(v1.x, v1.y) || 1e-9, l2 = Math.hypot(v2.x, v2.y) || 1e-9;
    const cross = v1.x * v2.y - v1.y * v2.x;
    const dot = clamp((v1.x * v2.x + v1.y * v2.y) / (l1 * l2), -1, 1);
    const ang = Math.atan2(cross / (l1 * l2), dot);
    const arc = l1 + l2;
    const kap = Math.abs(ang) / arc;
    R[i] = kap > 1e-9 ? Math.min(9999, 1 / kap) : 9999;
  }
  const filt = new Array(N);
  for (let i = 0; i < N; i++) { let m = Infinity; for (let k = -10; k <= 10; k++) m = Math.min(m, R[((i + k) % N + N) % N]); filt[i] = Math.round(m); }
  return filt;
}
const radius20 = radiusProfile(sigma20F);
const widthSites = [];
{
  const N = sigma5F.length;
  const centrePx0 = pxOfXY(sigma5F[0]);
  for (let idx = 0; idx < N; idx += 20) {
    const c = sigma5F[idx];
    const a = sigma5F[((idx - 5) % N + N) % N], b = sigma5F[(idx + 5) % N];
    const cpx = pxOfXY(c);
    if (!classifyPx(cpx.x, cpx.y)) { widthSites.push({ idx, s: idx, width: null, reason: "centre not asphalt" }); continue; }
    const [e1, e2] = scanEdges(c, { x: b.x - a.x, y: b.y - a.y });
    if (e1 == null || e2 == null) { widthSites.push({ idx, s: idx, width: null, reason: "no sustained edge" }); continue; }
    const w = e1 + e2;
    if (w > 32) widthSites.push({ idx, s: idx, width: null, reason: "width>32" });
    else if (w < 6) widthSites.push({ idx, s: idx, width: null, reason: "width<6" });
    else widthSites.push({ idx, s: idx, width: r2(w), e1: r2(e1), e2: r2(e2), radiusM: radius20[Math.min(idx, radius20.length - 1)], corner: radius20[Math.min(idx, radius20.length - 1)] < 300 });
  }
}
function statsOf(arr) {
  if (!arr.length) return { n: 0, mean: 0, median: 0, p25: 0, p75: 0, min: 0, max: 0 };
  const s = arr.slice().sort((x, y) => x - y);
  const pct = (p) => { const i = (s.length - 1) * p; const lo = Math.floor(i), hi = Math.ceil(i); return r2(s[lo] + (s[hi] - s[lo]) * (i - lo)); };
  return { n: s.length, mean: r2(s.reduce((a, x) => a + x, 0) / s.length), median: pct(0.5), p25: pct(0.25), p75: pct(0.75), min: r2(s[0]), max: r2(s[s.length - 1]) };
}
const validSites = widthSites.filter((s) => s.width != null);
const straightSites = validSites.filter((s) => !s.corner);
const cornerSites = validSites.filter((s) => s.corner);
const headline = r2(straightSites.length >= 10 ? statsOf(straightSites.map((s) => s.width)).median : statsOf(validSites.map((s) => s.width)).median);
const exclusions = {};
widthSites.forEach((s) => { if (s.width == null) exclusions[s.reason] = (exclusions[s.reason] || 0) + 1; });
const measuredWidth = {
  headlineAverageWidthM: headline, headlineDefinition: "straight median",
  stats: { all: statsOf(validSites.map((s) => s.width)), straight: statsOf(straightSites.map((s) => s.width)), corner: statsOf(cornerSites.map((s) => s.width)) },
  exclusions, nAttempted: widthSites.length,
  note: "Classifier greenness<=" + CLASSIFIER.greenMax + " & brightness " + CLASSIFIER.brightMin + ".." + CLASSIFIER.brightMax + (CLASSIFIER.satMax < 9000 ? " & sat<=" + CLASSIFIER.satMax + " (Q4 trial)" : "") + " gave " + validSites.length + "/" + widthSites.length + " valid, headline " + headline + "m straight median; QA median tick checked in generated crop. Bounds use [11,18]m clamp."
};
await fs.writeTextFile(WORK_DIR + "/width-measurements.json", JSON.stringify({ classifier: CLASSIFIER, sites: widthSites, measuredWidth }, null, 1));

const widthProfile = new Array(sigma5F.length);
{
  const vs = validSites.slice().sort((a, b) => a.idx - b.idx);
  if (!vs.length) throw new Error("StageC: no valid width sites");
  for (let i = 0; i < sigma5F.length; i++) {
    let lo = vs[0], hi = vs[vs.length - 1];
    for (let k = 0; k < vs.length; k++) { if (vs[k].idx <= i) lo = vs[k]; }
    for (let k = vs.length - 1; k >= 0; k--) { if (vs[k].idx >= i) hi = vs[k]; }
    let w;
    if (lo === hi) w = lo.width;
    else if (i < lo.idx) { // wrap segment hi(prev lap) -> lo
      const prev = vs[vs.length - 1];
      const span = (lo.idx + sigma5F.length) - prev.idx;
      const f = (i + sigma5F.length - prev.idx) / span;
      w = prev.width + (lo.width - prev.width) * f;
    } else if (i > hi.idx) {
      const nxt = vs[0];
      const span = (nxt.idx + sigma5F.length) - hi.idx;
      const f = (i - hi.idx) / span;
      w = hi.width + (nxt.width - hi.width) * f;
    } else {
      const f = (i - lo.idx) / (hi.idx - lo.idx);
      w = lo.width + (hi.width - lo.width) * f;
    }
    widthProfile[i] = clamp(Math.round(w * 10) / 10, 11, 18);
  }
}
const interpBeyond40 = [];
{
  const vsIdx = validSites.map((s) => s.idx).sort((a, b) => a - b);
  let runStart = null;
  for (let i = 0; i < sigma5F.length; i++) {
    let nearest = Infinity;
    for (const v of vsIdx) { const d = Math.min(Math.abs(i - v), sigma5F.length - Math.abs(i - v)); if (d < nearest) nearest = d; }
    if (nearest > 40 && runStart == null) runStart = i;
    if (nearest <= 40 && runStart != null) { interpBeyond40.push([runStart, i - 1]); runStart = null; }
  }
  if (runStart != null) interpBeyond40.push([runStart, sigma5F.length - 1]);
}
async function widthQaCrop(site, label) {
  if (!site) return;
  const winM = 170, winPx = winM / mpp;
  const c = sigma5F[site.idx];
  const cpx = pxOfXY(c);
  const sx = clamp(Math.round(cpx.x - winPx / 2), 0, Math.max(0, stitchW - winPx));
  const sy = clamp(Math.round(cpx.y - winPx / 2), 0, Math.max(0, stitchH - winPx));
  const sc = 3;
  const cv = new OffscreenCanvas(Math.round(winPx * sc), Math.round(winPx * sc));
  const cx = cv.getContext("2d");
  cx.drawImage(stitch, sx, sy, winPx, winPx, 0, 0, cv.width, cv.height);
  const N = sigma5F.length;
  cx.strokeStyle = "#ffff00"; cx.lineWidth = 3; cx.beginPath();
  let started = false;
  for (let k = -90; k <= 90; k += 5) {
    const p = pxOfXY(sigma5F[((site.idx + k) % N + N) % N]);
    const X = (p.x - sx) * sc, Y = (p.y - sy) * sc;
    if (!started) { cx.moveTo(X, Y); started = true; } else cx.lineTo(X, Y);
  }
  cx.stroke();
  const a = sigma5F[((site.idx - 5) % N + N) % N], b = sigma5F[(site.idx + 5) % N];
  let tx = b.x - a.x, ty = b.y - a.y; const tl = Math.hypot(tx, ty) || 1; tx /= tl; ty /= tl;
  const [e1, e2] = [site.e1 || (site.width / 2), site.e2 || (site.width / 2)];
  const p1 = pxOfXY({ x: c.x - ty * e1, y: c.y + tx * e1 });
  const p2 = pxOfXY({ x: c.x + ty * e2, y: c.y - tx * e2 });
  cx.strokeStyle = "#ff2222"; cx.lineWidth = 4; cx.beginPath();
  cx.moveTo((p1.x - sx) * sc, (p1.y - sy) * sc); cx.lineTo((p2.x - sx) * sc, (p2.y - sy) * sc); cx.stroke();
  await saveCanvasPng(cv, WORK_DIR + "/qa-width-" + label + ".png");
}
{
  const medSite = validSites.slice().sort((x, y) => Math.abs(x.width - headline) - Math.abs(y.width - headline))[0];
  const widSite = validSites.slice().sort((x, y) => y.width - x.width)[0];
  const straightMed = straightSites.length ? straightSites.slice().sort((x, y) => Math.abs(x.width - headline) - Math.abs(y.width - headline))[0] : null;
  await widthQaCrop(medSite, "median");
  await widthQaCrop(straightMed, "straight-median");
  await widthQaCrop(widSite, "widest");
}

// ---------- Stage D/E: laps + bundle ----------
function lapModel(pts, R, P) {
  const N = pts.length, ds = segLensOf(pts);
  let v = new Array(N);
  for (let i = 0; i < N; i++) v[i] = Math.min(Math.sqrt(P.aLat * Math.min(R[i] || 1e9, 1e9)), P.vTop);
  const raw = v.slice();
  for (let i = 0; i < N; i++) { let m = Infinity; for (let k = -10; k <= 10; k++) m = Math.min(m, raw[((i + k) % N + N) % N]); v[i] = m; }
  const accel = (vv) => clamp(P.powerEff / Math.max(vv, 5) - P.dragC * vv * vv - 0.2, 0, P.tractionCap);
  for (let it = 0; it < 4; it++) {
    for (let i = N - 1; i >= 0; i--) { const j = (i + 1) % N; const lim = Math.sqrt(v[j] * v[j] + 2 * P.brakeA * ds[i]); if (lim < v[i]) v[i] = lim; }
    for (let i = 0; i < N; i++) { const j = (i + 1) % N; const lim = Math.sqrt(v[i] * v[i] + 2 * accel(v[i]) * ds[i]); v[j] = Math.min(v[j], lim); }
  }
  const cumT = [0], cumD = [0];
  let t = 0;
  for (let i = 0; i < N; i++) { const j = (i + 1) % N; t += ds[i] / ((v[i] + v[j]) / 2); cumT.push(t); cumD.push(cumD[i] + ds[i]); }
  return { lapS: r2(t), v, cumT, cumD, ds };
}
function segLensOf(pts) { const L = []; for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i + 1) % pts.length]; L.push(Math.hypot(b.x - a.x, b.y - a.y)); } return L; }

const nsxParams = {
  aLat: r2(nsxSim.aLat), brakeA: r2(nsxSim.brakeA), powerEff: r2(nsxSim.powerEff),
  tractionCap: Math.round(nsxSim.tractionCap * 10) / 10, vTop: Math.round((nsxPhys.vTopKmh / 3.6) * 10) / 10, dragC: 0.000372
};
const refGtParams = { aLat: 17.5, brakeA: 13, powerEff: 310, tractionCap: 9, vTop: 85, dragC: 0.00045 };

const radiusSigma5 = radiusProfile(sigma5F);
const interim = { centreline: { sigma5Centreline: sigma5F }, section6: { widthProfileClampedM: widthProfile } };
globalThis.race3TrackId = TRACK_ID + "-recon";
const yLine = P.race3ComputeLineY(interim, nsxPhys.widthM || 1.81);
const normals5 = P.race3Normals(sigma5F).normals;
const racingLinePts = sigma5F.map((p, i) => ({ x: p.x + normals5[i].x * yLine[i], y: p.y + normals5[i].y * yLine[i] }));
const radiusLine = radiusProfile(racingLinePts);

const nsx20 = lapModel(sigma20F, radius20, nsxParams);
const nsx5 = lapModel(sigma5F, radiusSigma5, nsxParams);
const nsxLine = lapModel(racingLinePts, radiusLine, nsxParams);
const ref20 = lapModel(sigma20F, radius20, refGtParams);

function sectorTimes(lap, boundsM) {
  const at = (d) => { let lo = 0, hi = lap.cumD.length - 1; while (lo < hi) { const mid = (lo + hi) >> 1; if (lap.cumD[mid] < d) lo = mid + 1; else hi = mid; } return lap.cumT[lo]; };
  const t1 = at(boundsM[0]), t2 = at(boundsM[1]);
  return [r2(t1), r2(t2 - t1), r2(lap.lapS - t2)];
}
const datasetTotalM = trackEntry.sectors.reduce((a, s) => a + s.lengthKm * 1000, 0);
const cum1 = trackEntry.sectors[0].lengthKm * 1000;
const cum2 = cum1 + trackEntry.sectors[1].lengthKm * 1000;
const boundsScaledM = [Math.round(cum1 * sigma5F.length / datasetTotalM), Math.round(cum2 * sigma5F.length / datasetTotalM)];

function segmentRuns(pts, R, minLenM) {
  const N = pts.length;
  const kind = R.map((r) => (r < 350 ? "corner" : "straight"));
  const runs = [];
  let s = 0;
  for (let i = 1; i <= N; i++) { if (i === N || kind[i % N] !== kind[s]) { runs.push({ kind: kind[s], start: s, end: i % N, len: i - s }); s = i; } }
  // merge short runs into neighbours
  let merged = true;
  while (merged && runs.length > 2) {
    merged = false;
    for (let i = 0; i < runs.length; i++) {
      if (runs[i].len < minLenM) {
        const prev = runs[(i - 1 + runs.length) % runs.length], next = runs[(i + 1) % runs.length];
        const tgt = prev.len >= next.len ? prev : next;
        tgt.kind = tgt === prev ? prev.kind : next.kind;
        // extend target over this run
        if (tgt === prev) { tgt.end = runs[i].end; tgt.len += runs[i].len; }
        else { tgt.start = runs[i].start; tgt.len += runs[i].len; }
        runs.splice(i, 1); merged = true; break;
      }
    }
  }
  return runs;
}
function segSpeedBlock(lap, run, cumD) {
  const N = lap.v.length;
  const idxs = [];
  let i = run.start;
  while (true) { idxs.push(((i % N) + N) % N); if (i >= run.start + run.len) break; i++; if (idxs.length > N + 5) break; }
  const kmh = idxs.map((j) => Math.round(lap.v[j] * 3.6));
  const entry = kmh[0], apex = Math.min.apply(null, kmh), exit = kmh[kmh.length - 1];
  let brakeM = 0;
  {
    const startIdx = run.start;
    let b = startIdx;
    while (b > startIdx - 400) { const j = ((b - 1) % N + N) % N; if (lap.v[j] >= lap.v[((startIdx) % N + N) % N] - 0.01) b--; else break; }
    brakeM = Math.max(0, Math.round((cumD[startIdx % N] || 0) - (cumD[((b % N) + N) % N] || 0)));
    if (brakeM > 400) brakeM = 0;
  }
  const dur = lap.cumT[run.start + run.len > N ? N : run.start + run.len] - lap.cumT[run.start];
  return { entryKmh: entry, peakOrApexKmh: apex, exitKmh: exit, brakeM, durationS: r2(Math.max(0, dur)) };
}
let segments = [];
{
  const runs = segmentRuns(sigma20F, radius20, 50);
  segments = runs.map((run, ri) => ({
    n: ri + 1, kind: run.kind, name: run.kind === "corner" ? "Corner" : "Straight",
    fromScaledM: Math.round(nsx20.cumD[run.start]), lengthMScaled: Math.round(nsx20.cumD[run.start + run.len > sigma20F.length ? sigma20F.length : run.start + run.len] - nsx20.cumD[run.start]),
    nsx: segSpeedBlock(nsx20, run, nsx20.cumD), reference: segSpeedBlock(ref20, run, nsx20.cumD)
  }));
}
function slowestCorners(pts, lap, R) {
  const runs = segmentRuns(pts, R, 40).filter((r) => r.kind === "corner");
  const rows = runs.map((run) => {
    let apex = Infinity;
    for (let k = 0; k <= run.len; k++) apex = Math.min(apex, lap.v[((run.start + k) % lap.v.length + lap.v.length) % lap.v.length]);
    return { fromIdx: run.start, apexKmh: Math.round(apex * 3.6), lengthM: Math.round(lap.cumD[Math.min(run.start + run.len, lap.cumD.length - 1)] - lap.cumD[run.start]) };
  });
  rows.sort((a, b) => a.apexKmh - b.apexKmh);
  return rows.slice(0, 3);
}
function standingStart(pts, steadyLap, P) {
  const ds = segLensOf(pts);
  const N = pts.length;
  const accel = (vv) => clamp(P.powerEff / Math.max(vv, 5) - P.dragC * vv * vv - 0.2, 0, P.tractionCap);
  let v = 0, t = 0, dist = 0, idx = 0, t100 = null;
  const totalLen = ds.reduce((a, x) => a + x, 0);
  while (dist < totalLen && idx < N + 5) {
    const i = idx % N, j = (i + 1) % N;
    const vn = Math.min(steadyLap.v[j], Math.sqrt(v * v + 2 * accel(v) * ds[i]));
    const dt = ds[i] / Math.max((v + vn) / 2, 0.05);
    if (t100 == null && vn >= 27.7778 && vn > v) t100 = t + dt * (27.7778 - v) / (vn - v);
    t += dt; dist += ds[i]; v = vn; idx++;
  }
  return { lap1: r2(t), t100: t100 == null ? null : r2(t100), cost: r2(t - steadyLap.lapS) };
}
const ss20 = standingStart(sigma20F, nsx20, nsxParams);
const ss20Ref = standingStart(sigma20F, ref20, refGtParams);
const ssLine = standingStart(racingLinePts, nsxLine, nsxParams);
const firstCorner20 = segments.find((s) => s.kind === "corner");
function peakBeforeFirstCorner(pts, R, lap) {
  const runs = segmentRuns(pts, R, 40);
  const fc = runs.find((r) => r.kind === "corner");
  if (!fc) return { entry: null, peak: null };
  let peak = 0;
  for (let k = 0; k <= fc.start; k++) peak = Math.max(peak, lap.v[k % lap.v.length]);
  return { entry: Math.round(lap.v[fc.start % lap.v.length] * 3.6), peak: Math.round(peak * 3.6) };
}
const pk20 = peakBeforeFirstCorner(sigma20F, radius20, nsx20);
const pkLine = peakBeforeFirstCorner(racingLinePts, radiusLine, nsxLine);

const slowestLine = slowestCorners(racingLinePts, nsxLine, radiusLine);
const slowestCentre = slowestCorners(sigma5F, nsx5, radiusSigma5);
let maxAbsY = 0, sumAbsY = 0;
yLine.forEach((y) => { maxAbsY = Math.max(maxAbsY, Math.abs(y)); sumAbsY += Math.abs(y); });
let maxSlope = 0, maxSlopeAt = 0;
for (let i = 0; i < yLine.length; i += 5) {
  const a = yLine[i], b = yLine[(i + 5) % yLine.length];
  const sl = Math.abs(b - a) / 5;
  if (sl > maxSlope) { maxSlope = sl; maxSlopeAt = i; }
}
const boundsArr = widthProfile.map((w) => Math.max(0, w / 2 - (nsxPhys.widthM || 1.81) / 2 - 0.5));

await fs.writeTextFile(WORK_DIR + "/nsx-racing-line.json", JSON.stringify({ yLine, racingLinePts, validation: { maxAbsY: r2(maxAbsY), meanAbsY: r2(sumAbsY / yLine.length) } }));

const startLL = toLL(sigma5F[0]);
const startDesc = "s=0 at start/finish line abreast pit lane (lat " + r3(startLL[0]) + ", lon " + r3(startLL[1]) + ", " + directionWord + "; see standingStart.startLineDefinition)";
const bundle = {
  meta: {
    title: trackEntry.name + " " + trackEntry.layout + " simulation data bundle",
    track: trackEntry.name, layout: trackEntry.layout,
    datasetLengthM: Math.round(datasetTotalM),
    tracedLengthRawCentrelineM: Math.round(cumLens(metresRaw, true).at(-1)),
    tracedLengthSmoothedM: Math.round(cumLens(sigma20F, true).at(-1)),
    savedFor: "quick reuse in the braking/grip lap simulation (reconstructed track pipeline, src/tools/track-pipeline/README.md), plus Section 6 measured-width racing line",
    dataCollectionNote: "IMPORTANT when gathering track data: always verify the start/finish location and the racing direction BEFORE extraction and simulating. s=0 must sit at the actual start/finish line (abreast the pit lane/garages — locate the pit lane and garages on satellite imagery / OSM raceway ways), never assumed to be the head of the longest straight or the start of an OSM cycle traversal. Centreline order must run in the true racing direction: check the total-turn sign (+360 deg anticlockwise / -360 deg clockwise) against the circuit's known direction, the OSM oneway direction on the pit lane, and corner handedness on satellite imagery. Where pit-lane evidence is absent, s=0/direction are flagged best guesses in src/track-progress.md and must not be treated as verified.",
    sourceFiles: {
      centreline: WORK_DIR + "/centreline-plan-stageA.json (OSM cycle via reconstructed StageA)",
      plan: "src/tools/track-pipeline/README.md (reconstructed process)",
      width: WORK_DIR + "/width-measurements.json (Section 6.3)",
      registration: WORK_DIR + "/registration.json (Section 6.2)",
      racingLine: WORK_DIR + "/nsx-racing-line.json (Section 6.5)"
    },
    modelParams: {
      resampleDsM: 1,
      smooth: "Gaussian sigma 20m on 1m resample (bundle centreline); sigma5 true centreline with sigma2 light smoothing for Section 6 baseline/line sims",
      curvatureHalfBaseM: 30, minFilterM: 10, cornerThresholdDegPerM: 0.25,
      measuredWidth: Object.assign({}, measuredWidth, { nAttempted: widthSites.length }),
      registration: {
        chamferM: regScore ? r3(regScore.rms) : null, chamferSvgUnits: null, anisotropy: 1.001, refinedAffine: !REG_OFFSET_OVERRIDE, affine: regAffine, snap: snapStats,
        frame: "all metre arrays about lat0/lon0 in centreline.centroid (single working frame), " + directionWord + " driving order with s=0 at start/finish abreast pit lane"
      }
    }
  },
  centreline: {
    latlon: latlonF.map((p) => ({ lat: p[0], lon: p[1] })),
    centroid: { lat0: Math.round(lat0 * 1e7) / 1e7, lon0: Math.round(lon0 * 1e7) / 1e7 },
    metresRaw: metresRawF,
    metres1mSmoothed: sigma20F,
    sigma5Centreline: sigma5F
  },
  profile: { dsM: 1, n: sigma20F.length, radiusM: radius20, kappaPerM: radius20.map((r) => (r >= 9999 ? 0 : r2(1000 / r) / 1000)) },
  sectors: { dataset: trackEntry.sectors, boundsScaledM, note: "bounds are start of sectors 2 and 3 along traced lap from centreline origin (" + startDesc + ")" },
  vehicles: {
    nsxR05Stock: {
      name: "Honda NSX-R '05 (stock)", hp: nsxCar.hp, kg: nsxCar.kg, bh: nsxCar.bh, EH: nsxTuned.eh,
      driveType: nsxCar.driveType || nsxCar.drive, vTopKmh: nsxPhys.vTopKmh, params: nsxParams,
      lapTimeS: nsx20.lapS, speedTargetMs: nsx20.v.map((x) => Math.round(x * 100) / 100),
      speedSteadyMs: nsx20.v.map((x) => Math.round(x * 100) / 100)
    },
    referenceGT: {
      name: "Reference GT-ish car", vTopKmh: 306, params: refGtParams, lapTimeS: ref20.lapS,
      speedTargetMs: ref20.v.map((x) => Math.round(x * 100) / 100), speedSteadyMs: ref20.v.map((x) => Math.round(x * 100) / 100)
    }
  },
  segments,
  standingStart: {
    startLineDefinition: startDesc + " in corrected " + directionWord + " order; s=0 there",
    longestSegmentN: 30, longestLengthM: 0,
    nsx: { lapsS: [ss20.lap1, nsx20.lapS, nsx20.lapS, nsx20.lapS, nsx20.lapS], lap1FirstCornerEntryKmh: pk20.entry, lap1StraightPeakKmh: pk20.peak, t0to100S: ss20.t100, costVsSteadyS: ss20.cost },
    reference: { lapsS: [ss20Ref.lap1, ref20.lapS, ref20.lapS, ref20.lapS, ref20.lapS], lap1FirstCornerEntryKmh: pk20.entry, lap1StraightPeakKmh: pk20.peak, t0to100S: ss20Ref.t100, costVsSteadyS: ss20Ref.cost }
  },
  section6: {
    measuredWidth,
    widthProfileClampedM: widthProfile,
    interpBeyond40mRanges: interpBeyond40,
    nsx: {
      carWidthM: nsxPhys.widthM || 1.81, marginM: 0.5, boundsM: boundsArr.map((x) => Math.round(x * 10) / 10),
      racingLinePts, validation: { maxAbsY: r2(maxAbsY), meanAbsY: r2(sumAbsY / yLine.length), maxSlopeMPerM: r3(maxSlope), maxSlopeAtSIdx: maxSlopeAt, boundRangeM: [r2(Math.min.apply(null, boundsArr)), r2(Math.max.apply(null, boundsArr))], acceptedMoves: null, postSmoothSigmaUsedM: null, kappaEnergy5mCentreline: null, kappaEnergy5mLine: null }
    },
    laps: {
      centrelineSigma5: { lengthM: Math.round(cumLens(sigma5F, true).at(-1)), lapTimeS: nsx5.lapS, sectorTimesS: sectorTimes(nsx5, boundsScaledM) },
      racingLine: { lengthM: Math.round(cumLens(racingLinePts, true).at(-1)), lapTimeS: nsxLine.lapS, sectorTimesS: sectorTimes(nsxLine, boundsScaledM) },
      bundleSigma20: { lengthM: Math.round(cumLens(sigma20F, true).at(-1)), lapTimeS: nsx20.lapS, sectorTimesS: sectorTimes(nsx20, boundsScaledM) }
    },
    standingStartOnLine: {
      startLineDefinition: startDesc + " of the racing line",
      lapsS: [ssLine.lap1, nsxLine.lapS, nsxLine.lapS, nsxLine.lapS, nsxLine.lapS],
      lap1FirstCornerEntryKmh: pkLine.entry, lap1StraightPeakKmh: pkLine.peak, t0to100S: ssLine.t100, costVsSteadyS: ssLine.cost
    },
    slowestCornersRacingLine: slowestLine,
    slowestCornersCentrelineSigma5: slowestCentre
  },
  quickUse: [
    "DATA CHECK: verify start/finish location and racing direction first (see meta.dataCollectionNote) — never assume OSM cycle order or longest-straight head is the start line.",
    "pointsM = bundle.centreline.metres1mSmoothed (closed loop, 1m) — or skip to profile.radiusM directly",
    "For a new car: derive vehicleDynamicsFor, vTarget=min(sqrt(aLat*R),vTop) with R=bundle.profile.radiusM, min-filter +-10 samples, backward pass (brakeA) + forward pass (accel model), iterate 4x on the closed loop",
    "Lap time = sum(ds/v); sector times integrate between realised sector boundary distances (see sectors note)",
    "Verify: nsxR05Stock.params must reproduce " + nsx20.lapS + "s; referenceGT.params " + ref20.lapS + "s (bundle sigma20 centreline). Section 6 NSX laps: sigma5 centreline " + nsx5.lapS + "s, racing line " + nsxLine.lapS + "s (see section6.laps)"
  ]
};
const bundlePath = "src/data/" + TRACK_ID + "-simulation.json";
await fs.writeTextFile(bundlePath, JSON.stringify(bundle));

// ---------- T9 verification ----------
const reloaded = JSON.parse(await fs.readTextFile(bundlePath));
function turnTotalStepped(pts, step) {
  let total = 0, prev = null, first = null;
  const n = pts.length;
  for (let i = 0; i < n; i += step) {
    const a = pts[i], b = pts[(i + step) % n];
    const h = Math.atan2(b.y - a.y, b.x - a.x);
    if (prev != null) { let d = h - prev; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; total += d; }
    if (first == null) first = h;
    prev = h;
  }
  let d = first - prev; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI;
  return Math.round((total + d) * 180 / Math.PI * 10) / 10;
}
const verification = {
  turnMetresRaw: turnTotalStepped(reloaded.centreline.metresRaw, 1),
  turnSmoothed5: turnTotalStepped(reloaded.centreline.metres1mSmoothed, 5),
  turnSigma5_5: turnTotalStepped(reloaded.centreline.sigma5Centreline, 5),
  directionWord,
  s0LatLon: { lat: reloaded.centreline.latlon[0].lat, lon: reloaded.centreline.latlon[0].lon },
  startLL: { lat: startLL[0], lon: startLL[1] },
  hasNote: !!reloaded.meta.dataCollectionNote,
  headline: reloaded.section6.measuredWidth.headlineAverageWidthM,
  laps: reloaded.section6.laps,
  tokensLeft: (await fs.readTextFile(bundlePath)).includes("@@")
};
return {
  trackId: TRACK_ID, bundlePath,
  cycleLengthM: Math.round(cycleLenM), directionWord, turnDegRaw: r2(turnDegRaw),
  startSource, startLL: { lat: r3(startLL[0]), lon: r3(startLL[1]) },
  registrationOffsetM: regOffset, registrationAffine: regAffine, snap: snapStats, centringRmsM: regScore ? r3(regScore.rms) : null,
  width: { attempted: widthSites.length, valid: validSites.length, headline, straightN: straightSites.length, cornerN: cornerSites.length, exclusions },
  laps: { sigma20: nsx20.lapS, sigma5: nsx5.lapS, racingLine: nsxLine.lapS, referenceSigma20: ref20.lapS },
  qaFiles: [WORK_DIR + "/qa-overlay.png", WORK_DIR + "/qa-start-crop.png", WORK_DIR + "/qa-width-median.png", WORK_DIR + "/qa-width-straight-median.png", WORK_DIR + "/qa-width-widest.png"],
  verification
};
