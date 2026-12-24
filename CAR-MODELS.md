# Car model generation (headless, GitHub Actions)

`scripts/run-car-models.mjs` generates procedural 3D-model parameters for every
car in `shared/car-physics-data.js` (2,285 cars) → `data/car-models.json`.

Per car:
1. **Reference imagery** — finds the model-core article image on Wikipedia
   (fallback: Wikimedia Commons search), with licence metadata.
2. **Image analysis** (headless Chromium canvas) — subject bbox, dominant
   colour, cabin (greenhouse) span, with a confidence gate. Photos that fill
   the frame or have no readable profile are **not** trusted for proportions.
3. **Archetype** — body style from name keywords + dimensions
   (sedan/hatch/coupe/roadster/wagon/suv/kei/van/pickup/supercar/muscle).
4. **Fallback chain** (`fallback` field per car):
   - `image` — own model imagery analysed confidently
   - `model-variant` — sibling variant of the same model had confident imagery
   - `similar-variant` — nearest similar car (make/archetype/dimensions/year)
     with imagery; its cabin/aero/lamp features are reused (`basedOn` = donor ref)
   - `generic` — archetype defaults only

Renderer contract per car: `{ arch, fallback, basedOn, img:{page,url,licence},
car:{L,W,H,wheelbase}, cabin:[a,b] (fractions of length from front bumper),
wheels:{d,w}, aero:{spoiler,skirt}, lamps:{front,rear}, colourHint, conf }`.

The run is resumable (already-generated refs are skipped) and commits
`data/car-models.json` after every 150 cars. Progress (done/total %, elapsed,
ETA, fallback counts) is written to the job summary each chunk.

Trigger: upload `car-model-package*.zip` at the repo root, or use
Actions → "Run car model generation" → Run workflow.
