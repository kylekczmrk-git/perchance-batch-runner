// RT3 track scale-up orchestrator for GitHub Actions (Node 20 ESM).
// Runs T1-T9 pipeline (with Q4 classifier trials), Make3D, HuggingFace VLM photo
// evidence/classification/QA, output audits and manifest updates in one batch.
// All paths are relative to the batch-repo root; see README.md for the output map.
import { spawnSync } from "node:child_process";
import dns from "node:dns";
import { promises as fsp } from "node:fs";
import path from "node:path";
import sharp from "sharp";
// GitHub runners can resolve external hosts to IPv6 first; Node's undici does not
// fall back to IPv4 the way Chromium does, producing generic "fetch failed".
dns.setDefaultResultOrder("ipv4first");

const ROOT = process.cwd();
const CFG = {
  scope: process.env.SCOPE || "all",
  tracks: (process.env.TRACKS || "").split(",").map(s => s.trim()).filter(Boolean),
  chunkSize: Math.max(1, Number(process.env.CHUNK_SIZE || 20)),
  maxMinutes: Math.max(5, Number(process.env.MAX_MINUTES || 300)),
  useVlm: String(process.env.USE_VLM) !== "false" && !!process.env.HF_TOKEN,
  hfModel: process.env.HF_MODEL || "Qwen/Qwen2.5-VL-7B-Instruct",
  maxTrials: Math.max(0, Number(process.env.MAX_TRIALS || 2)),
  dryRun: String(process.env.DRY_RUN) === "true",
  runId: process.env.GITHUB_RUN_ID || "local",
  hfToken: process.env.HF_TOKEN || "",
};
const START = Date.now();
const DEFERRED = new Set(["santa-pod-raceway", "crail-raceway", "melbourne-raceway"]);
const UA = "RT3-ScaleUp/1.0 (perchance-batch-runner)";
const DEFAULT_CLASSIFIER = { greenMax: 13, brightMin: 30, brightMax: 150, warmMax: 9999, satMax: 9999 };
const TRIAL_LADDER = [
  { greenMax: 18, brightMin: 18, brightMax: 140, warmMax: 9999, satMax: 9999 },
  { greenMax: 13, brightMin: 30, brightMax: 150, warmMax: 9999, satMax: 20 },
  { greenMax: 13, brightMin: 30, brightMax: 115, warmMax: 9999, satMax: 9999 },
  { greenMax: 11, brightMin: 25, brightMax: 160, warmMax: 9999, satMax: 9999 },
];
const MAKE3D_KINDS = ["buildings", "terrain", "trackside", "trees"];

const P = (...a) => path.join(ROOT, ...a);
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);
const elapsedMin = () => (Date.now() - START) / 60000;
const exists = async p => { try { await fsp.access(P(p)); return true; } catch { return false; } };
const readJson = async p => JSON.parse(await fsp.readFile(P(p), "utf8"));
const writeJson = async (p, o) => { await fsp.mkdir(path.dirname(P(p)), { recursive: true }); await fsp.writeFile(P(p), JSON.stringify(o, null, 2)); };
const writeText = async (p, s) => { await fsp.mkdir(path.dirname(P(p)), { recursive: true }); await fsp.writeFile(P(p), s); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function runNode(script, trackId, logPath) {
  const r = spawnSync(process.execPath, [P("scripts", script)], {
    cwd: ROOT, env: { ...process.env, TRACK_ID: trackId }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  const text = `=== ${script} TRACK_ID=${trackId} exit=${r.status} ===\n${r.stdout || ""}\n${r.stderr || ""}\n`;
  fsp.mkdir(path.dirname(P(logPath)), { recursive: true }).then(() => fsp.writeFile(P(logPath), text));
  if (r.status !== 0) log(`  ${script} FAILED (exit ${r.status}); log: ${logPath}`);
  return r.status === 0;
}

const causeStr = e => `${e?.message || e}${e?.cause ? ` (cause: ${e.cause.code || e.cause.message || e.cause})` : ""}`;
async function fetchRetry(url, opts = {}, attempts = 3) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try {
      const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(30000), headers: { "User-Agent": UA, ...(opts.headers || {}) } });
      if (r.status === 429 || r.status >= 500) { last = new Error(`${url} -> ${r.status}`); await sleep(2000 * (i + 1)); continue; }
      return r;
    } catch (e) { last = new Error(causeStr(e)); await sleep(2000 * (i + 1)); }
  }
  throw last;
}
async function fetchJson(url, opts = {}) {
  const r = await fetchRetry(url, opts);
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.json();
}

