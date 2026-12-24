# Perchance batch runner

Runs the deterministic Perchance track generators (the `fetch-*.js` scripts)
headlessly in Chromium via Playwright, so batches can run in GitHub Actions
while your phone is locked and closed.

## How to run a batch

The workflow runs the generator for **every** track folder under `inputs/`
in one go — no per-track form. It triggers:

- **Manual:** repo **Actions** tab → **Run a generator batch** → **Run workflow**.
- **On push:** whenever a `perchance-batch-runner*.zip` or anything under
  `inputs/` is pushed to `main` (the job unpacks any zip first, then runs).
- **Weekly:** Mondays 01:00 UTC (safety net; if outputs are unchanged the
  commit step finds nothing to commit).

Each track is generated independently: if one fails, the rest still run and
their outputs are committed; the run is marked failed afterwards with the
list of failed tracks in the log. Outputs land in `data/` in this repo
(committed by `github-actions[bot]`).

## Layout

- `.github/workflows/run-generator.yml` — the manual-trigger workflow.
- `scripts/run-generator.mjs` — Playwright harness. Loads a generator script
  into headless Chromium with a small `fs` shim:
  `fs.readTextFile` serves files from `inputs/<track_id>/`,
  `fs.writeTextFile` collects outputs, which are written to `data/`
  and committed back by the workflow.
- `generators/fetch-trees.js` — the tree generator (TRACK_ID is the token
  `__TRACK_ID__`, replaced at runtime). More generators can be added the
  same way: drop the script in `generators/`, replace its TRACK_ID with
  `__TRACK_ID__`, and extend the harness input map if it reads new files.
- `inputs/<track_id>/` — per-track inputs the generators read:
  `registration.json`, `<track_id>-simulation.json`,
  `<track_id>-buildings.json` (optional). Included: oulton-park,
  brands-hatch, canadian-tire-motorsport-park.
- `data/` — generated outputs (committed by the workflow).

## Notes

- Satellite tiles come from Esri World Imagery (z17), fetched live by the
  headless browser — network access in Actions is fine for this.
- Runs are deterministic per track: the generator seeds its RNG from the
  track id.
- Workflow permissions must allow write access for the commit-back step:
  repo **Settings → Actions → General → Workflow permissions →
  Read and write permissions**.
