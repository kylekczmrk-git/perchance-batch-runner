// Headless car-model generator: reference imagery hunt + procedural model params for all 2,285 roster cars.
//
// For each car (src/car-physics-data.js via shared/):
//   1. Find reference imagery for its model core (Wikipedia article image first,
//      Wikimedia Commons search as fallback) incl. licence metadata.
//   2. Analyse the image in Chromium (subject bbox, dominant colour, cabin span)
//      with a confidence gate — photos that fill the frame or are head-on views
//      are NOT trusted for proportions.
//   3. Classify body archetype from name keywords + dimensions.
//   4. Fallback chain per car:
//        "image"          own-model image analysis confident
//        "model-variant"  a sibling variant of the same model had confident analysis
//        "similar-variant" nearest similar car (make/archetype/dimensions) with imagery
//        "generic"        archetype defaults only
// Output: data/car-models.json { v, generated, cars: { [ref]: params } }
// Params are renderer-ready proportions (fractions of length from the front bumper).
// Resumable: refs already in data/car-models.json are skipped; commits every chunk.
// Env: FORCE=all to regenerate everything.
import { chromium } from "playwright";
import { execSync } from "node:child_process";
import { promises as fsp } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const UA = "PerchanceCarModelsBot/1.0 (https://github.com/kylekczmrk-git/perchance-batch-runner; contact: kylekczmrk-git via GitHub)";
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

