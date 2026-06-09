# MTS Solution Viewer

A self-hosted web app to **browse, search, inspect and compare** the
automatically-computed moment-tensor (MT) solutions produced by the GeoNet MTS
pipeline.

It reads the pipeline's per-event output directories directly (the canonical
`{id}_output_results.json` + QuakeML + pre-rendered figures), builds a small
SQLite index for fast search/faceting, and serves three surfaces:

* **Browse / discover** — a map-first view of every event, each drawn as its
  **focal-mechanism beachball** (rendered client-side from the nodal planes —
  no clustering, larger magnitudes drawn on top), coloured by **mechanism or
  depth**, plus faceted search and Mw / depth / time range sliders. Hover for a
  tooltip; click a beachball to open the event. **Quality control is applied by
  default** (see below) — sub-standard solutions are filtered out unless you tick
  **"Show QC-failed"**. Every search has a **shareable permalink** (the full
  filter state lives in the URL — "Copy link to this search"). The three panels
  (filters · map · results) are **drag-resizable** (double-click a divider to
  reset); widths persist across sessions.
* **Event detail** — beachball, nodal planes, principal axes, moment tensor,
  waveform-fit diagnostics, provenance, downloads, and a side-by-side comparison
  against GeoNet's official MT and Global CMT (where ingested).
* **Compare / export** — multi-solution agreement (Kagan angle, depth & Mw
  deltas), pairwise Kagan matrix, and bulk export in **QuakeML / CSV / GeoJSON /
  NDK** with per-event permalinks.
* **Sandbox** — interactive analysis plots (**Highcharts**, zoom/tooltips,
  copyable SVG) over the currently-filtered catalogue: a **depth cross-section
  rendered as focal-mechanism beachballs** whose A–B profile you **draw directly
  on a map** (or drag the endpoints) with an adjustable swath half-width; a
  **depth distribution**; a **Gutenberg–Richter** plot with **b-value** (Aki MLE,
  Shi & Bolt error, max-curvature Mc); **magnitude vs time**; **cumulative
  seismicity rate**; **depth vs magnitude**; and a **mechanism breakdown**.
  Colour by **depth, mechanism, magnitude, variance reduction, azimuthal gap,
  station count or quality**; rich tooltips; and an **Export bar** to download
  each figure (**PNG / JPEG / SVG**) and its data (**CSV / JSON**) — all
  client-side, nothing leaves the browser. Colour by depth/Mw/VR/az-gap/… shows a
  matching **colour key**; a **Mw cutoff** thins dense sections (small events drop
  to dots, larger ones stay beachballs) with a live count; click any event to open
  it. The profile map is collapsible. (Highcharts is vendored locally; free for
  non-commercial use — swap in an open library if this becomes a commercial
  deployment. Cross-section beachballs are a fast canvas overlay that is
  **composited into the PNG/JPEG/SVG export**, so the exported figure matches the
  live view; CSV/JSON export carries the full per-event record — id, Mw, depth,
  along/across-profile distance, strike/dip/rake, VR, az-gap, quality, stations.)

The whole thing is one Python process — no Node build step, no external
services. The frontend is vanilla JS + Leaflet (vendored locally).

---

## Architecture

```mermaid
flowchart LR
    subgraph SRC["Pipeline output — /seis/MTS/output_local/25year_run (read-only)"]
        J["{id}_output_results.json<br/>(canonical record)"]
        Q["event_{id}_comprehensive.xml<br/>(QuakeML)"]
        FIG["{id}_focal.png · Waveform*.png<br/>StationMap · PDF · zip …"]
    end
    subgraph XCAT["External reference catalogues (optional)"]
        GN["GeoNet_CMT_solutions.csv<br/>(matched by PublicID)"]
        GC["Global CMT NDK<br/>(matched by time + distance)"]
    end

    J -->|"python -m mtsweb.ingest"| ING[["ingest ETL<br/>parse.py · geometry.py"]]
    Q -->|az-gap, misfit| ING
    ING --> DB[("data/mts.db<br/>SQLite index — rebuildable")]
    GN -->|"python -m mtsweb.external"| EXT[["external.py"]]
    GC --> EXT
    EXT --> DB

    DB --> API{{"FastAPI · mtsweb.app<br/>uvicorn"}}
    FIG -. "streamed in place<br/>/api/events/{id}/assets/{f}" .-> API
    API -->|"/api/* JSON · GeoJSON · CSV/NDK/QuakeML"| UI["Browser SPA (vanilla JS)<br/>Leaflet beachball map ·<br/>detail · compare · export"]

    classDef store fill:#1d3b53,stroke:#4aa8ff,color:#e6edf3;
    classDef proc fill:#2a2f45,stroke:#b07cd6,color:#e6edf3;
    class DB store;
    class ING,EXT,API proc;
```