// ---------- Selection ----------
async function loadRoster() {
  const txt = await fsp.readFile(P("shared", "tracks-data.js"), "utf8");
  return JSON.parse(txt.match(/const TRACKS_DATA = (\[[\s\S]*\]);/)[1]);
}
async function loadManifest() {
  return await exists("manifest.json") ? readJson("manifest.json") : { generated: "", note: "", tracks: [] };
}
async function dataKinds(id) {
  const out = [];
  if (await bundleFile(id)) out.push("simulation");
  for (const k of MAKE3D_KINDS) if (await exists(`data/${id}-${k}.json`)) out.push(k);
  return out;
}
async function bundleFile(id) {
  for (const p of [`data/${id}-simulation.json`, `make3d-inputs/${id}/${id}-simulation.json`]) {
    if (await exists(p)) return p;
  }
  return null;
}
async function qaStatus(id) {
  if (!await exists(`scaleup-reports/${id}/qa.json`)) return null;
  try { return (await readJson(`scaleup-reports/${id}/qa.json`)).status; } catch { return null; }
}
async function blockedTrackIds() {
  const out = new Set();
  if (!await exists("scaleup-reports")) return out;
  for (const f of await fsp.readdir(P("scaleup-reports"))) {
    if (!/^summary-.*\.json$/.test(f)) continue;
    try {
      const j = await readJson(`scaleup-reports/${f}`);
      for (const r of j.results || []) if (r.status === "blocked") out.add(r.trackId);
    } catch {}
  }
  return out;
}
async function selectTracks(roster) {
  const chosen = [];
  const blocked = await blockedTrackIds();
  for (const t of roster) {
    if (DEFERRED.has(t.id)) continue;
    const kinds = await dataKinds(t.id);
    const hasBundle = kinds.includes("simulation");
    const has3d = MAKE3D_KINDS.every(k => kinds.includes(k));
    const qa = await qaStatus(t.id);
    let eligible = false;
    if (CFG.scope === "unbuilt") eligible = !hasBundle && qa !== "blocked" && !blocked.has(t.id);
    else if (CFG.scope === "missing-3d") eligible = hasBundle && !has3d;
    else if (CFG.scope === "photo-qa") eligible = has3d;
    else if (CFG.scope === "single") eligible = true;
    else eligible = true; // all
    const forced = CFG.tracks.length > 0;
    if (forced) eligible = CFG.tracks.includes(t.id);
    if (eligible && (forced || (qa !== "pass" && qa !== "pass-generic"))) chosen.push({ ...t, kinds });
  }
  log(`Selected ${chosen.length} candidate track(s) for scope=${CFG.scope}`);
  return chosen.slice(0, CFG.chunkSize);
}

// ---------- Auto config / centre lookup ----------
async function lookupCentre(track) {
  // Wikidata SPARQL by label + country, fall back to Nominatim by name.
  const q = `SELECT ?coord WHERE { ?item rdfs:label "${track.name.replace(/"/g, "")}"@en ; wdt:P625 ?coord . } LIMIT 3`;
  try {
    const url = "https://query.wikidata.org/sparql?format=json&query=" + encodeURIComponent(q);
    const j = await fetchJson(url, { headers: { Accept: "application/sparql-results+json" } });
    const wkt = j?.results?.bindings?.[0]?.coord?.value;
    const m = wkt && wkt.match(/Point\(([-\d.]+) ([-\d.]+)\)/);
    if (m) return { lat: Number(m[2]), lon: Number(m[1]), source: "wikidata" };
  } catch (e) { log(`  Wikidata lookup failed for ${track.id}: ${causeStr(e)}`); }
  try {
    const url = "https://nominatim.openstreetmap.org/search?format=json&limit=1&q=" + encodeURIComponent(`${track.name}, ${track.country}`);
    const j = await fetchJson(url);
    if (j?.[0]) return { lat: Number(j[0].lat), lon: Number(j[0].lon), source: "nominatim" };
  } catch (e) { log(`  Nominatim lookup failed for ${track.id}: ${causeStr(e)}`); }
  return null;
}
async function ensureConfig(track) {
  const id = track.id;
  for (const dir of ["pipeline-inputs", "scaleup-inputs"]) {
    if (await exists(`${dir}/${id}/config.json`)) {
      const c = await readJson(`${dir}/${id}/config.json`);
      if (c.centre) return c;
    }
  }
  const centre = await lookupCentre(track);
  if (!centre) return null;
  const cfg = {
    trackId: id, centre: { lat: centre.lat, lon: centre.lon }, tileZ: 17, refetchOsm: true,
    classifier: { ...DEFAULT_CLASSIFIER }, regOffset: null, regAnchors: [[0, 0]],
    streetVias: [], streetManual: [], streetBbox: [], streetStartS: 0,
    notes: `Auto-generated by scale-up.mjs (centre from ${centre.source}); review QA crops before treating as final.`,
  };
  await writeJson(`scaleup-inputs/${id}/config.json`, cfg);
  await writeJson(`pipeline-inputs/${id}/config.json`, cfg);
  return cfg;
}

