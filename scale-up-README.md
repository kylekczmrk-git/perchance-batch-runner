# RT3 Track Scale-Up Workflow — design + output map

This folder holds a ready-to-install GitHub Actions workflow that automates as much as
possible of bringing every RT3 track up to full Oulton Park graphical spec. It is designed
for the batch repo `kylekczmrk-git/perchance-batch-runner` and builds directly on the two
existing workflows (`run-pipeline.yml` and `run-make3d.yml`), reusing their generators.

## Install

Copy these two files into the batch repo:

| Here | Batch repo |
|---|---|
| `src/github-scaleup/scale-up.yml` | `.github/workflows/scale-up.yml` |
| `src/github-scaleup/scripts/scale-up.mjs` | `scripts/scale-up.mjs` |

The workflow installs `sharp` itself. Add an optional repository secret `HF_TOKEN`
(HuggingFace access token with Inference Providers permission) to enable visual checks.

## What it does (per track)

1. **Selects tracks** by `scope`, skipping the 3 deferred drag strips
   (`santa-pod-raceway`, `crail-raceway`, `melbourne-raceway`) and any track already
   marked `pass` / `pass-generic` in its `qa.json`, so reruns resume cleanly.
2. **Auto-configures T1–T9** (`pipeline-inputs/<id>/config.json`) from an existing config
   or a Wikidata / Nominatim centre lookup. Auto-generated configs land in
   `scaleup-inputs/<id>/config.json` for review before the next run.
3. **Runs T1–T9** via `scripts/run-pipeline.mjs` with numeric QA gates
   (headline width 10–18 m, valid site fraction, ±360° turn total on all centreline
   arrays, σ5/σ20 length ratio, lap-time ordering) and up to `max_trials` Q4 classifier
   variants from the documented ladder. Every trial's bundle, numbers and log are kept.
4. **Visual QA of pipeline crops** via the HuggingFace VLM on `qa-width-straight-median.png`
   and `qa-overlay.png` — "is the width tick on the tarmac?" and "does the overlay follow
   the ribbon?" — with a confidence threshold of 0.6. Numeric gates still run if no
   `HF_TOKEN` is set.
5. **Registration + Make3D**: uses `pipeline-work/<id>/registration.json` or derives a
   centroid `frameRT3` into `make3d-inputs/<id>/registration.json`, then runs
   `scripts/run-make3d.mjs` (buildings → terrain → trackside → trees).
6. **Photo evidence + VLM classification** (when `HF_TOKEN` is set): fetches up to 6
   Wikimedia Commons photos by circuit name, builds a labelled contact sheet, fetches a
   3×3 Esri z19 satellite contact sheet centred on the circuit, and asks the VLM for
   building archetypes, roof types, pit side, and visible trackside specials. Results
   with confidence ≥ 0.7 update `data/<id>-buildings.json` (`meta.texturePass`,
   `meta.vlmPhoto`, `meta.vlmSat`, roof flags) after backing up the previous files.
7. **Audits outputs**: building clearance ≥ 2 m (vertex-to-boundary), terrain profile
   length == centreline length, non-zero trees, plus counts and gantries. Writes one
   `qa.json` per track.
8. **Updates `manifest.json`** with `id`, `label`, `make3d: true`, `satFrame` (from
   registration), and a `qa` summary for every passing track. RT3's init already merges
   manifest entries into the track select, `R3_SAT_FRAMES`, and `R3_TEXTURE_TRACKS`, so
   **no `index.html` edits are needed per track**.

## Triggering

`workflow_dispatch` inputs:

| Input | Default | Meaning |
|---|---|---|
| `scope` | `all` | `unbuilt` (59), `missing-3d` (9), `photo-qa` (90), `single`, or `all` (162) |
| `tracks` | empty | Optional comma-separated IDs; overrides `scope` |
| `chunk_size` | `20` | Max tracks per run; rerun to continue |
| `max_minutes` | `300` | Clean stop before the 360-min job timeout |
| `use_vlm` | `true` | Enable HuggingFace VLM steps (needs `HF_TOKEN`) |
| `hf_model` | `Qwen/Qwen2.5-VL-7B-Instruct` | Any VLM on HF Inference Providers |
| `max_trials` | `2` | Extra Q4 classifier attempts after the standard one |
| `dry_run` | `false` | Only list selected tracks; no data or commits |

Also auto-triggers on pushes to `scaleup-inputs/**` (so you can pre-stage configs).

## Exact output map — where to find everything when it finishes

### Committed to the batch repo (`git log` / raw.githubusercontent.com)

