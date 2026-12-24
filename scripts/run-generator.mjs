// Headless runner: executes a Perchance fetch-*.js generator inside
// Chromium (Playwright) with a tiny fs shim, so the exact browser-canvas
// code paths (OffscreenCanvas, createImageBitmap, fetch) run unchanged.
//
//   fs.readTextFile(path)  -> served from inputs/<TRACK_ID>/ (this repo)
//   fs.writeTextFile(path) -> collected, then written to data/<basename>
//
// Env: GENERATOR (e.g. "trees"), TRACK_ID (e.g. "oulton-park").
import { chromium } from "playwright";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const GENERATOR = process.env.GENERATOR || "trees";
const TRACK_ID = process.env.TRACK_ID || "";
if (!/^[a-z0-9-]+$/.test(TRACK_ID)) {
  console.error(`Invalid TRACK_ID: ${JSON.stringify(TRACK_ID)}`);
  process.exit(1);
}
const genPath = path.join(rootDir, "generators", `fetch-${GENERATOR}.js`);
const code = await fsp.readFile(genPath, "utf8");
const inputsDir = path.join(rootDir, "inputs", TRACK_ID);

async function readInputFile(name) {
  try {
    return await fsp.readFile(path.join(inputsDir, name), "utf8");
  } catch (_) {
    return null;
  }
}
const inputFiles = {
  "registration.json": await readInputFile("registration.json"),
  simulation: await readInputFile(`${TRACK_ID}-simulation.json`),
  buildings: await readInputFile(`${TRACK_ID}-buildings.json`),
};
if (!inputFiles["registration.json"] || !inputFiles.simulation) {
  console.error(`Missing required inputs under inputs/${TRACK_ID}/ (registration.json + ${TRACK_ID}-simulation.json).`);
  process.exit(1);
}

const outputs = new Map();
const browser = await chromium.launch({ args: ["--no-sandbox"] });
const page = await browser.newPage();
page.setDefaultTimeout(10 * 60 * 1000);
page.on("console", (msg) => console.log(`[page:${msg.type()}] ${msg.text()}`));
page.on("pageerror", (err) => console.error("[pageerror]", err.message));

await page.setContent("<!doctype html><title>generator-runner</title><body></body>");
await page.exposeFunction("__readInput", async (p) => {
  if (p.endsWith("registration.json")) return inputFiles["registration.json"];
  if (p.includes("-simulation.json")) return inputFiles.simulation;
  if (p.includes("-buildings.json")) {
    if (inputFiles.buildings == null) throw new Error("ENOENT: buildings input not present");
    return inputFiles.buildings;
  }
  throw new Error("ENOENT: " + p);
});
await page.exposeFunction("__writeOutput", async (p, contents) => {
  outputs.set(p, contents);
});

const result = await page.evaluate(async ({ code, trackId }) => {
  window.fs = {
    readTextFile: async (p) => window.__readInput(p),
    writeTextFile: async (p, c) => window.__writeOutput(p, c),
  };
  const src = code.split("__TRACK_ID__").join(trackId);
  const runner = eval("(async () => {" + src + "})");
  return await runner();
}, { code, trackId: TRACK_ID });
await browser.close();

if (!outputs.size) {
  console.error("Generator produced no outputs.");
  process.exit(1);
}
const dataDir = path.join(rootDir, "data");
await fsp.mkdir(dataDir, { recursive: true });
for (const [p, contents] of outputs) {
  const outPath = path.join(dataDir, path.basename(p));
  await fsp.writeFile(outPath, contents);
  console.log(`wrote ${path.relative(rootDir, outPath)} (${contents.length} bytes)`);
}
console.log("RESULT " + JSON.stringify(result));
