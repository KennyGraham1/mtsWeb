"""Central configuration. Everything is overridable via environment variables so
the app stays portable across machines without code edits."""
from __future__ import annotations

import os
from pathlib import Path

# Root of this project (…/mtsWeb)
PROJECT_ROOT = Path(__file__).resolve().parent.parent

# Where the MTS pipeline writes its per-event output directories.
DATA_ROOT = Path(os.environ.get("MTS_DATA_ROOT", "/seis/MTS/output_local/25year_run"))

# SQLite index built by `python -m mtsweb.ingest`.
DB_PATH = Path(os.environ.get("MTS_DB_PATH", PROJECT_ROOT / "data" / "mts.db"))

# Static frontend assets shipped with the app.
STATIC_DIR = Path(__file__).resolve().parent / "static"

# Basemap tiles. Defaults to OpenStreetMap (needs outbound internet in the
# browser). Override MTS_TILE_URL to point at an internal tile server, or set it
# empty to render points on a plain background with no basemap.
TILE_URL = os.environ.get(
    "MTS_TILE_URL", "https://tile.openstreetmap.org/{z}/{x}/{y}.png"
)
TILE_ATTRIBUTION = os.environ.get(
    "MTS_TILE_ATTRIBUTION", "© OpenStreetMap contributors"
)

# Map default view (roughly centred on New Zealand).
MAP_CENTER = (float(os.environ.get("MTS_MAP_LAT", "-41.0")),
              float(os.environ.get("MTS_MAP_LON", "174.0")))
MAP_ZOOM = int(os.environ.get("MTS_MAP_ZOOM", "5"))

# Files inside an event directory that we never expose through the asset route.
ASSET_DENYLIST = {".env"}


def event_dir(event_id: str) -> Path:
    """Absolute path to a single event's output directory."""
    return DATA_ROOT / event_id


# --- Quality-control thresholds ---------------------------------------------
# A solution must meet ALL hard criteria below to "pass" QC. Failing solutions
# are filtered out of the app by default (a "Show QC-failed" toggle reveals them;
# nothing is ever deleted). Defaults are research/literature-backed; override any
# via environment variable to tune strictness without touching code or the index.
QC_MAX_MW = float(os.environ.get("MTS_QC_MAX_MW", "8.0"))          # physical plausibility
QC_MIN_STATIONS = int(os.environ.get("MTS_QC_MIN_STATIONS", "8"))  # few-station = overfit
QC_MIN_VR = float(os.environ.get("MTS_QC_MIN_VR", "40"))           # fit quality (VR>=0.4)
QC_MAX_AZGAP = float(os.environ.get("MTS_QC_MAX_AZGAP", "180"))    # azimuthal coverage
QC_LOW_DC = float(os.environ.get("MTS_QC_LOW_DC", "30"))           # advisory flag only (CLVD)