A typical search request:

```mermaid
sequenceDiagram
    actor U as User
    participant SPA as Browser SPA
    participant API as FastAPI
    participant DB as SQLite

    U->>SPA: drag Mw slider / tick a mechanism facet
    SPA->>API: GET /api/events?mw_min=5&mech=REVERSE&…
    API->>DB: SELECT … WHERE … (+ facet COUNT GROUP BY)
    DB-->>API: rows + facet counts
    API-->>SPA: { events, total, facets }
    SPA->>API: GET /api/events.geojson?<same filters>
    API-->>SPA: FeatureCollection (with nodal planes)
    SPA->>SPA: beachballPaths(s,d,r) per event → canvas
    Note over SPA: list, facet counts and<br/>beachball map update together
    U->>SPA: click a beachball
    SPA->>API: GET /api/events/{id}
    API-->>SPA: detail + GeoNet/GCMT comparison (Kagan, ΔDepth, ΔMw)
```

* **`mtsweb/parse.py`** — tolerant parsing of the pipeline JSON (handles the
  `H:M:S` unpadded-seconds origin time, `length/plunge/azimuth` axis strings).
* **`mtsweb/geometry.py`** — strike/dip/rake → moment tensor, the **Kagan angle**
  between two double-couples (quaternion method, validated: conjugate planes → 0°,
  thrust vs normal → 90°), depth/Mw deltas.
* **`mtsweb/ingest.py`** — walks event dirs → `data/mts.db` (incremental).
* **`mtsweb/export.py`** — CSV / GeoJSON / merged-QuakeML / **NDK** (round-trips
  through `obspy.read_events(..., format="NDK")`).
* **`mtsweb/external.py`** — GeoNet & GCMT ingest for the comparison surface.
* **`mtsweb/app.py`** — FastAPI routes.

> **Note on the source data.** Mechanism geometry is driven by the pipeline's
> *nodal planes* (reliable). The JSON `moment_tensor` block has a known glitch
> (`mxz` duplicates `mxx`), so it is stored verbatim but not used for math; the
> authoritative tensor lives in each event's QuakeML.

---

## Quick start

```bash
cd /seis/MTS/mtsWeb

# 1. Build the index (first run ~1–3 min for ~6.5k events; re-runs are incremental)
python -m mtsweb.ingest                 # add --rebuild to start fresh

# 2. Launch the server
uvicorn mtsweb.app:app --host 0.0.0.0 --port 8000
#   …or: ./run.sh
```

Open <http://localhost:8000>.

### Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `MTS_DATA_ROOT` | `/seis/MTS/output_local/25year_run` | pipeline output root |
| `MTS_DB_PATH` | `mtsWeb/data/mts.db` | SQLite index location |
| `MTS_TILE_URL` | OpenStreetMap | basemap tiles (set empty to disable; point at an internal tile server for offline use) |
| `MTS_MAP_LAT` / `MTS_MAP_LON` / `MTS_MAP_ZOOM` | NZ | initial map view |

The basemap tiles are the only thing that touches the public internet at run
time. Everything else (Leaflet, the figures, the data) is served locally.

---

## Comparison against GeoNet official MT & Global CMT

These reference catalogues are **not** part of the pipeline output, so they are
ingested separately and matched to our events by origin time + epicentral
distance. Until you run them, the compare panels say *"no external solution"*.