// ---------- Numeric QA gates ----------
function turnTotal(arr) {
  let s = 0;
  const n = arr.length;
  for (let i = 0; i < n; i++) {
    const a = arr[(i - 1 + n) % n], p = arr[i], b = arr[(i + 1) % n];
    const ux = p.x - a.x, uy = p.y - a.y, vx = b.x - p.x, vy = b.y - p.y;
    s += Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  }
  return s * 180 / Math.PI;
}
function pathLength(arr) {
  let s = 0;
  for (let i = 0; i < arr.length; i++) {
    const a = arr[i], b = arr[(i + 1) % arr.length];
    s += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return s;
}
function numericGates(bundle) {
  const reasons = [], warnings = [], metrics = {};
  const C = bundle.centreline;
  const w = bundle.section6?.measuredWidth || {};
  const headline = w.headlineAverageWidthM;
  metrics.headlineWidthM = headline;
  metrics.validSites = w.nAttempted - Object.values(w.exclusions || {}).reduce((a, b) => a + b, 0);
  metrics.nAttempted = w.nAttempted || 0;
  // Stage C excludes widths <6 m and >32 m and clamps the profile to [11,18] m;
  // a genuine narrow circuit can have a straight median below 10 m. Only block
  // outside [6,18] (the documented QA gate is <=18), warn on 6..10.
  if (!(headline >= 6 && headline <= 18)) reasons.push(`headline width ${headline} outside 6..18 m`);
  else if (headline < 10) warnings.push(`narrow straight median ${headline} m (plausible for tight circuits)`);
  if (metrics.validSites < 10) reasons.push(`too few valid width sites (${metrics.validSites}/${metrics.nAttempted})`);
  else if (metrics.validSites < metrics.nAttempted * 0.35) warnings.push(`low valid-site fraction (${metrics.validSites}/${metrics.nAttempted})`);
  for (const [name, arr] of [["metresRaw", C.metresRaw], ["sigma20", C.metres1mSmoothed], ["sigma5", C.sigma5Centreline]]) {
    const t = Math.round(Math.abs(turnTotal(arr)));
    metrics[`turn_${name}`] = t;
    if (Math.abs(t - 360) > 8) reasons.push(`${name} turn total ${t} deg != 360`);
  }
  const l5 = pathLength(C.sigma5Centreline), l20 = pathLength(C.metres1mSmoothed);
  metrics.lenRatio = Number((l5 / (l20 || 1)).toFixed(4));
  if (metrics.lenRatio < 0.98 || metrics.lenRatio > 1.035) reasons.push(`sigma5/sigma20 length ratio ${metrics.lenRatio}`);
  else if (metrics.lenRatio > 1.02) warnings.push(`mild sigma5 wiggle inflation (${metrics.lenRatio})`);
  const laps = bundle.section6?.laps || {};
  metrics.laps = { racing: laps.racingLine?.lapTimeS, sigma20: laps.bundleSigma20?.lapTimeS, sigma5: laps.centrelineSigma5?.lapTimeS };
  if (metrics.laps.racing && metrics.laps.sigma5 && metrics.laps.racing > metrics.laps.sigma20 * 1.02) reasons.push("racing line slower than sigma20");
  return { pass: reasons.length === 0, reasons, warnings, metrics, score: reasons.length === 0 ? 100 - Math.abs(headline - 14) * 4 : -reasons.length * 10 };
}

// ---------- Visual evidence (Commons + Esri + VLM) ----------
async function download(ref, outPath) {
  const r = await fetchRetry(ref);
  if (!r.ok) throw new Error(`${ref} -> ${r.status}`);
  await fsp.mkdir(path.dirname(P(outPath)), { recursive: true });
  await fsp.writeFile(P(outPath), Buffer.from(await r.arrayBuffer()));
}
async function commonsPhotos(track, dir) {
  // Reuse already-downloaded photos so a later rerun cannot lose evidence to a flaky API.
  if (await exists(`${dir}/refs.json`)) {
    try {
      const cached = await readJson(`${dir}/refs.json`);
      if (cached.length && await exists(cached[0].path)) {
        log(`  reusing ${cached.length} cached Commons photos`);
        return cached;
      }
    } catch {}
  }
  const queries = [
    `${track.name} circuit racing track`,
    `${track.name} circuit`,
    `incategory:"${track.name}"`,
    `${track.name} raceway`,
  ];
  const seen = new Set(), files = [];
  let i = 0;
  for (const q of queries) {
    if (files.length >= 6) break;
    const url = "https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=" +
      encodeURIComponent(q) + "&gsrnamespace=6&gsrlimit=10&prop=imageinfo&iiprop=url|size&iiurlwidth=640&format=json";
    let j;
    try { j = await fetchJson(url); } catch (e) { log(`  Commons search failed (${q}): ${causeStr(e)}`); continue; }
    const pages = Object.values(j?.query?.pages || {})
      .filter(p => /\.(jpe?g|png)$/i.test(p.title || "") && !/map|logo|diagram|plan|symbol|flag/i.test(p.title || ""))
      .sort((a, b) => (a.index || 99) - (b.index || 99));
    for (const p of pages) {
      if (seen.has(p.title)) continue;
      seen.add(p.title);
      const thumb = p.imageinfo?.[0]?.thumburl;
      if (!thumb) continue;
      const out = `${dir}/ref-${i}.jpg`;
      try { await download(thumb, out); files.push({ path: out, title: p.title, url: p.imageinfo[0].descriptionurl }); }
      catch (e) { log(`  photo download skipped: ${causeStr(e)}`); }
      if (++i >= 6) break;
    }
  }
  await writeJson(`${dir}/refs.json`, files);
  return files;
}
function mercatorTile(lat, lon, z) {
  const n = 2 ** z, x = Math.floor((lon + 180) / 360 * n);
  const la = lat * Math.PI / 180;
  const y = Math.floor((1 - Math.log(Math.tan(la) + 1 / Math.cos(la)) / Math.PI) / 2 * n);
  return { x, y };
}
async function esriCrop(centre, dir, z = 19) {
  const c = mercatorTile(centre.lat, centre.lon, z);
  const tiles = [];
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const x = c.x + dx, y = c.y + dy;
    const out = `${dir}/sat-z${z}-${x}-${y}.jpg`;
    try {
      await download(`https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`, out);
      tiles.push(out);
    } catch (e) { log(`  Esri tile skipped: ${causeStr(e)}`); }
  }
  if (!tiles.length) return null;
  const size = 256, cols = 3, rows = 3;
  const comps = [];
  for (let k = 0; k < tiles.length; k++) {
    comps.push({ input: P(tiles[k]), left: (k % cols) * size, top: Math.floor(k / cols) * size });
  }
  const out = `${dir}/sat-contact.png`;
  await sharp({ create: { width: cols * size, height: rows * size, channels: 3, background: "#222" } })
    .composite(comps).png().toFile(P(out));
  return out;
}
async function contactSheet(files, outPath, cols = 3, cell = 320) {
  if (!files.length) return null;
  const rows = Math.ceil(files.length / cols);
  const comps = [];
  for (let k = 0; k < files.length; k++) {
    const buf = await sharp(P(files[k])).resize(cell, cell, { fit: "cover" }).png().toBuffer();
    comps.push({ input: buf, left: (k % cols) * cell, top: Math.floor(k / cols) * cell });
  }
  await sharp({ create: { width: cols * cell, height: rows * cell, channels: 3, background: "#222" } })
    .composite(comps).png().toFile(P(outPath));
  return outPath;
}
const MODEL_CANDIDATES = [
  "Qwen/Qwen3-VL-8B-Instruct",
  "google/gemma-3-4b-it",
  "google/gemma-3-12b-it",
  "Qwen/Qwen3-VL-30B-A3B-Instruct",
  "Qwen/Qwen2.5-VL-72B-Instruct",
  "google/gemma-3-27b-it",
  "Qwen/Qwen2.5-VL-7B-Instruct",
  "meta-llama/Llama-3.2-11B-Vision-Instruct",
];
let activeModels = [];
async function initVlmModels() {
  const list = [...new Set([CFG.hfModel, ...MODEL_CANDIDATES])];
  try {
    const r = await fetchRetry("https://router.huggingface.co/v1/models", {
      headers: { Authorization: `Bearer ${CFG.hfToken}` },
    }, 2);
    const j = await r.json();
    const vision = new Set((j.data || [])
      .filter(m => m.architecture?.input_modalities?.includes("image") && m.providers?.some(p => p.status === "live"))
      .map(m => m.id));
    log(`HF router: ${vision.size} live vision models`);
    activeModels = list.filter(id => vision.has(id));
    if (!vision.has(CFG.hfModel)) log(`Requested model ${CFG.hfModel} unavailable on router; trying ${activeModels.slice(0, 3).join(", ")}`);
  } catch (e) { log(`HF model probe failed: ${causeStr(e)}`); activeModels = list; }
  if (!activeModels.length) activeModels = [CFG.hfModel];
}
async function vlmAsk(prompt, imagePath) {
  const b64 = (await fsp.readFile(P(imagePath))).toString("base64");
  const mime = /\.png$/i.test(imagePath) ? "image/png" : "image/jpeg";
  const url = "https://router.huggingface.co/v1/chat/completions";
  for (let attempt = 0; attempt < 10; attempt++) {
    const model = activeModels[attempt % activeModels.length];
    try {
      const r = await fetchRetry(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${CFG.hfToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model, temperature: 0.1, max_tokens: 1200,
          messages: [{ role: "user", content: [
            { type: "text", text: prompt },
            { type: "image_url", image_url: { url: `data:${mime};base64,${b64}` } },
          ]}],
        }),
      }, 2);
      if (r.status === 503 || r.status === 429) { await sleep(5000 * (attempt + 1)); continue; }
      if (!r.ok) {
        const body = (await r.text()).slice(0, 300);
        if (r.status === 400 && /not supported|model_not_supported/i.test(body)) {
          log(`  VLM model ${model} not enabled; rotating`);
          continue;
        }
        throw new Error(`HF ${r.status}: ${body}`);
      }
      const j = await r.json();
      const txt = j.choices?.[0]?.message?.content || "";
      const m = txt.match(/\{[\s\S]*\}/);
      if (m) return JSON.parse(m[0]);
      return { raw: txt };
    } catch (e) {
      log(`  VLM attempt ${attempt + 1} (${model}) failed: ${causeStr(e)}`);
      if (attempt === 9) return null;
      await sleep(3000 * (attempt + 1));
    }
  }
  return null;
}
async function vlmQaCrops(id, bundle) {
  const qa = `scaleup-reports/${id}/vlm-qa.json`;
  if (!CFG.useVlm) return { pass: true, source: "numeric-only" };
  const files = ["qa-width-straight-median.png", "qa-overlay.png"].map(f => `pipeline-work/${id}/${f}`);
  for (const f of files) if (!await exists(f)) return { pass: true, source: "missing-crops" };
  const verdicts = [];
  for (const f of files) {
    const prompt = f.includes("width")
      ? "This is an aerial race-circuit QA crop with a coloured width tick line across the track. " +
        "Answer strictly as JSON: {\"tick_on_tarmac\": true/false, \"confidence\": 0..1, \"note\": \"short\"}. " +
        "Is the tick centred across the paved racing surface, not on grass, verge, or apron?"
      : "This is an aerial race-circuit QA image with a centreline overlay drawn over the track. " +
        "Answer strictly as JSON: {\"overlay_tracks_ribbon\": true/false, \"confidence\": 0..1, \"note\": \"short\"}. " +
        "Does the overlay follow the paved track everywhere, including corner exits, with no folds or off-track excursions?";
    const v = await vlmAsk(prompt, f);
    if (v) verdicts.push({ file: f, ...v });
  }
  const pass = verdicts.length === files.length && verdicts.every(v =>
    (v.tick_on_tarmac === true || v.overlay_tracks_ribbon === true) && (v.confidence ?? 0) >= 0.6);
  const out = { pass, source: "vlm", model: activeModels[0] || CFG.hfModel, verdicts };
  await writeJson(qa, out);
  return out;
}
async function vlmClassifyTrack(track, centre, dir) {
  if (!CFG.useVlm) return null;
  const photos = await commonsPhotos(track, dir);
  const sheet = await contactSheet(photos.map(p => p.path), `${dir}/contact-photos.png`);
  const sat = await esriCrop(centre, dir);
  const out = { model: activeModels[0] || CFG.hfModel, photos: photos.map(p => ({ title: p.title, url: p.url })), sheet, sat };
  if (sheet) {
    const prompt = "These are exterior photographs of a motorsport circuit. Identify architectural archetypes " +
      "visible in the pit/paddock area. Answer strictly as JSON: " +
      "{\"archetypes\": [\"pitgarage\",\"paddock\",\"house\",\"barn\",\"grandstand\"], " +
      "\"roof_types\": {\"pitgarage\":\"flat|pitched\",\"house\":\"flat|pitched\",\"barn\":\"flat|pitched\"}, " +
      "\"pit_side\": \"left|right|unknown\", \"specials\": [\"gantry\",\"armco\",\"tyre_wall\",\"fence\",\"hoarding\"], " +
      "\"confidence\": 0..1, \"note\": \"short\"}. Only include archetypes/specials you actually see.";
    out.photoVlm = await vlmAsk(prompt, sheet);
  }
  if (sat) {
    const prompt = "This is a 3x3 satellite tile contact sheet centred on a motorsport circuit. " +
      "Answer strictly as JSON: {\"has_pit_strip\": true/false, \"pit_strip_long_sheds\": 0..20, " +
      "\"paddock_blocks\": 0..10, \"surrounding\": \"woodland|farmland|urban|desert|mixed\", " +
      "\"confidence\": 0..1, \"note\": \"short\"}.";
    out.satVlm = await vlmAsk(prompt, sat);
  }
  await writeJson(`${dir}/vlm.json`, out);
  return out;
}

