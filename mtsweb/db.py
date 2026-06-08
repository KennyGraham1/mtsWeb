"""SQLite index used for fast search / faceting / map rendering.

The catalogue is small (~6.5k events) so a single SQLite file is plenty and
keeps the app a single process with zero external services.  The pipeline's
per-event JSON remains the source of truth; this DB is a rebuildable index.
"""
from __future__ import annotations

import sqlite3
from pathlib import Path

from . import config

SCHEMA = """
CREATE TABLE IF NOT EXISTS events (
    event_id           TEXT PRIMARY KEY,
    origin_time        TEXT,
    origin_epoch       REAL,
    year               INTEGER,
    latitude           REAL,
    longitude          REAL,
    depth_km           REAL,
    mw                 REAL,
    ml                 REAL,
    region             TEXT,
    mechanism_type     TEXT,
    mech_bucket        TEXT,
    dc_pct             REAL,
    clvd_pct           REAL,
    np1_strike         REAL, np1_dip REAL, np1_rake REAL,
    np2_strike         REAL, np2_dip REAL, np2_rake REAL,
    t_len REAL, t_plunge REAL, t_az REAL,
    p_len REAL, p_plunge REAL, p_az REAL,
    n_len REAL, n_plunge REAL, n_az REAL,
    mxx REAL, myy REAL, mzz REAL, mxy REAL, mxz REAL, myz REAL,
    scalar_moment      REAL,
    variance_reduction REAL,
    kagan_angle        REAL,
    omega_angle        REAL,
    confidence_score   REAL,
    quality_label      TEXT,
    n_stations         INTEGER,
    stations_used      TEXT,
    az_gap             REAL,
    used_phase_count   INTEGER,
    used_station_count INTEGER,
    standard_error     REAL,
    misfit             REAL,
    has_focal_png      INTEGER DEFAULT 0,
    has_summary_html   INTEGER DEFAULT 0,
    has_summary_pdf    INTEGER DEFAULT 0,
    has_quakeml        INTEGER DEFAULT 0,
    has_waveform_fit   INTEGER DEFAULT 0,
    has_archive_zip    INTEGER DEFAULT 0,
    dir_path           TEXT,
    ingested_at        TEXT
);
CREATE INDEX IF NOT EXISTS ix_events_epoch  ON events(origin_epoch);
CREATE INDEX IF NOT EXISTS ix_events_mw     ON events(mw);
CREATE INDEX IF NOT EXISTS ix_events_depth  ON events(depth_km);
CREATE INDEX IF NOT EXISTS ix_events_mech   ON events(mechanism_type);
CREATE INDEX IF NOT EXISTS ix_events_qual   ON events(quality_label);
CREATE INDEX IF NOT EXISTS ix_events_vr     ON events(variance_reduction);
CREATE INDEX IF NOT EXISTS ix_events_latlon ON events(latitude, longitude);

CREATE TABLE IF NOT EXISTS external_solutions (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id      TEXT,
    source        TEXT,          -- 'GEONET_MT' | 'GCMT'
    ext_id        TEXT,
    origin_time   TEXT,
    origin_epoch  REAL,
    latitude      REAL,
    longitude     REAL,
    depth_km      REAL,
    mw            REAL,
    np1_strike REAL, np1_dip REAL, np1_rake REAL,
    np2_strike REAL, np2_dip REAL, np2_rake REAL,
    scalar_moment REAL,
    raw_json      TEXT,
    ingested_at   TEXT,
    UNIQUE(event_id, source)
);
CREATE INDEX IF NOT EXISTS ix_ext_event ON external_solutions(event_id);

CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT
);
"""


def connect(path: Path | None = None, *, read_only: bool = False) -> sqlite3.Connection:
    """Open the SQLite index. Read-only mode is used by the web server."""
    p = Path(path or config.DB_PATH)
    if read_only:
        conn = sqlite3.connect(f"file:{p}?mode=ro", uri=True, check_same_thread=False)
    else:
        p.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(p)
        conn.execute("PRAGMA journal_mode=WAL")
    conn.row_factory = sqlite3.Row
    return conn


def init_schema(conn: sqlite3.Connection) -> None:
    conn.executescript(SCHEMA)
    conn.commit()


def set_meta(conn: sqlite3.Connection, key: str, value: str) -> None:
    conn.execute(
        "INSERT INTO meta(key, value) VALUES(?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        (key, str(value)),
    )


def get_meta(conn: sqlite3.Connection, key: str, default=None):
    row = conn.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    return row["value"] if row else default
