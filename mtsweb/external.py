"""Ingest external reference solutions (GeoNet official MT, Global CMT) for the
comparison surface.

These catalogues are *not* part of the MTS pipeline output, so they are fetched
separately and matched to our events by origin time + epicentral distance.  The
web app's compare view reads whatever has been ingested here; until you run it,
compare panels simply report "no external solution".

Usage
-----
    python -m mtsweb.external geonet --limit 50      # GeoNet FDSN focal mechs
    python -m mtsweb.external gcmt jan76_dec20.ndk    # local Global CMT NDK file
    python -m mtsweb.external gcmt --url <ndk-url>    # or fetch an NDK over HTTP

Both are incremental and safe to re-run (UNIQUE(event_id, source) upserts).
"""
from __future__ import annotations

import argparse
import csv
import datetime as _dt
import io
import json
import math
import sys
import urllib.request

from . import db

# GeoNet publishes its official moment tensors as a CSV keyed by PublicID — the
# *same* event identifiers our pipeline uses — so matching is exact (no time /
# distance fuzzing).  Note: GeoNet's FDSN *event* service does NOT carry focal
# mechanisms, so the CSV is the correct source.
GEONET_CMT_CSV = ("https://raw.githubusercontent.com/GeoNet/data/main/"
                  "moment-tensor/GeoNet_CMT_solutions.csv")

# Matching tolerances when associating an external solution with our event.
MATCH_TIME_S = 60.0
MATCH_DIST_KM = 75.0


def _now() -> str:
    return _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _haversine_km(lat1, lon1, lat2, lon2) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(min(1.0, math.sqrt(a)))


def _upsert(conn, rec: dict) -> None:
    cols = list(rec.keys())
    conn.execute(
        f"INSERT INTO external_solutions ({','.join(cols)}) "
        f"VALUES ({','.join('?' for _ in cols)}) "
        f"ON CONFLICT(event_id, source) DO UPDATE SET "
        + ", ".join(f"{c}=excluded.{c}" for c in cols if c not in ("event_id", "source")),
        [rec[c] for c in cols],
    )


