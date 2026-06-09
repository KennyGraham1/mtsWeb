"""FastAPI backend for the Moment Tensor Solution Viewer.

Serves a JSON API over the SQLite index plus the pipeline's per-event static
assets (beachballs, waveform-fit images, QuakeML, PDFs) straight from disk, and
the single-page frontend in ``static/``.

Run:  uvicorn mtsweb.app:app --host 0.0.0.0 --port 8000
"""
from __future__ import annotations

import datetime as _dt
import json
import sqlite3
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import (FileResponse, HTMLResponse, JSONResponse,
                               PlainTextResponse)
from fastapi.staticfiles import StaticFiles

from . import config, db, export, qc
from .geometry import solution_deltas

app = FastAPI(title="MTS Solution Viewer", version="0.1.0")

# Columns returned in list/map responses (compact) vs full detail.
LIST_COLUMNS = [
    "event_id", "origin_time", "origin_epoch", "latitude", "longitude",
    "depth_km", "mw", "ml", "region", "mechanism_type", "mech_bucket",
    "quality_label", "variance_reduction", "az_gap", "n_stations",
    "np1_strike", "np1_dip", "np1_rake", "has_focal_png",
]

SORT_FIELDS = {"time": "origin_epoch", "mw": "mw", "depth": "depth_km",
               "vr": "variance_reduction", "quality": "quality_label",
               "azgap": "az_gap"}

# Compact column set for the map's GeoJSON — only what the beachball layer needs.
MAP_COLUMNS = ["event_id", "latitude", "longitude", "depth_km", "mw",
               "mechanism_type", "origin_time", "n_stations",
               "quality_label", "variance_reduction", "az_gap",
               "np1_strike", "np1_dip", "np1_rake"]


# --------------------------------------------------------------------------- #
# DB helpers
# --------------------------------------------------------------------------- #
def get_db() -> sqlite3.Connection:
    if not Path(config.DB_PATH).exists():
        raise HTTPException(503, "Index not built. Run: python -m mtsweb.ingest")
    return db.connect(read_only=True)


def _parse_time(v: Optional[str]) -> Optional[float]:
    """Accept either an epoch float or an ISO/date string -> epoch seconds."""
    if v is None or v == "":
        return None
    try:
        return float(v)
    except ValueError:
        pass
    for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%d", "%Y/%m/%d", "%Y"):
        try:
            return _dt.datetime.strptime(v, fmt).replace(
                tzinfo=_dt.timezone.utc).timestamp()
        except ValueError:
            continue
    return None


def build_filters(q) -> tuple[str, list]:
    """Translate query params into a SQL WHERE clause + args list."""
    clauses, args = [], []
    bbox = q.get("bbox")
    if bbox:
        try:
            min_lon, min_lat, max_lon, max_lat = (float(x) for x in bbox.split(","))
            clauses.append("longitude BETWEEN ? AND ? AND latitude BETWEEN ? AND ?")
            args += [min_lon, max_lon, min_lat, max_lat]
        except ValueError:
            pass
    t0, t1 = _parse_time(q.get("t0")), _parse_time(q.get("t1"))
    if t0 is not None:
        clauses.append("origin_epoch >= ?"); args.append(t0)
    if t1 is not None:
        clauses.append("origin_epoch <= ?"); args.append(t1)
    for key, col, op in (("mw_min", "mw", ">="), ("mw_max", "mw", "<="),
                         ("depth_min", "depth_km", ">="),
                         ("depth_max", "depth_km", "<="),
                         ("vr_min", "variance_reduction", ">="),
                         ("azgap_max", "az_gap", "<=")):
        v = q.get(key)
        if v not in (None, ""):
            try:
                args.append(float(v)); clauses.append(f"{col} {op} ?")
            except ValueError:
                pass
    mech = q.get("mech")
    if mech:
        vals = [m for m in mech.split(",") if m]
        if vals:
            clauses.append(f"mechanism_type IN ({','.join('?' for _ in vals)})")
            args += vals
    quality = q.get("quality")
    if quality:
        vals = [m for m in quality.split(",") if m]
        if vals:
            clauses.append(f"quality_label IN ({','.join('?' for _ in vals)})")
            args += vals
    text = q.get("q")
    if text:
        clauses.append("(event_id LIKE ? OR region LIKE ?)")
        args += [f"%{text}%", f"%{text}%"]
    if q.get("has_external") in ("1", "true", "yes"):
        clauses.append(
            "event_id IN (SELECT event_id FROM external_solutions)")
    # Quality control: solutions that fail QC are filtered out by default.
    # `include_failed=1` disables the QC gate and shows everything.
    if q.get("include_failed") not in ("1", "true", "yes"):
        clauses.append(qc.sql_pass_clause())
    where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
    return where, args


