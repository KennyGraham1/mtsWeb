"""Bulk + single-event export in QuakeML, CSV, GeoJSON and NDK (Global CMT).

CSV/GeoJSON are generated from the SQLite index.  QuakeML reuses the pipeline's
authoritative per-event ``event_{id}_comprehensive.xml`` (merging the <event>
elements for bulk requests).  NDK is synthesised from each solution's nodal
plane + scalar moment using the standard Harvard CMT conventions.
"""
from __future__ import annotations

import csv
import io
import json
import math
from pathlib import Path
from typing import Iterable, Sequence

from lxml import etree

from . import config
from .geometry import sdr_to_mt_use

# Columns included in CSV/GeoJSON property exports, in order.
EXPORT_COLUMNS = [
    "event_id", "origin_time", "latitude", "longitude", "depth_km", "mw", "ml",
    "region", "mechanism_type", "dc_pct", "clvd_pct",
    "np1_strike", "np1_dip", "np1_rake", "np2_strike", "np2_dip", "np2_rake",
    "scalar_moment", "variance_reduction", "kagan_angle", "omega_angle",
    "confidence_score", "quality_label", "n_stations", "az_gap",
]


# --------------------------------------------------------------------------- #
# CSV / GeoJSON
# --------------------------------------------------------------------------- #
def rows_to_csv(rows: Iterable[dict]) -> str:
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=EXPORT_COLUMNS, extrasaction="ignore")
    w.writeheader()
    for r in rows:
        w.writerow({k: r.get(k) for k in EXPORT_COLUMNS})
    return buf.getvalue()


def rows_to_geojson(rows: Iterable[dict]) -> dict:
    features = []
    for r in rows:
        if r.get("longitude") is None or r.get("latitude") is None:
            continue
        props = {k: r.get(k) for k in EXPORT_COLUMNS}
        features.append({
            "type": "Feature",
            "geometry": {"type": "Point",
                         "coordinates": [r["longitude"], r["latitude"],
                                         -(r.get("depth_km") or 0) * 1000.0]},
            "properties": props,
        })
    return {"type": "FeatureCollection", "features": features}


# --------------------------------------------------------------------------- #
# QuakeML
# --------------------------------------------------------------------------- #
_QML = "http://quakeml.org/xmlns/bed/1.2"
_QML_Q = "http://quakeml.org/xmlns/quakeml/1.2"


def single_quakeml_path(event_id: str) -> Path:
    return config.event_dir(event_id) / f"event_{event_id}_comprehensive.xml"


def merge_quakeml(event_ids: Sequence[str]) -> bytes:
    """Combine several events' QuakeML into one eventParameters document."""
    nsmap = {None: _QML, "q": _QML_Q}
    root = etree.Element(f"{{{_QML_Q}}}quakeml", nsmap=nsmap)
    ep = etree.SubElement(root, f"{{{_QML}}}eventParameters")
    ep.set("publicID", "smi:local/mtsweb/export")
    for eid in event_ids:
        path = single_quakeml_path(eid)
        if not path.exists():
            continue
        try:
            tree = etree.parse(str(path))
        except Exception:
            continue
        for ev in tree.getroot().iter(f"{{{_QML}}}event"):
            ep.append(ev)
    return etree.tostring(root, pretty_print=True, xml_declaration=True,
                          encoding="utf-8")


# --------------------------------------------------------------------------- #
# NDK (Global CMT)
# --------------------------------------------------------------------------- #
def _set(buf: list, start_idx0: int, text: str) -> None:
    """Overwrite ``buf`` (list of chars) starting at 0-based index."""
    for i, ch in enumerate(text):
        if start_idx0 + i < len(buf):
            buf[start_idx0 + i] = ch


