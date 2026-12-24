// Headless T1-T9 pipeline runner (Playwright/Chromium).
// Runs generators/pipeline.js (tokenised per-track constants) inside
// headless Chromium with an fs shim:
//
//   fs.readTextFile("src/tracks/tracks-data.js")        -> shared/tracks-data.js
//   fs.readTextFile("src/car-physics-data.js")          -> shared/car-physics-data.js
//   fs.readTextFile(".../ppsim-lib.js")                 -> shared/ppsim-lib.js
//   fs.readTextFile("<WORK_DIR>/...")                   -> outputs written this
//     run, else prior artefacts in pipeline-work/<track>/
//   fs.writeTextFile / fs.writeFile                     -> collected outputs
//
// Output routing:
//   <WORK_DIR>/...        -> pipeline-work/<track>/<basename>  (JSON + QA PNGs)
//   *-simulation.json     -> data/<basename>                   (accepted bundle)
//
// Env: TRACK_ID (folder under pipeline-inputs/ with config.json).
// Config fields replace tokens in generators/pipeline.js:
//   centre {lat,lon}, tileZ, refetchOsm, classifier {greenMax,brightMin,
//   brightMax,warmMax,satMax}, regOffset {x,y}|null, regAnchors [[s,off]...],
//   streetVias, streetManual, streetBbox, streetStartS.
import { chromium } from "playwright";
import { execSync } from "node:child_process";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TRACK_ID = process.env.TRACK_ID || "";
if (!/^[a-z0-9-]+$/.test(TRACK_ID)) {
  console.error(`Invalid TRACK_ID: ${JSON.stringify(TRACK_ID)}`);
  process.exit(1);
}
const cfgPath = path.join(rootDir, "pipeline-inputs", TRACK_ID, "config.json");
const cfg = JSON.parse(await fsp.readFile(cfgPath, "utf8"));

let code = await fsp.readFile(path.join(rootDir, "generators", "pipeline.js"), "utf8");
const subs = {
  __TRACK_ID__: TRACK_ID,
  __CENTRE__: JSON.stringify(cfg.centre),
  __TILE_Z__: String(cfg.tileZ ?? 17),
  __REFETCH_OSM__: String(cfg.refetchOsm ?? true),
  __CLASSIFIER__: JSON.stringify(cfg.classifier),
  __REG_OFFSET__: JSON.stringify(cfg.regOffset ?? null),
  __REG_ANCHORS__: JSON.stringify(cfg.regAnchors),
  __STREET_VIAS__: JSON.stringify(cfg.streetVias ?? []),
  __STREET_MANUAL__: JSON.stringify(cfg.streetManual ?? []),
  __STREET_BBOX__: JSON.stringify(cfg.streetBbox ?? [0, 0, 0, 0]),
  __STREET_START_S__: String(cfg.streetStartS ?? 0),
};
for (const [token, value] of Object.entries(subs)) {
  if (!code.includes(token)) console.error(`warning: token ${token} not found in pipeline.js`);
  code = code.split(token).join(value);
}
if (/__[A-Z_]+__/.test(code.split("\n").slice(0, 40).join("\n"))) {
  console.error("Unreplaced __TOKEN__ remains near top of pipeline.js");
  process.exit(1);
}

async function readShared(name) {
  return fsp.readFile(path.join(rootDir, "shared", name), "utf8");
}
const shared = {
  tracks: await readShared("tracks-data.js"),
  phys: await readShared("car-physics-data.js"),
  lib: await readShared("ppsim-lib.js"),
};
const priorWork = {};
try {
  for (const name of await fsp.readdir(path.join(rootDir, "pipeline-work", TRACK_ID))) {
    const p = path.join(rootDir, "pipeline-work", TRACK_ID, name);
    const st = await fsp.stat(p);
    if (st.isFile()) priorWork[name] = await fsp.readFile(p, "utf8");
  }
} catch (_) { /* first run: no prior work */ }

const textOutputs = new Map();
const binOutputs = new Map();
const browser = await chromium.launch({ args: ["--no-sandbox"] });
const page = await browser.newPage();
page.setDefaultTimeout(15 * 60 * 1000);
page.on("console", (msg) => console.log(`[page:${msg.type()}] ${msg.text()}`));
page.on("pageerror", (err) => console.error("[pageerror]", err.message));

await page.setContent("<!doctype html><title>pipeline-runner</title><body></body>");
await page.exposeFunction("__readInput", async (p) => {
  if (textOutputs.has(p)) return textOutputs.get(p);
  if (p.endsWith("tracks-data.js")) return shared.tracks;
  if (p.endsWith("car-physics-data.js")) return shared.phys;
  if (p.endsWith("ppsim-lib.js")) return shared.lib;
  if (p.includes("/work/")) {
    const base = path.basename(p);
    if (priorWork[base] != null) return priorWork[base];
  }
  throw new Error("ENOENT: " + p);
});
await page.exposeFunction("__writeText", async (p, c) => { textOutputs.set(p, c); });
await page.exposeFunction("__writeBinary", async (p, b64) => {
  binOutputs.set(p, Buffer.from(b64, "base64"));
});

const result = await page.evaluate(async (src) => {
  window.fs = {
    readTextFile: async (p) => window.__readInput(p),
    writeTextFile: async (p, c) => window.__writeText(p, c),
    writeFile: async (p, buf) => {
      let bin = "";
      const bytes = new Uint8Array(buf);
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      await window.__writeBinary(p, btoa(bin));
    },
  };
  const runner = eval("(async () => {" + src + "})");
  return await runner();
}, code);
await browser.close();

async function route(destPath, data) {
  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  await fsp.writeFile(destPath, data);
  console.log(`wrote ${path.relative(rootDir, destPath)} (${data.length} bytes)`);
}
for (const [p, c] of textOutputs) {
  const base = path.basename(p);
  const dest = base.endsWith("-simulation.json")
    ? path.join(rootDir, "data", base)
    : path.join(rootDir, "pipeline-work", TRACK_ID, base);
  await route(dest, c);
}
for (const [p, buf] of binOutputs) {
  const base = path.basename(p);
  await route(path.join(rootDir, "pipeline-work", TRACK_ID, base), buf);
}
console.log("RESULT " + JSON.stringify(result));
// Commit after EVERY track so a job timeout mid-batch cannot lose finished
// prep work (the workflow's final commit step then becomes a no-op). Best-effort.
try {
  execSync(`git add data/ pipeline-work && git commit -m "Pipeline prep: ${TRACK_ID} [skip ci]" && git push`, { cwd: rootDir, stdio: "inherit" });
  console.log(`committed prep outputs for ${TRACK_ID}`);
} catch (e) {
  console.log(`per-track commit skipped for ${TRACK_ID}: ${String(e.message || e).slice(0, 200)}`);
}
if (!textOutputs.size && !binOutputs.size) {
  console.error("Pipeline produced no outputs.");
  process.exit(1);
}