# --------------------------------------------------------------------------- #
# Metadata / facets
# --------------------------------------------------------------------------- #
@app.get("/api/meta")
def api_meta():
    conn = get_db()
    try:
        extent = json.loads(db.get_meta(conn, "extent", "{}"))
        mechs = [r["mechanism_type"] for r in conn.execute(
            "SELECT mechanism_type, COUNT(*) c FROM events "
            "WHERE mechanism_type IS NOT NULL GROUP BY mechanism_type ORDER BY c DESC")]
        quals = [r["quality_label"] for r in conn.execute(
            "SELECT quality_label, COUNT(*) c FROM events "
            "WHERE quality_label IS NOT NULL GROUP BY quality_label ORDER BY c DESC")]
        n_ext = conn.execute(
            "SELECT COUNT(DISTINCT event_id) c FROM external_solutions").fetchone()["c"]
        qc_pass = conn.execute(
            f"SELECT COUNT(*) c FROM events WHERE {qc.sql_pass_clause()}").fetchone()["c"]
        return {
            "event_count": int(db.get_meta(conn, "event_count", "0")),
            "qc": {"thresholds": qc.thresholds(), "pass_count": qc_pass},
            "last_ingest": db.get_meta(conn, "last_ingest"),
            "extent": extent,
            "mechanism_types": mechs,
            "quality_labels": quals,
            "external_event_count": n_ext,
            "tile_url": config.TILE_URL,
            "tile_attribution": config.TILE_ATTRIBUTION,
            "map_center": list(config.MAP_CENTER),
            "map_zoom": config.MAP_ZOOM,
        }
    finally:
        conn.close()


# --------------------------------------------------------------------------- #
# Search / list
# --------------------------------------------------------------------------- #
@app.get("/api/events")
def api_events(request: Request,
               limit: int = Query(200, le=5000),
               offset: int = 0,
               sort: str = "time",
               order: str = "desc"):
    conn = get_db()
    try:
        where, args = build_filters(request.query_params)
        total = conn.execute(
            f"SELECT COUNT(*) c FROM events{where}", args).fetchone()["c"]
        sort_col = SORT_FIELDS.get(sort, "origin_epoch")
        direction = "ASC" if order.lower() == "asc" else "DESC"
        cols = ",".join(LIST_COLUMNS)
        rows = conn.execute(
            f"SELECT {cols} FROM events{where} "
            f"ORDER BY {sort_col} {direction} LIMIT ? OFFSET ?",
            args + [limit, offset]).fetchall()
        # Facet counts under the active filter (for the sidebar).
        facets = {"mechanism_type": {}, "quality_label": {}}
        for r in conn.execute(
                f"SELECT mechanism_type, COUNT(*) c FROM events{where} "
                f"GROUP BY mechanism_type", args):
            facets["mechanism_type"][r["mechanism_type"] or "unknown"] = r["c"]
        for r in conn.execute(
                f"SELECT quality_label, COUNT(*) c FROM events{where} "
                f"GROUP BY quality_label", args):
            facets["quality_label"][r["quality_label"] or "unknown"] = r["c"]
        return {"total": total, "count": len(rows), "offset": offset,
                "events": [dict(r) for r in rows], "facets": facets}
    finally:
        conn.close()


@app.get("/api/events.geojson")
def api_events_geojson(request: Request, limit: int = Query(20000, le=50000)):
    conn = get_db()
    try:
        where, args = build_filters(request.query_params)
        cols = ",".join(MAP_COLUMNS)
        rows = conn.execute(
            f"SELECT {cols} FROM events{where} LIMIT ?", args + [limit]).fetchall()
        # Compact FeatureCollection — only the fields the map needs.
        features = []
        for r in rows:
            if r["longitude"] is None or r["latitude"] is None:
                continue
            features.append({
                "type": "Feature",
                "geometry": {"type": "Point", "coordinates": [r["longitude"], r["latitude"]]},
                "properties": {k: r[k] for k in MAP_COLUMNS if k not in ("latitude", "longitude")},
            })
        return JSONResponse({"type": "FeatureCollection", "features": features})
    finally:
        conn.close()


