"""Build / refresh the SQLite index from the pipeline's per-event output.

Run directly:

    python -m mtsweb.ingest                 # incremental (skip unchanged dirs)
    python -m mtsweb.ingest --rebuild       # drop & rebuild from scratch
    python -m mtsweb.ingest --limit 200     # quick subset for development

For each event directory we read the canonical ``{id}_output_results.json`` and,
when present, pull a handful of quality fields (azimuthal gap, used-phase/station
counts, standard error, focal-mechanism misfit) straight out of the QuakeML with
a fast lxml pass.  Parsing is defensive: one bad record is logged and skipped,
never aborting the whole catalogue.
"""
from __future__ import annotations

import argparse
import datetime as _dt
import json
import sys
from pathlib import Path
from typing import Optional

from lxml import etree

from . import config, db
from .parse import (mechanism_bucket, parse_axis, parse_origin_time, to_float)

_QML_NS = {"q": "http://quakeml.org/xmlns/bed/1.2"}


def _now_iso() -> str:
    return _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _epoch(iso: Optional[str]) -> Optional[float]:
    if not iso:
        return None
    try:
        return _dt.datetime.strptime(
            iso, "%Y-%m-%dT%H:%M:%S.%fZ").replace(
            tzinfo=_dt.timezone.utc).timestamp()
    except ValueError:
        try:
            return _dt.datetime.strptime(
                iso, "%Y-%m-%dT%H:%M:%SZ").replace(
                tzinfo=_dt.timezone.utc).timestamp()
        except ValueError:
            return None


def _qml_quality(xml_path: Path) -> dict:
    """Pull a few origin/focal-mechanism quality fields from a QuakeML file."""
    out = {"az_gap": None, "used_phase_count": None,
           "used_station_count": None, "standard_error": None, "misfit": None}
    try:
        tree = etree.parse(str(xml_path))
    except Exception:
        return out

    def ftext(xpath):
        el = tree.find(xpath, _QML_NS)
        return el.text if el is not None else None

    ns = "{http://quakeml.org/xmlns/bed/1.2}"
    # Origin/quality lives under event/origin/quality.
    q = tree.find(f".//{ns}origin/{ns}quality")
    if q is not None:
        for tag, key in (("azimuthalGap", "az_gap"),
                         ("usedPhaseCount", "used_phase_count"),
                         ("usedStationCount", "used_station_count"),
                         ("standardError", "standard_error")):
            el = q.find(f"{ns}{tag}")
            if el is not None and el.text:
                out[key] = to_float(el.text)
    misfit = tree.find(f".//{ns}focalMechanism/{ns}misfit")
    if misfit is not None and misfit.text:
        out["misfit"] = to_float(misfit.text)
    return out


def _build_row(event_id: str, d: dict, edir: Path) -> dict:
    """Flatten one event's JSON (+ asset presence + QuakeML extras) into a row."""
    iso = parse_origin_time(d.get("origin_time"))
    mt = d.get("moment_tensor") or {}
    np1 = d.get("nodal_plane1") or {}
    np2 = d.get("nodal_plane2") or {}
    pax = d.get("principal_axes") or {}
    t = parse_axis(pax.get("t_axis")) or {}
    p = parse_axis(pax.get("p_axis")) or {}
    n = parse_axis(pax.get("n_axis")) or {}
    comp = d.get("source_composition") or {}
    stations = d.get("stations_used") or []

    qml_path = edir / f"event_{event_id}_comprehensive.xml"
    qml = _qml_quality(qml_path) if qml_path.exists() else {}

    row = {
        "event_id": event_id,
        "origin_time": iso,
        "origin_epoch": _epoch(iso),
        "year": int(iso[:4]) if iso else None,
        "latitude": to_float(d.get("latitude")),
        "longitude": to_float(d.get("longitude")),
        "depth_km": to_float(d.get("depth")),
        "mw": to_float(d.get("mw")),
        "ml": to_float(d.get("ml")),
        "region": d.get("region"),
        "mechanism_type": d.get("mechanism_type"),
        "mech_bucket": mechanism_bucket(d.get("mechanism_type")),
        "dc_pct": to_float(comp.get("dc_percentage")),
        "clvd_pct": to_float(comp.get("clvd_percentage")),
        "np1_strike": to_float(np1.get("strike")),
        "np1_dip": to_float(np1.get("dip")),
        "np1_rake": to_float(np1.get("rake")),
        "np2_strike": to_float(np2.get("strike")),
        "np2_dip": to_float(np2.get("dip")),
        "np2_rake": to_float(np2.get("rake")),
        "t_len": t.get("length"), "t_plunge": t.get("plunge"), "t_az": t.get("azimuth"),
        "p_len": p.get("length"), "p_plunge": p.get("plunge"), "p_az": p.get("azimuth"),
        "n_len": n.get("length"), "n_plunge": n.get("plunge"), "n_az": n.get("azimuth"),
        "mxx": to_float(mt.get("mxx")), "myy": to_float(mt.get("myy")),
        "mzz": to_float(mt.get("mzz")), "mxy": to_float(mt.get("mxy")),
        "mxz": to_float(mt.get("mxz")), "myz": to_float(mt.get("myz")),
        "scalar_moment": to_float(d.get("moment")),
        "variance_reduction": to_float(d.get("variance_reduction")),
        "kagan_angle": to_float(d.get("kagan_angle")),
        "omega_angle": to_float(d.get("omega_angle")),
        "confidence_score": to_float(d.get("confidence_score")),
        "quality_label": d.get("quality_label"),
        "n_stations": len(stations),
        "stations_used": json.dumps(stations),
        "az_gap": qml.get("az_gap"),
        "used_phase_count": qml.get("used_phase_count"),
        "used_station_count": qml.get("used_station_count"),
        "standard_error": qml.get("standard_error"),
        "misfit": qml.get("misfit"),
        "has_focal_png": int((edir / f"{event_id}_focal.png").exists()),
        "has_summary_html": int((edir / f"{event_id}_Summary.html").exists()),
        "has_summary_pdf": int((edir / f"{event_id}_Summary.pdf").exists()),
        "has_quakeml": int(qml_path.exists()),
        "has_waveform_fit": int((edir / "WaveformFitQuality.png").exists()),
        "has_archive_zip": int((edir / f"{event_id}_archived_files.zip").exists()),
        "dir_path": str(edir),
        "ingested_at": _now_iso(),
    }
    return row