// ---------- Output audits ----------
function minTrackClearance(buildings, bundle) {
  const C = bundle.centreline.sigma5Centreline, W = bundle.section6.widthProfileClampedM;
  const pts = [];
  for (let i = 0; i < C.length; i += 5) pts.push({ x: C[i].x, y: C[i].y, hw: (W[i] || 12) / 2 });
  const dist = (x, y, p) => Math.hypot(x - p.x, y - p.y) - p.hw;
  let min = 1e9;
  for (const b of buildings) for (const [x, y] of (b.poly || [])) {
    for (const p of pts) min = Math.min(min, dist(x, y, p));
  }
  return Math.round(min * 100) / 100;
}
async function auditOutputs(id, bundle) {
  const res = { trackId: id, checks: {} };
  for (const k of MAKE3D_KINDS) {
    if (!await exists(`data/${id}-${k}.json`)) { res.status = "failed"; res.reason = `missing ${k}`; return res; }
    res.checks[k] = await readJson(`data/${id}-${k}.json`);
  }
  const b = res.checks.buildings, t = res.checks.terrain, p = res.checks.trackside, tr = res.checks.trees;
  const buildCount = (b.buildings || []).length, propCount = (p.props || []).length, treeCount = (tr.trees || []).length;
  const clearance = buildCount ? minTrackClearance(b.buildings, bundle) : null;
  res.metrics = { buildCount, propCount, treeCount, clearanceM: clearance, gantries: (p.gantries || []).length };
  const problems = [];
  if (clearance !== null && clearance < 2) problems.push(`building clearance ${clearance} m < 2 m`);
  if (t.profile?.length && t.profile.length !== bundle.centreline.sigma5Centreline.length) problems.push("terrain profile length mismatch");
  if (treeCount === 0) problems.push("no trees generated");
  res.status = problems.length ? "needs-review" : "pass";
  res.problems = problems;
  return res;
}