# --------------------------------------------------------------------------- #
# Event detail + comparison
# --------------------------------------------------------------------------- #
def _event_row(conn, event_id: str) -> dict:
    row = conn.execute(
        "SELECT * FROM events WHERE event_id=?", (event_id,)).fetchone()
    if row is None:
        raise HTTPException(404, f"No event {event_id}")
    d = dict(row)
    try:
        d["stations_used"] = json.loads(d.get("stations_used") or "[]")
    except (TypeError, json.JSONDecodeError):
        d["stations_used"] = []
    return d


def _solution_view(d: dict) -> dict:
    """Pull the (strike,dip,rake)/depth/mw triple used for comparison."""
    return {"np1": (d.get("np1_strike"), d.get("np1_dip"), d.get("np1_rake"))
            if d.get("np1_strike") is not None else None,
            "depth": d.get("depth_km"), "mw": d.get("mw")}


def _compare(conn, d: dict) -> list[dict]:
    """Agreement of each external solution against our solution."""
    ours = _solution_view(d)
    out = []
    for ext in conn.execute(
            "SELECT * FROM external_solutions WHERE event_id=?", (d["event_id"],)):
        e = dict(ext)
        theirs = {"np1": (e.get("np1_strike"), e.get("np1_dip"), e.get("np1_rake"))
                  if e.get("np1_strike") is not None else None,
                  "depth": e.get("depth_km"), "mw": e.get("mw")}
        out.append({"source": e["source"], "ext_id": e.get("ext_id"),
                    "solution": theirs, "deltas": solution_deltas(ours, theirs)})
    return out


def _assets(event_id: str) -> list[dict]:
    edir = config.event_dir(event_id)
    if not edir.is_dir():
        return []
    items = []
    for p in sorted(edir.iterdir()):
        if p.is_file() and p.name not in config.ASSET_DENYLIST:
            items.append({"name": p.name, "size": p.stat().st_size,
                          "url": f"/api/events/{event_id}/assets/{p.name}"})
    return items


@app.get("/api/events/{event_id}")
def api_event_detail(event_id: str):
    conn = get_db()
    try:
        d = _event_row(conn, event_id)
        return {"event": d, "comparison": _compare(conn, d),
                "qc": qc.evaluate(d),
                "assets": _assets(event_id),
                "beachball_url": (f"/api/events/{event_id}/assets/{event_id}_focal.png"
                                  if d.get("has_focal_png") else None),
                "quakeml_url": (f"/api/events/{event_id}/quakeml"
                                if d.get("has_quakeml") else None)}
    finally:
        conn.close()


@app.get("/api/events/{event_id}/compare")
def api_event_compare(event_id: str):
    conn = get_db()
    try:
        return {"event_id": event_id, "comparison": _compare(conn, _event_row(conn, event_id))}
    finally:
        conn.close()


@app.get("/api/kagan_matrix")
def api_kagan_matrix(ids: str):
    """Pairwise Kagan angles among a set of our own solutions (compare view)."""
    from .geometry import kagan_angle
    id_list = [i for i in ids.split(",") if i][:30]
    conn = get_db()
    try:
        sdr = {}
        for eid in id_list:
            row = conn.execute(
                "SELECT np1_strike, np1_dip, np1_rake FROM events WHERE event_id=?",
                (eid,)).fetchone()
            if row and row["np1_strike"] is not None:
                sdr[eid] = (row["np1_strike"], row["np1_dip"], row["np1_rake"])
        matrix = []
        for a in id_list:
            mrow = []
            for b in id_list:
                if a not in sdr or b not in sdr:
                    mrow.append(None)
                elif a == b:
                    mrow.append(0.0)
                else:
                    mrow.append(round(kagan_angle(sdr[a], sdr[b]), 2))
            matrix.append(mrow)
        return {"ids": id_list, "matrix": matrix}
    finally:
        conn.close()


