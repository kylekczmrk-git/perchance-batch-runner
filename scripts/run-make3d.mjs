// Headless Make 3D chain for one track: buildings -> terrain -> trackside -> trees.
// Runs the fetch-*.js generators sequentially in one headless Chromium page
// with an fs shim over repo files:
//
//   registration.json      -> pipeline-work/<track>/registration.json
//                             or make3d-inputs/<track>/registration.json
//   <track>-simulation.json-> data/<track>-simulation.json
//                             or make3d-inputs/<track>/<track>-simulation.json
//   <track>-buildings.json -> generated earlier in this chain, else
//                             make3d-inputs/<track>/<track>-buildings.json
//   writes                 -> collected, then written to data/
//
// Pit side for trackside is auto-derived from the generated pitgarage strip
// centroid relative to the left-of-travel normal at s=0 (PIT_SIGN token).
// Env: TRACK_ID. Exit code 1 if any stage failed (outputs still written).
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
async function tryRead(p) {
  try { return await fsp.readFile(path.join(rootDir, p), "utf8"); } catch (_) { return null; }
}
const registration =
  (await tryRead(`pipeline-work/${TRACK_ID}/registration.json`)) ??
  (await tryRead(`make3d-inputs/${TRACK_ID}/registration.json`));
const bundleText =
  (await tryRead(`data/${TRACK_ID}-simulation.json`)) ??
  (await tryRead(`make3d-inputs/${TRACK_ID}/${TRACK_ID}-simulation.json`));
const buildingsInput = await tryRead(`make3d-inputs/${TRACK_ID}/${TRACK_ID}-buildings.json`);
if (!registration || !bundleText) {
  console.error(`Missing registration/bundle for ${TRACK_ID} (looked in pipeline-work/, data/, make3d-inputs/).`);
  process.exit(1);
}
const bundle = JSON.parse(bundleText);
const C = bundle.centreline.sigma5Centreline, N = C.length;

// Resume support: if all four outputs already exist in data/ (e.g. committed
// by an earlier timed-out run), skip this track instead of regenerating.
const outKinds = ["buildings", "terrain", "trackside", "trees"];
let alreadyDone = true;
for (const kind of outKinds) {
  const t = await tryRead(`data/${TRACK_ID}-${kind}.json`);
  if (!t || t.length < 100) { alreadyDone = false; break; }
}
if (alreadyDone) {
  console.log(`SKIP ${TRACK_ID}: all 4 Make3D outputs already in data/`);
  process.exit(0);
}

const genDir = path.join(rootDir, "generators");
const codes = {};
for (const name of ["fetch-buildings", "fetch-terrain", "fetch-trackside", "fetch-trees"]) {
  codes[name] = await fsp.readFile(path.join(genDir, name + ".js"), "utf8");
}

const textOutputs = new Map();
const browser = await chromium.launch({ args: ["--no-sandbox"] });
const page = await browser.newPage();
page.setDefaultTimeout(15 * 60 * 1000);
page.on("console", (msg) => console.log(`[page:${msg.type()}] ${msg.text()}`));
page.on("pageerror", (err) => console.error("[pageerror]", err.message));
await page.setContent("<!doctype html><title>make3d-runner</title><body></body>");
await page.exposeFunction("__readInput", async (p) => {
  if (textOutputs.has(p)) return textOutputs.get(p);
  if (p.endsWith("registration.json")) return registration;
  if (p.includes("-simulation.json")) return bundleText;
  if (p.includes("-buildings.json")) {
    if (buildingsInput == null) throw new Error("ENOENT: buildings input not present");
    return buildingsInput;
  }
  throw new Error("ENOENT: " + p);
});
await page.exposeFunction("__writeText", async (p, c) => { textOutputs.set(p, c); });
await page.evaluate(() => {
  window.fs = {
    readTextFile: async (p) => window.__readInput(p),
    writeTextFile: async (p, c) => window.__writeText(p, c),
    writeFile: async () => { throw new Error("writeFile not supported in make3d chain"); },
  };
});