// ---------- Stage runner ----------
async function processTrack(track) {
  const id = track.id, dir = `scaleup-reports/${id}`;
  log(`=== ${id} (${track.name}) ===`);
  const result = { trackId: id, name: track.name, startedAt: new Date().toISOString(), stages: [] };
  try {
    const hadDataBundle = await exists(`data/${id}-simulation.json`);
    const bf = await bundleFile(id);
    let bundle = bf ? await readJson(bf) : null;
    const cfg = await ensureConfig(track);
    if (!cfg && !bundle) throw new Error("no centre found and no bundle exists");

    if (!bundle) {
      const trials = [];
        let best = null;
        const candidates = [DEFAULT_CLASSIFIER, ...TRIAL_LADDER.slice(0, CFG.maxTrials)];
        for (let n = 0; n < candidates.length; n++) {
          const c = { ...cfg, classifier: candidates[n] };
          await writeJson(`pipeline-inputs/${id}/config.json`, c);
          const ok = runNode("run-pipeline.mjs", id, `${dir}/trials/trial-${n}.log`);
          if (!ok || !await exists(`data/${id}-simulation.json`)) continue;
          const b = await readJson(`data/${id}-simulation.json`);
          const gates = numericGates(b);
          const vlm = gates.pass ? await vlmQaCrops(id, b) : { pass: false, source: "numeric" };
          const score = gates.score; // VLM crop verdicts are advisory, recorded in vlm-qa.json
          trials.push({ classifier: candidates[n], gates, vlmPass: vlm.pass, score });
          await writeJson(`${dir}/trials/trial-${n}.json`, trials.at(-1));
          if (!best || score > best.score) best = { score, bundle: b, gates, vlm, classifier: candidates[n], trial: n };
          if (gates.pass) break;
        }
        await writeJson(`${dir}/trials/summary.json`, trials);
        if (!best) {
          if (!hadDataBundle && await exists(`data/${id}-simulation.json`)) await fsp.unlink(P(`data/${id}-simulation.json`));
          throw new Error("T1-T9 failed all classifier trials");
        }
        bundle = best.bundle;
        result.stages.push({ stage: "T1-T9", trial: best.trial, classifier: best.classifier, gates: best.gates.metrics, vlmPass: best.vlm.pass, score: best.score });
        if (!best.gates.pass) {
          if (!hadDataBundle && await exists(`data/${id}-simulation.json`)) await fsp.unlink(P(`data/${id}-simulation.json`));
          throw new Error(`T1-T9 QA blocked: ${best.gates.reasons.join("; ")}`);
        }
    }

    const c0 = bundle.centreline.centroid;
    const centre = { lat: c0.lat0, lon: c0.lon0 };
    // Registration for Make3D: pipeline-work/<id>/registration.json or derive from centroid.
    if (!await exists(`make3d-inputs/${id}/registration.json`) && !await exists(`pipeline-work/${id}/registration.json`)) {
      const kx = Math.round(111320 * Math.cos(centre.lat0 * Math.PI / 180) * 1000) / 1000;
      const frameRT3 = { lat0: centre.lat0, lon0: centre.lon0, kx, ky: 110800 };
      await writeJson(`make3d-inputs/${id}/registration.json`, {
        frameRT3, note: "Derived from bundle centroid by scale-up.mjs; replace with StageB registration if available",
      });
      result.stages.push({ stage: "registration", frameSource: "centroid-approx" });
    }

    const vlm = await vlmClassifyTrack(track, centre, dir);
    let all3d = true;
    for (const k of MAKE3D_KINDS) if (!await exists(`data/${id}-${k}.json`)) all3d = false;
    const needMake3d = !all3d || !!vlm;
    if (needMake3d) {
      if (vlm) {
        // Keep previous outputs for rollback; run-make3d skips when all 4 exist.
        for (const k of MAKE3D_KINDS) {
          const p = `data/${id}-${k}.json`;
          if (await exists(p)) await fsp.copyFile(P(p), P(`${dir}/prev-${k}.json`));
          try { await fsp.unlink(P(p)); } catch {}
        }
      }
      if (!runNode("run-make3d.mjs", id, `${dir}/make3d.log`)) throw new Error("Make3D chain failed");
      result.stages.push({ stage: "Make3D", vlmEvidence: !!vlm });
    }

    if (vlm?.photoVlm?.confidence >= 0.7) {
      const pv = vlm.photoVlm;
      const bPath = `data/${id}-buildings.json`;
      if (await exists(bPath)) {
        const b = await readJson(bPath);
        const allowed = new Set(pv.archetypes || []);
        b.meta = { ...(b.meta || {}), texturePass: "vlm-photo-informed", vlmPhoto: pv, vlmSat: vlm.satVlm || null };
        for (const rec of b.buildings || []) {
          if (allowed.has(rec.kind) && pv.roof_types?.[rec.kind] === "pitched" && ["house", "barn"].includes(rec.kind)) rec.roof = "pitched";
        }
        await writeJson(bPath, b);
        result.stages.push({ stage: "VLM-classification", archetypes: pv.archetypes, confidence: pv.confidence });
      }
    }

    const audit = await auditOutputs(id, bundle);
    const vlmVerified = !!(vlm?.photoVlm?.confidence >= 0.7);
    const finalStatus = audit.status === "pass" && !vlmVerified && CFG.useVlm ? "pass-generic" : audit.status;
    await writeJson(`${dir}/qa.json`, {
      ...audit, status: finalStatus, vlmVerified, finishedAt: new Date().toISOString(), runId: CFG.runId,
    });
    result.status = finalStatus;
    return result;
  } catch (e) {
    log(`  ${id} ERROR: ${causeStr(e)}`);
    await writeJson(`${dir}/qa.json`, { status: "blocked", trackId: id, reason: causeStr(e), finishedAt: new Date().toISOString(), runId: CFG.runId });
    result.status = "blocked"; result.error = causeStr(e);
    return result;
  }
}