// ---------- load physics roster (trusted repo file) ----------
const physTxt = await fsp.readFile(path.join(rootDir, "shared/car-physics-data.js"), "utf8");
const ctx = {}; vm.createContext(ctx);
// NOTE: the data file uses top-level `const CAR_PHYSICS_DATA = ...`, which does
// NOT attach to the vm context object — append an explicit export assignment.
vm.runInContext(physTxt + "\n;globalThis.__CAR_PHYSICS_DATA__ = CAR_PHYSICS_DATA;", ctx);
const PHYS = ctx.__CAR_PHYSICS_DATA__;
if (!PHYS) throw new Error("CAR_PHYSICS_DATA not found in shared/car-physics-data.js");
// ===PURE-START=== (pure helpers — kept together for local unit testing)
const TWO_WORD_MAKES = ["land rover", "alfa romeo", "aston martin", "mercedes-benz", "mercedes benz", "great wall", "mg motor"];
function parseName(name) {
  let s = String(name || "").trim();
  let year = null;
  const ym = s.match(/(?:'(\d{2,4})|(\b(?:19|20)\d{2})\b)\s*\)?\s*$/);
  if (ym) {
    let y = ym[1] ? parseInt(ym[1], 10) : parseInt(ym[2], 10);
    if (ym[1] && y < 100) y = y >= 70 ? 1900 + y : 2000 + y;
    year = y;
    s = s.slice(0, ym.index).trim();
  }
  s = s.replace(/\s*\([^)]*\)\s*$/, "").trim();
  const toks = s.split(/\s+/).filter(Boolean);
  const low2 = (toks[0] || "").toLowerCase() + " " + (toks[1] || "").toLowerCase();
  const makeKey = TWO_WORD_MAKES.includes(low2) ? low2 : (toks[0] || "").toLowerCase();
  // model core: drop trailing trim-ish token when enough remains
  let coreToks = toks.slice();
  if (coreToks.length >= 3) {
    const last = coreToks[coreToks.length - 1];
    if (last.length <= 7 && (/[0-9]/.test(last) || /^[A-Z0-9-]{1,5}$/.test(last))) coreToks = coreToks.slice(0, -1);
  }
  const core = coreToks.join(" ");
  return { makeKey, core, groupKey: makeKey + "|" + core.toLowerCase(), year };
}
function classifyArchetype(name, dims, feat) {
  const n = " " + String(name || "") + " ";
  const { L, W, H } = dims;
  const has = (re) => re.test(n);
  if (has(/\bpickup\b|\bpick-up\b|\bute\b|hilux|navara|tacoma|silverado|\bf-150\b|gladiator/i)) return "pickup";
  if (has(/\bvan\b|minivan|voyager|odyssey|alphard|caravelle|transporter/i)) return "van";
  const make = parseName(name).makeKey;
  if (["lamborghini", "bugatti", "pagani", "koenigsegg", "mclaren"].includes(make)) return "supercar";
  if (has(/\bsuv\b|range rover|land cruiser|forester|wrangler|defender|discovery|cayenne|macan|touareg|tiguan|sportage|sorento|pajero|patrol|jimny/i) || (H >= 1.62 && H / W >= 0.92 && L > 3.6)) return "suv";
  if (L <= 3.45 && W <= 1.5) return "kei";
  if (has(/roadster|spider|cabrio|convertible|speedster|barchetta|\btarga\b/i)) return "roadster";
  if (feat && feat.conf >= 0.5 && feat.cabinSpan && (feat.cabinSpan[1] - feat.cabinSpan[0]) < 0.30 && H < 1.35 && L < 4.25) return "roadster";
  if (has(/mustang|camaro|charger|challenger|barracuda|road runner/i)) return "muscle";
  if (has(/wagon|estate|avant/i) || /\btouring\s*$/i.test(name)) return "wagon";
  if ((W >= 1.92 && H <= 1.28) || has(/huracan|aventador|countach|diablo|murci[eé]lago|laferrari|veyron|chiron|senna\b/i)) return "supercar";
  if (has(/\bcoupe\b/i) || (H / L <= 0.295 && W >= 1.74 && L >= 4.2)) return "coupe";
  if (has(/hatch/i) || (H / L >= 0.335 && L <= 4.45)) return "hatch";
  return "sedan";
}
const ARCH_DEFAULTS = {
  sedan:    { cabin: [0.28, 0.78], wbFrac: 0.64, wheelD: 0.66 },
  hatch:    { cabin: [0.25, 0.88], wbFrac: 0.63, wheelD: 0.64 },
  coupe:    { cabin: [0.30, 0.72], wbFrac: 0.62, wheelD: 0.68 },
  roadster: { cabin: [0.38, 0.66], wbFrac: 0.60, wheelD: 0.64 },
  wagon:    { cabin: [0.24, 0.92], wbFrac: 0.65, wheelD: 0.66 },
  suv:      { cabin: [0.18, 0.82], wbFrac: 0.63, wheelD: 0.76 },
  kei:      { cabin: [0.15, 0.80], wbFrac: 0.66, wheelD: 0.56 },
  van:      { cabin: [0.08, 0.92], wbFrac: 0.68, wheelD: 0.68 },
  pickup:   { cabin: [0.35, 0.62], wbFrac: 0.70, wheelD: 0.80 },
  supercar: { cabin: [0.30, 0.68], wbFrac: 0.60, wheelD: 0.72 },
  muscle:   { cabin: [0.30, 0.74], wbFrac: 0.62, wheelD: 0.70 },
};
function spoilerFor(name, arch, dims, rnd) {
  const n = String(name || "");
  if (arch === "supercar") return "wing";
  if (/type r|nismo|gt-r|amg|sti|wrx|evo\b|rsx|celebration/i.test(n) && dims.H < 1.5) return "wing";
  if (arch === "muscle") return "ducktail";
  if ((arch === "hatch" || arch === "coupe") && /gti|rs\b|st\b|si\b|sport/i.test(n)) return "ducktail";
  if (arch === "coupe" && dims.L > 4.4 && rnd() < 0.35) return "ducktail";
  return "none";
}
function lampsFor(name, arch, dims, year) {
  const y = year || 2005;
  let front = "twin";
  if (y >= 1984 && y <= 2004 && dims.H < 1.32 && ["coupe", "supercar", "roadster"].includes(arch)) front = "pop";
  else if (arch === "supercar") front = "bar";
  else if (dims.W >= 1.9) front = "quad";
  const rear = arch === "supercar" ? "full" : (y >= 2015 ? "bar" : "twin");
  return { front, rear };
}
function simScore(a, b) { // a,b: {makeKey, arch, L, W, H, year}
  return (a.makeKey !== b.makeKey ? 3 : 0) + (a.arch !== b.arch ? 2 : 0)
    + Math.abs(a.L - b.L) / 0.5 + Math.abs(a.W - b.W) / 0.3 + Math.abs(a.H - b.H) / 0.3
    + (a.year && b.year ? Math.abs(a.year - b.year) / 25 : 0.5);
}
// ===PURE-END===

// ---------- existing output (resume) ----------
const outPath = path.join(rootDir, "data/car-models.json");
let store = { v: 2, generated: null, cars: {} };
try {
  const prev = JSON.parse(await fsp.readFile(outPath, "utf8"));
  if (prev && prev.cars && prev.v === 2) store = prev; // v1 output lacked imagery/analysis - regenerate
} catch (_) {}
const forceAll = process.env.FORCE === "all";
if (forceAll) store.cars = {};
const doneRefs = new Set(Object.keys(store.cars).filter(r => store.cars[r] && store.cars[r].v === 2));

// ---------- roster ----------
const roster = Object.keys(PHYS).map(ref => {
  const e = PHYS[ref];
  const dims = {
    L: (e.lengthM && isFinite(e.lengthM)) ? e.lengthM : 4.4,
    W: (e.widthM && isFinite(e.widthM)) ? e.widthM : 1.8,
    H: (e.heightM && isFinite(e.heightM)) ? e.heightM : 1.45,
  };
  const p = parseName(e.name);
  return { ref, name: e.name, dims, ...p };
});
const total = roster.length;
console.log(`Roster: ${total} cars, ${doneRefs.size} already generated`);

// ---------- reference imagery lookup (per unique model core) ----------
const httpStats = {};
function bumpStat(k) { httpStats[k] = (httpStats[k] || 0) + 1; }
let lastApiAt = 0;
async function fetchJson(url) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const waitMs = Math.max(0, 350 - (Date.now() - lastApiAt));
    if (waitMs > 0) await sleep(waitMs);
    try {
      const r = await fetch(url, { headers: { "User-Agent": UA, "Accept": "application/json" } });
      lastApiAt = Date.now();
      bumpStat("api_" + r.status);
      if (r.ok) return r.json();
      if (r.status === 429 || r.status === 502 || r.status === 503 || r.status === 504) {
        const ra = parseInt(r.headers.get("retry-after") || "", 10);
        const backoff = Number.isFinite(ra) ? Math.min(ra * 1000, 30000) : Math.min(1000 * Math.pow(2, attempt + 1), 30000);
        await sleep(backoff + Math.floor(Math.random() * 400));
        continue;
      }
      throw new Error("HTTP " + r.status);
    } catch (e) {
      lastApiAt = Date.now();
      bumpStat("api_err");
      if (attempt === 4) throw e;
      await sleep(Math.min(1000 * Math.pow(2, attempt + 1), 20000) + Math.floor(Math.random() * 400));
    }
  }
  throw new Error("fetchJson exhausted");
}
function searchCore(core) {
  const drop = { "type": 1, "nismo": 1, "v-spec": 1, "vspec": 1, "ii": 1, "iii": 1, "spec": 1, "limited": 1, "edition": 1, "trd": 1, "gr": 1, "rs": 1, "st": 1, "si": 1 };
  const toks = String(core || "").split(/\s+/).filter(Boolean);
  const kept = toks.filter(t => {
    const lt = t.toLowerCase();
    if (drop[lt]) return false;
    if (/^[A-Za-z]{1,2}\d{2,3}$/.test(t)) return false;
    if (/^[A-Za-z]+'s$/i.test(t)) return false;
    return true;
  });
  return kept.length >= 2 ? kept.join(" ") : String(core || "");
}
async function wikiImageForCore(core) {
  const sc = searchCore(core);
  const titleCands = [...new Set([sc, sc + " (car)", core])];
  try {
    const u = "https://en.wikipedia.org/w/api.php?action=query&prop=pageimages&pithumbsize=800&titles=" + encodeURIComponent(titleCands.join("|")) + "&format=json";
    const j = await fetchJson(u);
    const pages = j && j.query && j.query.pages ? Object.values(j.query.pages) : [];
    for (const p of pages) {
      if (p.thumbnail && p.thumbnail.source) return { page: "https://en.wikipedia.org/wiki/" + encodeURIComponent(String(p.title).replace(/ /g, "_")), url: p.thumbnail.source, title: p.title };
    }
  } catch (_) {}
  for (const q of [...new Set([sc, core])]) {
    try {
      const u = "https://en.wikipedia.org/w/api.php?action=query&generator=search&gsrsearch=" + encodeURIComponent(q)
        + "&gsrlimit=8&prop=pageimages&pithumbsize=800&format=json";
      const j = await fetchJson(u);
      const pages = j && j.query && j.query.pages ? Object.values(j.query.pages) : [];
      const coreToks = sc.toLowerCase().split(/\s+/);
      const makeTok = coreToks[0] || "";
      let best = null, bestScore = -1;
      for (const p of pages) {
        if (!p.thumbnail || !p.thumbnail.source) continue;
        const titleToks = String(p.title).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
        const score = coreToks.filter(t => titleToks.includes(t)).length / Math.max(1, coreToks.length);
        if (score > bestScore) { bestScore = score; best = { page: "https://en.wikipedia.org/wiki/" + encodeURIComponent(String(p.title).replace(/ /g, "_")), url: p.thumbnail.source, title: p.title, _make: titleToks.includes(makeTok) }; }
      }
      if (best && (bestScore >= 0.4 || (bestScore >= 0.3 && best._make))) { delete best._make; return best; }
    } catch (_) {}
  }
  return null;
}
async function commonsImageForCore(core) {
  const u = "https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrlimit=6&gsrsearch="
    + encodeURIComponent(searchCore(core) + " car filetype:bitmap") + "&prop=imageinfo&iiprop=url|size|mime|extmetadata&iiurlwidth=800&format=json";
  const j = await fetchJson(u);
  const pages = j && j.query && j.query.pages ? Object.values(j.query.pages) : [];
  for (const p of pages) {
    const ii = p.imageinfo && p.imageinfo[0];
    if (!ii || !/^image\/(jpeg|png)$/.test(ii.mime || "") || (ii.width || 0) < 600) continue;
    const lic = ii.extmetadata && ii.extmetadata.LicenseShortName && ii.extmetadata.LicenseShortName.value;
    return { page: ii.descriptionurl || null, url: ii.thumburl || ii.url, title: p.title, licence: lic || null };
  }
  return null;
}
function fileTitleFromThumb(url) {
  const m = String(url || "").match(/\/thumb\/(?:[^/]+\/){1,2}([^/]+)\//) || String(url || "").match(/\/([^/]+)$/);
  if (!m) return null;
  let f = decodeURIComponent(m[1]).split("?")[0];
  return "File:" + f.replace(/ /g, "_");
}
async function licenceForFiles(fileTitles) {
  const out = {};
  for (let i = 0; i < fileTitles.length; i += 50) {
    const batch = fileTitles.slice(i, i + 50);
    try {
      const u = "https://commons.wikimedia.org/w/api.php?action=query&titles=" + encodeURIComponent(batch.join("|"))
        + "&prop=imageinfo&iiprop=url|extmetadata&format=json";
      const j = await fetchJson(u);
      const pages = j && j.query && j.query.pages ? Object.values(j.query.pages) : [];
      for (const p of pages) {
        const ii = p.imageinfo && p.imageinfo[0];
        const lic = ii && ii.extmetadata && ii.extmetadata.LicenseShortName && ii.extmetadata.LicenseShortName.value;
        if (p.title) out[p.title] = lic || null;
      }
    } catch (_) {}
    await sleep(150);
  }
  return out;
}

// ---------- image analysis in Chromium ----------
const browser = await chromium.launch({ args: ["--no-sandbox"] });
const page = await browser.newPage();
await page.setContent("<!doctype html><title>car-models</title><body></body>");
async function fetchImageDataUrl(url) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": UA, "Accept": "image/*" } });
      bumpStat("img_" + r.status);
      if (r.ok) {
        const buf = Buffer.from(await r.arrayBuffer());
        const mime = (r.headers.get("content-type") || (url.includes(".png") ? "image/png" : "image/jpeg")).split(";")[0];
        return "data:" + mime + ";base64," + buf.toString("base64");
      }
      if (r.status === 429 || r.status >= 500) { await sleep(1500 * (attempt + 1)); continue; }
      return null;
    } catch (e) { bumpStat("img_err"); await sleep(1200 * (attempt + 1)); }
  }
  return null;
}
async function analyseImage(url) {
  const dataUrl = await fetchImageDataUrl(url);
  if (!dataUrl) return { conf: 0, error: "fetch" };
  try {
    return await page.evaluate(async (u) => {
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = u; });
      const W = 160, H = Math.max(1, Math.round(160 * img.naturalHeight / img.naturalWidth));
      const cv = document.createElement("canvas"); cv.width = W; cv.height = H;
      const g = cv.getContext("2d", { willReadFrequently: true });
      g.drawImage(img, 0, 0, W, H);
      const d = g.getImageData(0, 0, W, H).data;
      const bg = [d[0], d[1], d[2]];
      let mnx = W, mxx = -1, mny = H, mxy = -1, cnt = 0;
      const colTop = new Array(W).fill(-1);
      const hist = new Map();
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        const diff = Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]);
        if (d[i + 3] > 20 && diff > 40) {
          cnt++; if (x < mnx) mnx = x; if (x > mxx) mxx = x; if (y < mny) mny = y; if (y > mxy) mxy = y;
          if (colTop[x] < 0) colTop[x] = y;
          const key = ((d[i] >> 5) << 6) | ((d[i + 1] >> 5) << 3) | (d[i + 2] >> 5);
          const e = hist.get(key) || { n: 0, r: 0, g: 0, b: 0 };
          e.n++; e.r += d[i]; e.g += d[i + 1]; e.b += d[i + 2]; hist.set(key, e);
        }
      }
      if (cnt < 50 || mxx < 0) return { conf: 0 };
      const bw = mxx - mnx + 1, bh = mxy - mny + 1;
      const edgesTouched = (mnx <= 2 ? 1 : 0) + (mxx >= W - 3 ? 1 : 0) + (mny <= 2 ? 1 : 0) + (mxy >= H - 3 ? 1 : 0);
      let colour = null, bestN = 0;
      for (const e of hist.values()) {
        const r = e.r / e.n, gg = e.g / e.n, b = e.b / e.n;
        const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b);
        const sat = mx > 0 ? (mx - mn) / mx : 0;
        const score = e.n * (0.4 + sat);
        if (score > bestN) { bestN = score; colour = "#" + [r, gg, b].map(v => Math.round(v).toString(16).padStart(2, "0")).join(""); }
      }
      let cabinSpan = null;
      if (edgesTouched <= 1) {
        let cs = -1, ce = -1;
        for (let x = mnx; x <= mxx; x++) if (colTop[x] >= 0 && (colTop[x] - mny) < 0.45 * bh) { if (cs < 0) cs = x; ce = x; }
        if (cs >= 0) {
          const a = (cs - mnx) / bw, b2 = (ce - mnx) / bw;
          if (b2 - a >= 0.15 && b2 - a <= 0.75) cabinSpan = [Math.round(a * 100) / 100, Math.round(b2 * 100) / 100];
        }
      }
      let conf = 0;
      if (edgesTouched <= 1) conf += 0.4;
      if (cabinSpan) conf += 0.4;
      if (bw / bh >= 1.2 && bw / bh <= 3.4) conf += 0.2;
      return { conf: Math.round(conf * 100) / 100, aspect: Math.round((bw / bh) * 100) / 100, colour, cabinSpan };
    }, dataUrl);
  } catch (_) { bumpStat("analyse_err"); return { conf: 0, error: "decode" }; }
}
page.setDefaultTimeout(60000);

function gitCommit(msg, files) {
  try {
    execSync("git add " + (files || "data/car-models.json") + " && git commit -m \"" + msg + " [skip ci]\" && git push", { cwd: rootDir, stdio: "inherit" });
    return true;
  } catch (e) { console.log("commit skipped: " + String(e.message || e).slice(0, 160)); return false; }
}
const summaryPath = process.env.GITHUB_STEP_SUMMARY || null;
async function writeSummary(done, t0time, fbCounts) {
  if (!summaryPath) { console.log(`PROGRESS ${done}/${total}`); return; }
  const elapsed = Math.round((Date.now() - t0time) / 1000);
  const pct = total ? Math.round(done * 100 / total) : 0;
  const filled = Math.round(pct / 5);
  const bar = "#".repeat(filled) + "-".repeat(20 - filled);
  const eta = done > 0 ? Math.round(elapsed / done * (total - done)) : 0;
  const fmt = (s) => `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  const rows = ["## Car model generation progress", "",
    `**${done} / ${total} cars (${pct}%)**  |  elapsed ${fmt(elapsed)}  |  estimated remaining: ${fmt(eta)}`, "",
    "```", `[${bar}] ${pct}%`, "```", "",
    `Fallbacks so far: image ${fbCounts.image || 0} · model-variant ${fbCounts["model-variant"] || 0} · similar-variant ${fbCounts["similar-variant"] || 0} · generic ${fbCounts.generic || 0}`, "HTTP stats: " + JSON.stringify(httpStats)].join("\n");
  try { await fsp.writeFile(summaryPath, rows); } catch (_) {}
  console.log(`PROGRESS ${done}/${total} (${pct}%) elapsed ${fmt(elapsed)} eta ${fmt(eta)}`);
}

// ---------- per-core imagery (cache by groupKey), batches of 10 ----------
const pending = roster.filter(c => !doneRefs.has(c.ref));
const cores = new Map();
for (const c of pending) { if (!cores.has(c.groupKey)) cores.set(c.groupKey, { core: c.core, groupKey: c.groupKey, ref: null, feat: null }); }
const imgPath = path.join(rootDir, "data/car-images.json");
let imgStore = { v: 1, generated: null, cores: {} };
try { const prevImg = JSON.parse(await fsp.readFile(imgPath, "utf8")); if (prevImg && prevImg.cores) imgStore = prevImg; } catch (_) {}
let resumedHits = 0;
for (const e of cores.values()) { const saved = imgStore.cores[e.groupKey]; if (saved) { e.ref = saved.ref || null; e.attempted = true; if (e.ref) resumedHits++; } }
const todoCores = [...cores.values()].filter(e => !e.attempted);
console.log("Pending cars: " + pending.length + "; unique model cores: " + cores.size + "; imagery todo: " + todoCores.length + " (resumed " + (cores.size - todoCores.length) + ")");
const CORE_BATCH = 10;
let coreHits = resumedHits;
for (let start = 0; start < todoCores.length; start += CORE_BATCH) {
  const batch = todoCores.slice(start, start + CORE_BATCH);
  for (const entry of batch) {
    let img = null;
    try { img = await wikiImageForCore(entry.core); } catch (_) {}
    if (!img) { try { img = await commonsImageForCore(entry.core); } catch (_) {} }
    if (img && img.url) { entry.ref = { page: img.page, url: String(img.url).split("?")[0], title: img.title || null, licence: img.licence || null }; coreHits++; }
    imgStore.cores[entry.groupKey] = { core: entry.core, ref: entry.ref || null };
    await sleep(150);
  }
  imgStore.generated = new Date().toISOString();
  await fsp.mkdir(path.join(rootDir, "data"), { recursive: true });
  await fsp.writeFile(imgPath, JSON.stringify(imgStore));
  const doneCoresB = (cores.size - todoCores.length) + start + batch.length;
  const pctB = Math.round(doneCoresB * 100 / Math.max(1, cores.size));
  console.log("IMAGERY BATCH " + (Math.floor(start / CORE_BATCH) + 1) + ": cores " + doneCoresB + "/" + cores.size + " (" + pctB + "%), hits " + coreHits + " HTTP " + JSON.stringify(httpStats));
  gitCommit("Car imagery batch " + (Math.floor(start / CORE_BATCH) + 1) + " (" + doneCoresB + "/" + cores.size + " cores, " + coreHits + " hits)", "data/car-images.json");
}
// licences for wiki-sourced images (batch)
const needLic = [];
for (const e of cores.values()) if (e.ref && !e.ref.licence) { const ft = fileTitleFromThumb(e.ref.url); if (ft) needLic.push([ft, e]); }
if (needLic.length) {
  const lics = await licenceForFiles([...new Set(needLic.map(x => x[0]))]);
  for (const [ft, e] of needLic) if (lics[ft]) e.ref.licence = lics[ft];
}
// analyse unique images
let imgIdx = 0;
const uniqUrls = [...new Set([...cores.values()].filter(e => e.ref).map(e => e.ref.url))];
console.log(`Analysing ${uniqUrls.length} unique reference images`);
const featByUrl = new Map();
for (const u of uniqUrls) {
  featByUrl.set(u, await analyseImage(u));
  if (++imgIdx % 25 === 0) console.log(`analysed ${imgIdx}/${uniqUrls.length}`);
}
await browser.close();
for (const e of cores.values()) e.feat = e.ref ? (featByUrl.get(e.ref.url) || null) : null;

// ---------- donor pool for similar-variant fallback ----------
const archOf = (c) => classifyArchetype(c.name, c.dims, cores.get(c.groupKey) && cores.get(c.groupKey).feat);
const donors = pending.filter(c => { const e = cores.get(c.groupKey); return e && e.feat && e.feat.conf >= 0.5; })
  .map(c => ({ ref: c.ref, makeKey: c.makeKey, arch: archOf(c), L: c.dims.L, W: c.dims.W, H: c.dims.H, year: c.year, cabinSpan: cores.get(c.groupKey).feat.cabinSpan, colour: cores.get(c.groupKey).feat.colour }));

const donors2 = pending.filter(c => { const e = cores.get(c.groupKey); return e && e.feat && e.feat.conf >= 0.3 && e.feat.cabinSpan; })
  .map(c => ({ ref: c.ref, makeKey: c.makeKey, arch: archOf(c), L: c.dims.L, W: c.dims.W, H: c.dims.H, year: c.year, cabinSpan: cores.get(c.groupKey).feat.cabinSpan, colour: cores.get(c.groupKey).feat.colour }));

// ---------- build params per car ----------
const t0time = Date.now();
const fbCounts = {};
let doneCount = doneRefs.size, chunkCount = 0;
async function flush(commitMsg) {
  store.generated = new Date().toISOString();
  await fsp.mkdir(path.join(rootDir, "data"), { recursive: true });
  await fsp.writeFile(outPath, JSON.stringify(store));
  if (commitMsg) gitCommit(commitMsg);
}
for (const c of pending) {
  const entry = cores.get(c.groupKey);
  const feat = entry ? entry.feat : null;
  const arch = archOf(c);
  const tpl = ARCH_DEFAULTS[arch];
  const rnd = mulberry32(parseInt(c.ref, 10) || 1);
  let cabin = tpl.cabin.slice();
  let fallback = "generic", basedOn = null, conf = 0, colourHint = null;
  const applySpan = (span) => {
    if (!span) return;
    const len = span[1] - span[0], centreImg = (span[0] + span[1]) / 2;
    const centreDef = (tpl.cabin[0] + tpl.cabin[1]) / 2;
    const centre = Math.abs(centreImg - centreDef) <= Math.abs((1 - centreImg) - centreDef) ? centreImg : 1 - centreImg;
    cabin = [Math.max(0.05, centre - len / 2), Math.min(0.97, centre + len / 2)];
  };
  if (feat && feat.conf >= 0.35 && feat.cabinSpan) { applySpan(feat.cabinSpan); fallback = "image"; conf = feat.conf; colourHint = feat.colour; }
  else {
    const pool = donors.length ? donors : donors2;
    if (pool.length) {
      const me = { makeKey: c.makeKey, arch, L: c.dims.L, W: c.dims.W, H: c.dims.H, year: c.year };
      let best = null, bestS = 1e9;
      for (const d of pool) { const s = simScore(me, d); if (s < bestS) { bestS = s; best = d; } }
      if (best && best.cabinSpan) { applySpan(best.cabinSpan); fallback = "similar-variant"; basedOn = best.ref; conf = donors.length ? 0.3 : 0.25; colourHint = best.colour; }
    }
  }
  if (!colourHint && feat && feat.colour && fallback !== "generic") colourHint = feat.colour;
  const wheelD = Math.round(tpl.wheelD * (0.96 + rnd() * 0.08) * 100) / 100;
  store.cars[c.ref] = {
    v: 2, ref: c.ref, name: c.name, arch, fallback, basedOn, conf,
    img: entry && entry.ref ? { page: entry.ref.page, url: entry.ref.url, licence: entry.ref.licence } : null,
    car: { L: c.dims.L, W: c.dims.W, H: c.dims.H, wheelbase: Math.round(c.dims.L * tpl.wbFrac * 100) / 100 },
    cabin: [Math.round(cabin[0] * 100) / 100, Math.round(cabin[1] * 100) / 100],
    wheels: { d: wheelD, w: Math.round(wheelD * 0.38 * 100) / 100 },
    aero: { spoiler: spoilerFor(c.name, arch, c.dims, rnd), skirt: Math.round(rnd() * 100) / 100 },
    lamps: lampsFor(c.name, arch, c.dims, c.year),
    colourHint,
  };
  fbCounts[fallback] = (fbCounts[fallback] || 0) + 1;
  doneCount++;
  if (doneCount % 10 === 0) { await writeSummary(doneCount, t0time, fbCounts); }
  if (doneCount % 50 === 0 || pending.indexOf(c) === pending.length - 1) {
    chunkCount++;
    await flush("Car models chunk " + chunkCount + " (" + doneCount + "/" + total + ")");
  }
}
await flush(null);
await writeSummary(doneCount, t0time, fbCounts);
console.log("DONE " + doneCount + "/" + total + " fallbacks=" + JSON.stringify(fbCounts) + " http=" + JSON.stringify(httpStats));
if (Object.keys(store.cars).length === 0) { console.error("No car models generated"); process.exit(1); }