# --------------------------------------------------------------------------- #
# GeoNet official moment tensors (GeoNet_CMT_solutions.csv, matched by PublicID)
# --------------------------------------------------------------------------- #
def _fnum(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def ingest_geonet(source: str | None = None, limit: int | None = None) -> dict:
    """Ingest the GeoNet CMT CSV, matching rows to our events by PublicID."""
    conn = db.connect()
    db.init_schema(conn)
    ours = {r["event_id"] for r in conn.execute("SELECT event_id FROM events")}

    src = source or GEONET_CMT_CSV
    if src.startswith("http"):
        with urllib.request.urlopen(src, timeout=120) as resp:
            text = resp.read().decode("utf-8", "replace")
    else:
        with open(src, encoding="utf-8") as fh:
            text = fh.read()

    reader = csv.DictReader(io.StringIO(text))
    n_match = n_skip = 0
    for i, row in enumerate(reader):
        if limit is not None and n_match >= limit:
            break
        eid = (row.get("PublicID") or "").strip()
        if eid not in ours:
            n_skip += 1
            continue
        rec = {
            "event_id": eid, "source": "GEONET_MT", "ext_id": eid,
            "latitude": _fnum(row.get("Latitude")),
            "longitude": _fnum(row.get("Longitude")),
            "depth_km": _fnum(row.get("CD")),           # centroid depth (km)
            "mw": _fnum(row.get("Mw")),
            "np1_strike": _fnum(row.get("strike1")),
            "np1_dip": _fnum(row.get("dip1")),
            "np1_rake": _fnum(row.get("rake1")),
            "np2_strike": _fnum(row.get("strike2")),
            "np2_dip": _fnum(row.get("dip2")),
            "np2_rake": _fnum(row.get("rake2")),
            "scalar_moment": _fnum(row.get("Mo")),       # dyne·cm
            "raw_json": json.dumps(row), "ingested_at": _now(),
        }
        _upsert(conn, rec)
        n_match += 1
    conn.commit()
    conn.close()
    stats = {"matched": n_match, "unmatched_rows": n_skip}
    print(f"GeoNet CMT done: {stats}", file=sys.stderr)
    return stats


# --------------------------------------------------------------------------- #
# Global CMT (NDK catalogue) — matched by time + distance
# --------------------------------------------------------------------------- #
def ingest_gcmt(ndk_source: str, is_url: bool = False) -> dict:
    from obspy import read_events

    conn = db.connect()
    db.init_schema(conn)
    # Pull our events into memory for fast matching.
    ours = conn.execute(
        "SELECT event_id, origin_epoch, latitude, longitude FROM events "
        "WHERE origin_epoch IS NOT NULL").fetchall()

    if is_url:
        with urllib.request.urlopen(ndk_source, timeout=120) as resp:
            cat = read_events(io.BytesIO(resp.read()), format="NDK")
    else:
        cat = read_events(ndk_source, format="NDK")

    n_match = n_nomatch = 0
    for ev in cat:
        origin = ev.preferred_origin() or (ev.origins[0] if ev.origins else None)
        if origin is None or origin.time is None:
            continue
        ot = origin.time.timestamp
        elat = float(origin.latitude)
        elon = float(origin.longitude)
        # Nearest event in time, then check distance.
        best = None
        best_dt = MATCH_TIME_S
        for o in ours:
            dt = abs(o["origin_epoch"] - ot)
            if dt <= best_dt:
                dist = _haversine_km(o["latitude"], o["longitude"], elat, elon)
                if dist <= MATCH_DIST_KM:
                    best, best_dt = o, dt
        if best is None:
            n_nomatch += 1
            continue
        fm = ev.preferred_focal_mechanism() or (
            ev.focal_mechanisms[0] if ev.focal_mechanisms else None)
        np1 = np2 = None
        sm = None
        if fm is not None:
            if fm.nodal_planes:
                np1 = fm.nodal_planes.nodal_plane_1
                np2 = fm.nodal_planes.nodal_plane_2
            if fm.moment_tensor:
                sm = fm.moment_tensor.scalar_moment
        mag = ev.preferred_magnitude() or (ev.magnitudes[0] if ev.magnitudes else None)
        rec = {
            "event_id": best["event_id"], "source": "GCMT",
            "ext_id": str(ev.resource_id).split("/")[-1],
            "origin_time": str(origin.time),
            "origin_epoch": ot, "latitude": elat, "longitude": elon,
            "depth_km": (origin.depth or 0) / 1000.0,
            "mw": mag.mag if mag else None,
            "np1_strike": getattr(np1, "strike", None),
            "np1_dip": getattr(np1, "dip", None),
            "np1_rake": getattr(np1, "rake", None),
            "np2_strike": getattr(np2, "strike", None),
            "np2_dip": getattr(np2, "dip", None),
            "np2_rake": getattr(np2, "rake", None),
            "scalar_moment": sm,
            "raw_json": None, "ingested_at": _now(),
        }
        _upsert(conn, rec)
        n_match += 1
    conn.commit()
    conn.close()
    stats = {"matched": n_match, "unmatched": n_nomatch}
    print(f"GCMT done: {stats}", file=sys.stderr)
    return stats


def main(argv=None):
    ap = argparse.ArgumentParser(description="Ingest external reference solutions.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    g = sub.add_parser("geonet", help="ingest GeoNet_CMT_solutions.csv (by PublicID)")
    g.add_argument("source", nargs="?", help="local CSV path (default: GeoNet GitHub)")
    g.add_argument("--limit", type=int, default=None)
    c = sub.add_parser("gcmt", help="ingest a Global CMT NDK file")
    c.add_argument("ndk", nargs="?", help="path to a local .ndk file")
    c.add_argument("--url", help="fetch the NDK from this URL instead")
    args = ap.parse_args(argv)

    if args.cmd == "geonet":
        ingest_geonet(source=args.source, limit=args.limit)
    elif args.cmd == "gcmt":
        if args.url:
            ingest_gcmt(args.url, is_url=True)
        elif args.ndk:
            ingest_gcmt(args.ndk, is_url=False)
        else:
            ap.error("provide an NDK path or --url")


if __name__ == "__main__":
    main()