def _ndk_event(r: dict) -> str:
    """Render one event as a 5-line NDK record (Global CMT format).

    Column positions match obspy's NDK reader exactly, so the output round-trips
    through ``obspy.read_events(..., format='NDK')``.
    """
    import numpy as np

    ot = (r.get("origin_time") or "1970-01-01T00:00:00.0Z").replace("Z", "")
    date, _, tpart = ot.partition("T")
    date = date.replace("-", "/")
    time10 = (tpart + "0" * 10)[:10]
    lat = r.get("latitude") or 0.0
    lon = r.get("longitude") or 0.0
    dep = r.get("depth_km") or 0.0
    mw = r.get("mw") or 0.0
    region = (r.get("region") or "")[:24]

    # --- Line 1: hypocenter (fixed 80 cols) --------------------------------- #
    l1 = [" "] * 80
    _set(l1, 0, "MTS")                       # [1-4]  catalog
    _set(l1, 5, date.ljust(10)[:10])         # [6-15] date
    _set(l1, 16, time10)                     # [17-26] time
    _set(l1, 27, f"{lat:6.2f}")              # [28-33] lat
    _set(l1, 34, f"{lon:7.2f}")              # [35-41] lon
    _set(l1, 42, f"{dep:5.1f}")              # [43-47] depth
    _set(l1, 48, f"{mw:3.1f} {0.0:3.1f}")    # [49-55] mb MS
    _set(l1, 56, region.ljust(24)[:24])      # [57-80] location

    # --- Line 2: CMT info --------------------------------------------------- #
    l2 = [" "] * 80
    _set(l2, 0, str(r.get("event_id", ""))[:16].ljust(16))
    _set(l2, 17, "B:  0  0   0 S:  0  0   0 M:  0  0   0")
    _set(l2, 62, "CMT: 0")
    _set(l2, 69, "TRIHD:  0.0")

    # --- Line 3: centroid --------------------------------------------------- #
    l3 = [" "] * 80
    _set(l3, 0, "CENTROID:")
    _set(l3, 10, f"{0.0:8.1f}")              # [11-18] time
    _set(l3, 18, f"{0.0:4.1f}")              # [19-22] time err
    _set(l3, 22, f"{lat:7.2f}")              # [23-29] lat
    _set(l3, 29, f"{0.0:5.2f}")              # [30-34] lat err
    _set(l3, 34, f"{lon:8.2f}")              # [35-42] lon
    _set(l3, 42, f"{0.0:5.2f}")              # [43-47] lon err
    _set(l3, 47, f"{dep:6.1f}")              # [48-53] depth
    _set(l3, 53, f"{0.0:5.1f}")              # [54-58] depth err
    _set(l3, 59, "FREE")                     # [60-63] depth type
    _set(l3, 64, "S-MTSWEB")                 # [65-80] timestamp (S- = standard)

    # --- Line 4: moment tensor (may exceed 80 cols; obspy splits on space) -- #
    m0 = r.get("scalar_moment") or 0.0                       # dyne·cm
    expo = int(math.floor(math.log10(m0))) if m0 > 0 else 24
    scale = 10.0 ** expo
    s = r.get("np1_strike") or 0.0
    d = r.get("np1_dip") or 0.0
    rk = r.get("np1_rake") or 0.0
    mrr, mtt, mpp, mrt, mrp, mtp = sdr_to_mt_use(s, d, rk, m0)
    comps = [c / scale for c in (mrr, mtt, mpp, mrt, mrp, mtp)]
    nums = []
    for c in comps:
        nums.append(f"{c:.3f}")
        nums.append("0.000")
    l4 = f"{expo:2d} " + " ".join(nums)

    # --- Line 5: principal axes + scalar moment + nodal planes (fixed 80) --- #
    M = np.array([[mrr, mrt, mrp], [mrt, mtt, mtp], [mrp, mtp, mpp]])
    vals, vecs = np.linalg.eigh(M)
    order = np.argsort(vals)[::-1]                # T (max) … P (min)
    axparts = []
    for k in order:
        v = vecs[:, k]                            # eigenvector in (r, t, p)
        if v[0] > 0:                              # orient axis downward
            v = -v
        plunge = math.degrees(math.asin(max(-1.0, min(1.0, -v[0]))))
        azim = math.degrees(math.atan2(v[2], -v[1])) % 360.0
        axparts.append(f"{vals[k] / scale:7.3f}{plunge:4.0f}{azim:4.0f}")
    l5 = [" "] * 80
    _set(l5, 0, "V10")
    _set(l5, 3, "".join(axparts)[:45])           # [4-48] principal axes
    _set(l5, 49, f"{m0 / scale:7.3f}")           # [50-56] scalar moment
    nodal = (f"{s:.0f} {d:.0f} {rk:.0f} "
             f"{r.get('np2_strike') or 0:.0f} {r.get('np2_dip') or 0:.0f} "
             f"{r.get('np2_rake') or 0:.0f}")
    _set(l5, 57, nodal[:23])                      # [58-80] nodal planes

    return "\n".join(["".join(l1).rstrip(), "".join(l2).rstrip(), "".join(l3).rstrip(),
                      l4, "".join(l5).rstrip()])


def rows_to_ndk(rows: Iterable[dict]) -> str:
    return "\n".join(_ndk_event(r) for r in rows) + "\n"