def _insert(conn, row: dict) -> None:
    cols = list(row.keys())
    placeholders = ",".join("?" for _ in cols)
    conn.execute(
        f"INSERT OR REPLACE INTO events ({','.join(cols)}) VALUES ({placeholders})",
        [row[c] for c in cols],
    )


def iter_event_dirs(root: Path):
    """Yield (event_id, dir) for directories that contain a results JSON."""
    for child in sorted(root.iterdir()):
        if not child.is_dir() or child.name == "quakeml_archive":
            continue
        results = child / f"{child.name}_output_results.json"
        if results.exists():
            yield child.name, child, results


def ingest(rebuild: bool = False, limit: int | None = None, quiet: bool = False) -> dict:
    conn = db.connect()
    db.init_schema(conn)
    if rebuild:
        conn.execute("DELETE FROM events")
        conn.commit()

    existing = {r["event_id"]: r["ingested_at"]
                for r in conn.execute("SELECT event_id, ingested_at FROM events")}

    n_ok = n_skip = n_err = 0
    batch = 0
    for i, (event_id, edir, results) in enumerate(iter_event_dirs(config.DATA_ROOT)):
        if limit is not None and i >= limit:
            break
        # Incremental: skip if already indexed and JSON not newer than last ingest.
        if not rebuild and event_id in existing:
            try:
                mtime = _dt.datetime.fromtimestamp(
                    results.stat().st_mtime, _dt.timezone.utc)
                last = _dt.datetime.strptime(
                    existing[event_id], "%Y-%m-%dT%H:%M:%SZ").replace(
                    tzinfo=_dt.timezone.utc)
                if mtime <= last:
                    n_skip += 1
                    continue
            except Exception:
                pass
        try:
            with open(results) as fh:
                d = json.load(fh)
            _insert(conn, _build_row(event_id, d, edir))
            n_ok += 1
            batch += 1
            if batch >= 500:
                conn.commit()
                batch = 0
                if not quiet:
                    print(f"  …{n_ok} indexed", file=sys.stderr)
        except Exception as exc:           # noqa: BLE001 — never abort the catalogue
            n_err += 1
            if not quiet:
                print(f"  ! {event_id}: {exc}", file=sys.stderr)
    conn.commit()

    total = conn.execute("SELECT COUNT(*) AS c FROM events").fetchone()["c"]
    db.set_meta(conn, "last_ingest", _now_iso())
    db.set_meta(conn, "event_count", total)
    # Cache catalogue extents for the frontend's slider/legend bootstrap.
    ext = conn.execute(
        "SELECT MIN(origin_epoch) a, MAX(origin_epoch) b, MIN(mw) c, MAX(mw) d, "
        "MIN(depth_km) e, MAX(depth_km) f FROM events").fetchone()
    db.set_meta(conn, "extent", json.dumps(dict(ext)))
    conn.commit()
    conn.close()

    stats = {"indexed": n_ok, "skipped": n_skip, "errors": n_err, "total": total}
    if not quiet:
        print(f"Done: {stats}", file=sys.stderr)
    return stats


def main(argv=None):
    ap = argparse.ArgumentParser(description="Build the MTS Viewer SQLite index.")
    ap.add_argument("--rebuild", action="store_true", help="drop and rebuild")
    ap.add_argument("--limit", type=int, default=None, help="cap number of events")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args(argv)
    ingest(rebuild=args.rebuild, limit=args.limit, quiet=args.quiet)


if __name__ == "__main__":
    main()