// ---------- Main ----------
async function main() {
  if (CFG.useVlm) await initVlmModels();
  const roster = await loadRoster();
  const manifest = await loadManifest();
  const selected = await selectTracks(roster);
  log(`VLM=${CFG.useVlm ? CFG.hfModel : "disabled"} dryRun=${CFG.dryRun} chunkSize=${CFG.chunkSize} maxMinutes=${CFG.maxMinutes}`);
  const results = [];
  for (const t of selected) {
    if (elapsedMin() > CFG.maxMinutes) { log("Time budget reached; stopping cleanly (rerun to resume)."); break; }
    if (CFG.dryRun) { results.push({ id: t.id, status: "dry-run" }); continue; }
    results.push(await processTrack(t));
  }

  // Update manifest from passing tracks (plus existing entries).
  let added = 0;
  if (!CFG.dryRun) {
    const byId = new Map(manifest.tracks.map(x => [x.id, x]));
    for (const r of results) {
      if (r.status !== "pass" && r.status !== "pass-generic") continue;
      const qa = await readJson(`scaleup-reports/${r.trackId}/qa.json`);
      const reg = await exists(`pipeline-work/${r.trackId}/registration.json`)
        ? (await readJson(`pipeline-work/${r.trackId}/registration.json`)).frameRT3
        : (await exists(`make3d-inputs/${r.trackId}/registration.json`)
          ? (await readJson(`make3d-inputs/${r.trackId}/registration.json`)).frameRT3 : null);
      const entry = {
        id: r.trackId, label: r.name, make3d: true,
        ...(reg ? { satFrame: reg } : {}),
        qa: { status: qa.status, vlmVerified: qa.vlmVerified, metrics: qa.metrics || {} },
      };
      if (!byId.has(r.trackId)) added++;
      byId.set(r.trackId, entry);
    }
    manifest.generated = new Date().toISOString().slice(0, 10);
    manifest.tracks = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
    await writeJson("manifest.json", manifest);
  }

  const summary = {
    runId: CFG.runId, scope: CFG.scope, dryRun: CFG.dryRun,
    elapsedMin: Number(elapsedMin().toFixed(1)),
    processed: results.length, addedToManifest: added,
    statusCounts: Object.fromEntries([...new Set(results.map(r => r.status))].map(s => [s, results.filter(r => r.status === s).length])),
    results,
  };
  await writeJson(`scaleup-reports/summary-${CFG.runId}.json`, summary);
  await writeText("scaleup-failures.txt", results.filter(r => r.status === "blocked" || r.status === "failed").map(r => `${r.trackId}: ${r.error || "see qa.json"}`).join("\n") + "\n");
  const lines = [
    "## RT3 scale-up batch", "",
    `**${summary.processed} tracks processed in ${summary.elapsedMin} min** | added to manifest: ${added}`,
    "", "| Track | Status | Notes |", "| --- | --- | --- |",
    ...results.map(r => `| ${r.trackId} | ${r.status} | ${(r.error || r?.stages?.map(s => s.stage).join(" → ") || "").slice(0, 160)} |`),
    "",
    "Outputs map: see `src/github-scaleup/README.md` (also committed as `scaleup-reports/OUTPUTS.md`).",
  ];
  await writeText("scaleup-reports/OUTPUTS.md", "# Scale-up output map\n\nSee `src/github-scaleup/README.md` in the Perchance generator for the complete path guide.\n");
  if (process.env.GITHUB_STEP_SUMMARY) await fsp.appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
  log("DONE", JSON.stringify(summary.statusCounts));
}
main().catch(e => { console.error("FATAL", e); process.exitCode = 1; });