# --------------------------------------------------------------------------- #
# Static assets straight from the pipeline output (path-traversal safe)
# --------------------------------------------------------------------------- #
def _safe_asset(event_id: str, name: str) -> Path:
    # Resolve, then require the result to stay under DATA_ROOT. Anchoring to the
    # root (not the event_id-derived dir) blocks `event_id=".."`-style escapes.
    root = config.DATA_ROOT.resolve()
    target = (config.event_dir(event_id) / name).resolve()
    try:
        target.relative_to(root)
    except ValueError:
        raise HTTPException(404, "No such asset")
    if not target.is_file():
        raise HTTPException(404, "No such asset")
    if target.name in config.ASSET_DENYLIST:
        raise HTTPException(403, "Forbidden")
    return target


@app.get("/api/events/{event_id}/assets/{name}")
def api_asset(event_id: str, name: str):
    return FileResponse(_safe_asset(event_id, name))


@app.get("/api/events/{event_id}/quakeml")
def api_quakeml(event_id: str):
    path = config.event_dir(event_id) / f"event_{event_id}_comprehensive.xml"
    if not path.is_file():
        raise HTTPException(404, "No QuakeML for this event")
    return FileResponse(path, media_type="application/xml",
                        filename=f"{event_id}.xml")


# --------------------------------------------------------------------------- #
# Export
# --------------------------------------------------------------------------- #
def _export_rows(conn, request, ids: Optional[str], max_rows: int) -> list[dict]:
    if ids:
        id_list = [i for i in ids.split(",") if i]
        ph = ",".join("?" for _ in id_list)
        rows = conn.execute(
            f"SELECT * FROM events WHERE event_id IN ({ph})", id_list).fetchall()
    else:
        where, args = build_filters(request.query_params)
        rows = conn.execute(
            f"SELECT * FROM events{where} LIMIT ?", args + [max_rows]).fetchall()
    return [dict(r) for r in rows]


@app.get("/api/export")
def api_export(request: Request,
               format: str = Query("csv", pattern="^(csv|geojson|ndk|quakeml)$"),
               ids: Optional[str] = None,
               max_rows: int = Query(20000, le=50000)):
    conn = get_db()
    try:
        rows = _export_rows(conn, request, ids, max_rows)
        if not rows:
            raise HTTPException(404, "No events match the export query")
        stamp = _dt.datetime.now(_dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        if format == "csv":
            return PlainTextResponse(
                export.rows_to_csv(rows), media_type="text/csv",
                headers={"Content-Disposition": f"attachment; filename=mts_{stamp}.csv"})
        if format == "geojson":
            return JSONResponse(
                export.rows_to_geojson(rows),
                headers={"Content-Disposition": f"attachment; filename=mts_{stamp}.geojson"})
        if format == "ndk":
            return PlainTextResponse(
                export.rows_to_ndk(rows), media_type="text/plain",
                headers={"Content-Disposition": f"attachment; filename=mts_{stamp}.ndk"})
        if format == "quakeml":
            xml = export.merge_quakeml([r["event_id"] for r in rows])
            return Response(xml, media_type="application/xml",
                            headers={"Content-Disposition": f"attachment; filename=mts_{stamp}.xml"})
    finally:
        conn.close()


# --------------------------------------------------------------------------- #
# Frontend
# --------------------------------------------------------------------------- #
if config.STATIC_DIR.exists():
    app.mount("/static", StaticFiles(directory=str(config.STATIC_DIR)), name="static")


def _static_version() -> str:
    """A token that changes whenever any static file changes (cache-busting)."""
    try:
        mt = max(p.stat().st_mtime for p in config.STATIC_DIR.rglob("*") if p.is_file())
        return str(int(mt))
    except ValueError:
        return "0"


@app.get("/", response_class=HTMLResponse)
def index():
    idx = config.STATIC_DIR / "index.html"
    if not idx.exists():
        return HTMLResponse("<h1>MTS Viewer</h1><p>Frontend not built.</p>")
    # Serve the HTML uncached and append a ?v=<version> to local js/css so the
    # browser always fetches matching, fresh assets after any change (avoids a
    # stale app.js breaking navigation against newer markup).
    import re
    html = idx.read_text()
    v = _static_version()
    html = re.sub(r'(/static/[^"\']+\.(?:js|css))', lambda m: f"{m.group(1)}?v={v}", html)
    return HTMLResponse(html, headers={"Cache-Control": "no-cache, must-revalidate"})


@app.get("/healthz")
def healthz():
    return {"status": "ok"}