| Path | Contents |
|---|---|
| `data/<id>-simulation.json` | Accepted T1–T9 bundle (centreline, width profile, racing line, lap times) |
| `data/<id>-buildings.json` | OSM footprints + classes/heights; `meta.texturePass` / `meta.vlmPhoto` when VLM-informed |
| `data/<id>-terrain.json` | 10 m heightfield + corridor-blended track profile |
| `data/<id>-trackside.json` | Props within 20 m + gantries |
| `data/<id>-trees.json` | Satellite canopy mask trees (≤ 2,500) |
| `pipeline-work/<id>/registration.json` | `frameRT3` satellite registration (`lat0`, `lon0`, `kx`, `ky`) |
| `pipeline-work/<id>/width-measurements.json` | Per-site width classifier measurements |
| `pipeline-work/<id>/qa-overlay.png`, `qa-start-crop.png`, `qa-width-*.png` | T1–T9 visual QA crops (`median`, `straight-median`, `widest`) |
| `pipeline-inputs/<id>/config.json` | Exact config used for the accepted bundle (including classifier trial) |
| `scaleup-inputs/<id>/config.json` | Auto-generated centre/config awaiting human review (if no config existed) |
| `make3d-inputs/<id>/registration.json` | Registration fed to `run-make3d.mjs` |
| `scaleup-reports/<id>/qa.json` | **Final per-track verdict**: `status`, `metrics`, `problems`, `vlmVerified` |
| `scaleup-reports/<id>/qa` | `vlm-qa.json` (crop verdicts), `vlm.json` (photo/satellite evidence), `refs.json`, `refs/ref-*.jpg`, `contact-photos.png`, `sat-contact.png`, `sat-z19-*.jpg` |
| `scaleup-reports/<id>/trials/` | `trial-<n>.json`, `trial-<n>.log`, `summary.json` — every classifier attempt |
| `scaleup-reports/<id>/prev-<kind>.json` | Backup of pre-VLM Make3D outputs (for rollback) |
| `scaleup-reports/<id>/make3d.log` | Full Make3D chain log |
| `scaleup-reports/summary-<run_id>.json` | Batch run summary + per-track stage list |
| `scaleup-reports/OUTPUTS.md` | Short pointer file committed into the repo |
| `scaleup-failures.txt` | One line per blocked/failed track with reason |
| `manifest.json` | Master list of all complete tracks; `satFrame` + `make3d: true` + `qa` |

### GitHub Actions run UI (not committed)

- **Job Summary** (`$GITHUB_STEP_SUMMARY`): processed count, added-to-manifest count,
  elapsed minutes, and a per-track status table.
- **Artifact `scaleup-qa-<run_id>`**: zip of `scaleup-reports/` plus every
  `pipeline-work/*/qa-*.png`, retained 90 days. This is the fastest place to inspect
  photos, contact sheets, VLM responses and QA crops without cloning.

### Reading `qa.json` status

| Status | Meaning |
|---|---|
| `pass` | All numeric gates + output audits passed; VLM photo evidence confidence ≥ 0.7 |
| `pass-generic` | All numeric/audits passed, but photo evidence was absent or low confidence — generic classifier (still manifest-enabled) |
| `needs-review` | Output audit flagged a problem (e.g. building clearance < 2 m, profile mismatch) |
| `blocked` | T1–T9 or Make3D failed; see `reason`, `trials/summary.json`, and `trials/trial-*.log` |

## What still cannot be fully automated

- **The one-line GPU ground rollout** lives in the Perchance generator's `index.html`
  (`window.R3_SAT_GPU_ALL = true`) — GitHub Actions cannot push to Perchance.
- **Final live-preview visual sign-off** (how buildings, trees, props and the GPU warp
  look together in RT3) happens in the Perchance preview.
- **VLM reliability**: photo/satellite classifications are evidence, not ground truth.
  Auto-generated `scaleup-inputs/<id>/config.json` and `vlm.json` exist so ambiguous
  tracks can be reviewed and corrected, then re-run with `tracks=<id>`.
- **Auto-centre lookups** can pick the wrong Wikidata entity for homonymous names; check
  `scaleup-inputs/<id>/config.json` and the `qa-overlay.png` for any track that blocks
  at T1–T9, or pre-stage a correct `config.json` before dispatching.

## HuggingFace cost / rate limits

Each VLM-enabled track uses roughly 2–4 image calls (2 QA crops + 1 photo contact sheet
+ 1 satellite contact sheet). 162 tracks ≈ 400–650 calls. Free HF Inference API tokens
have per-hour limits and cold-start 503s (the workflow backs off and retries 503/429 up
to 5 times). For a full 162-track run, use a paid Inference Endpoint or raise the
token's quota, or dispatch in `chunk_size: 20` batches. `use_vlm: false` runs the whole
pipeline with numeric QA only (no photo evidence; results become `pass-generic`).
