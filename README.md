# MTS Solution Viewer

A self-hosted web app to **browse, search, inspect and compare** the
automatically-computed moment-tensor (MT) solutions produced by the GeoNet MTS
pipeline.

It reads the pipeline's per-event output directories directly (the canonical
`{id}_output_results.json` + QuakeML + pre-rendered figures), builds a small
SQLite index for fast search/faceting, and serves three surfaces:

* **Browse / discover** — a map-first view of every event, each drawn as its
  **focal-mechanism beachball** (rendered client-side from the nodal planes,
  coloured by mechanism — no clustering), plus faceted search and Mw / depth /
  time range sliders. Hover for a tooltip; click a beachball to open the event.
* **Event detail** — beachball, nodal planes, principal axes, moment tensor,
  waveform-fit diagnostics, provenance, downloads, and a side-by-side comparison
  against GeoNet's official MT and Global CMT (where ingested).
* **Compare / export** — multi-solution agreement (Kagan angle, depth & Mw
  deltas), pairwise Kagan matrix, and bulk export in **QuakeML / CSV / GeoJSON /
  NDK** with per-event permalinks.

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

# Global CMT — download an NDK catalogue from globalcmt.org, then match by
# origin time (±60 s) + epicentral distance (±75 km):
python -m mtsweb.external gcmt jan76_dec2020.ndk
#   or fetch directly:
python -m mtsweb.external gcmt --url https://www.ldeo.columbia.edu/.../catalog.ndk
```

Both are incremental and safe to re-run. (GeoNet's FDSN *event* service does not
carry focal mechanisms, which is why the CSV is used.)

After ingesting, ~2,000 of our events gain a GeoNet side-by-side comparison
(Kagan angle, ΔDepth, ΔMw) in the event-detail view.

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
`mech=` (comma list), `quality=` (comma list), `has_external=1`.

---

## Deployment

The app is a standard ASGI application. For a long-lived service, run it behind
gunicorn with uvicorn workers (and optionally nginx):

```bash
gunicorn mtsweb.app:app -k uvicorn.workers.UvicornWorker -w 4 -b 0.0.0.0:8000
```

A nightly `python -m mtsweb.ingest` (cron) keeps the index current as the
pipeline emits new events — it only re-reads directories whose JSON changed.