```bash
# GeoNet official MTs — GeoNet_CMT_solutions.csv, matched to our events by the
# shared PublicID (exact match, no fuzzing). Fetches from GeoNet's GitHub:
python -m mtsweb.external geonet
#   …or from a local copy:
python -m mtsweb.external geonet /path/to/GeoNet_CMT_solutions.csv

# Global CMT — auto-download the catalogue (1976–2020 bundle + recent monthly
# files), region-filter to NZ, and match by origin time (±60 s) + distance (±75 km):
python -m mtsweb.external gcmt --auto
#   …or from a local / remote NDK file:
python -m mtsweb.external gcmt jan76_dec20.ndk
python -m mtsweb.external gcmt --url https://www.ldeo.columbia.edu/.../catalog.ndk
```

Both are incremental and safe to re-run. (GeoNet's FDSN *event* service does not
carry focal mechanisms, which is why the CSV is used.)

After ingesting, **~2,070 events gain a GeoNet** comparison and **~220 a Global
CMT** comparison (208 have both) — shown side-by-side with Kagan angle, ΔDepth
and ΔMw in the event-detail view.

---

## Quality control

Solutions that fail QC are **filtered out of the app by default** (nothing is
deleted — tick **"Show QC-failed"**, or pass `include_failed=1`, to reveal them;
the event-detail page always shows *why* a solution failed). A solution passes
only if it meets **all** hard criteria:

| Criterion | Default | Env override | Rationale |
|---|---|---|---|
| Plausible Mw | `≤ 8.0` | `MTS_QC_MAX_MW` | rejects the Mw 8–10 inversion artefacts |
| Stations | `≥ 8` | `MTS_QC_MIN_STATIONS` | few-station solutions overfit (high VR, wrong mechanism — empirically ~50° off GeoNet at ≤7 stations) |
| Variance reduction | `≥ 40 %` | `MTS_QC_MIN_VR` | standard waveform-fit floor (VR ≥ 0.4) |
| Azimuthal gap | `≤ 180°` | `MTS_QC_MAX_AZGAP` | coverage; poorly-sampled focal sphere is unreliable |

Low double-couple % (`< 30`, `MTS_QC_LOW_DC`) is shown as an **advisory** flag but
not excluded (a genuinely non-DC source can be real). With the defaults, **~51 %
of the catalogue passes** (the rest is dominated by poor azimuthal coverage and
sparse station counts). All thresholds are environment-tunable — no re-ingest
needed, just restart. The criteria live in `mtsweb/qc.py`.

---

## API (selected)

| Endpoint | Purpose |
|---|---|
| `GET /api/meta` | catalogue stats, extents, facet vocab, tile config |
| `GET /api/events?…` | filtered + sorted + paginated list **+ facet counts** |
| `GET /api/events.geojson?…` | all matching points for the map |
| `GET /api/events/{id}` | full detail + comparison + asset list |
| `GET /api/events/{id}/assets/{name}` | stream a figure / file (traversal-safe) |
| `GET /api/events/{id}/quakeml` | the event's QuakeML |
| `GET /api/kagan_matrix?ids=a,b,c` | pairwise Kagan angles |
| `GET /api/export?format=csv\|geojson\|ndk\|quakeml&…` | bulk export (filters **or** `ids=`) |

Filter params (shared by list / geojson / export): `q`, `bbox=W,S,E,N`,
`t0`,`t1`, `mw_min`,`mw_max`, `depth_min`,`depth_max`, `vr_min`, `azgap_max`,
`mech=` (comma list), `quality=` (comma list), `has_external=1`,
`include_failed=1` (disable the default QC gate and return everything).

---

## Deployment

The app is a standard ASGI application. For a long-lived service, run it behind
gunicorn with uvicorn workers (and optionally nginx):

```bash
gunicorn mtsweb.app:app -k uvicorn.workers.UvicornWorker -w 4 -b 0.0.0.0:8000
```

A nightly `python -m mtsweb.ingest` (cron) keeps the index current as the
pipeline emits new events — it only re-reads directories whose JSON changed.