function pitSignFromBuildings() {
  const key = [...textOutputs.keys()].find((p) => p.endsWith(`/${TRACK_ID}-buildings.json`) || p.endsWith(`${TRACK_ID}-buildings.json`));
  if (!key) return 1;
  try {
    const b = JSON.parse(textOutputs.get(key));
    const strip = (b.buildings || []).filter((x) => x.kind === "pitgarage");
    if (!strip.length) return 1;
    let cx = 0, cy = 0, n = 0;
    for (const s of strip) for (const p of s.poly) { cx += p[0]; cy += p[1]; n++; }
    if (!n) return 1;
    cx /= n; cy /= n;
    const a = C[(N - 6) % N], c0 = C[0], b2 = C[6 % N];
    let tx = b2.x - a.x, ty = b2.y - a.y;
    const l = Math.hypot(tx, ty) || 1; tx /= l; ty /= l;
    const nx = -ty, ny = tx; // left of travel
    const dot = (cx - c0.x) * nx + (cy - c0.y) * ny;
    return dot >= 0 ? 1 : -1;
  } catch (_) { return 1; }
}

async function runStage(name, subs) {
  let src = codes[name];
  for (const [token, value] of Object.entries(subs)) src = src.split(token).join(value);
  return page.evaluate(async (s) => {
    const runner = eval("(async () => {" + s + "})");
    return await runner();
  }, src);
}

const failures = [];
const stages = [
  ["fetch-buildings", { __TRACK_ID__: TRACK_ID }],
  ["fetch-terrain", { __TRACK_ID__: TRACK_ID }],
  ["fetch-trees", { __TRACK_ID__: TRACK_ID }],
];
for (const [name, subs] of stages) {
  console.log(`=== ${name} (${TRACK_ID}) ===`);
  try {
    const r = await runStage(name, subs);
    console.log(`${name} ok: ` + JSON.stringify(r)?.slice(0, 300));
  } catch (e) {
    failures.push(name);
    console.error(`${name} FAILED: ${e.message}`);
  }
}
// trackside last (needs buildings for pit side)
console.log(`=== fetch-trackside (${TRACK_ID}) ===`);
try {
  const sign = pitSignFromBuildings();
  console.log(`pit sign: ${sign > 0 ? "+1 (garages left)" : "-1 (garages right)"}`);
  const r = await runStage("fetch-trackside", { __TRACK_ID__: TRACK_ID, __PIT_SIGN__: String(sign) });
  console.log(`fetch-trackside ok: ` + JSON.stringify(r)?.slice(0, 300));
} catch (e) {
  failures.push("fetch-trackside");
  console.error(`fetch-trackside FAILED: ${e.message}`);
}
await browser.close();

for (const [p, c] of textOutputs) {
  const dest = path.join(rootDir, "data", path.basename(p));
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.writeFile(dest, c);
  console.log(`wrote data/${path.basename(p)} (${c.length} bytes)`);
}
// Commit after EVERY track so a job timeout mid-batch cannot lose finished
// work (the workflow's final commit step then becomes a no-op). Best-effort:
// checkout persists credentials, so git push works here; failures are logged
// and the final workflow commit still catches everything.
try {
  execSync(`git add data/ && git commit -m "Make3D outputs: ${TRACK_ID} [skip ci]" && git push`, { cwd: rootDir, stdio: "inherit" });
  console.log(`committed outputs for ${TRACK_ID}`);
} catch (e) {
  console.log(`per-track commit skipped for ${TRACK_ID}: ${String(e.message || e).slice(0, 200)}`);
}
if (failures.length) {
  console.error(`FAILED stages for ${TRACK_ID}: ${failures.join(", ")}`);
  process.exit(1);
}
console.log(`Make3D complete for ${TRACK_ID}: ${textOutputs.size} outputs`);
