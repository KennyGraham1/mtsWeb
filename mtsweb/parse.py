"""Parsing helpers for the MTS pipeline's per-event output.

The canonical structured record is ``{id}_output_results.json``. Its fields are
consistent across the catalogue but have a few quirks we normalise here:

* ``origin_time`` is ``YYYY/MM/DD H:M:S.ss`` with *unpadded* hour/min/sec
  (e.g. ``2009/01/08 17:01:9.15``) — not parseable by a single strptime format.
* ``principal_axes`` values are ``"length/plunge/azimuth"`` strings.
* the JSON ``moment_tensor`` has a known glitch (``mxz`` duplicates ``mxx``), so
  downstream mechanism math is driven by the nodal planes, which are reliable.
"""
from __future__ import annotations

import datetime as _dt
import re
from typing import Optional

_TIME_RE = re.compile(
    r"^(\d{4})/(\d{1,2})/(\d{1,2})[ T](\d{1,2}):(\d{1,2}):(\d{1,2}(?:\.\d+)?)Z?$"
)


def parse_origin_time(raw: Optional[str]) -> Optional[str]:
    """Normalise the pipeline's origin-time string to ISO-8601 UTC.

    Returns ``None`` when the value is missing or unrecognisable rather than
    raising, so a single odd record never aborts a catalogue-wide ingest.
    """
    if not raw:
        return None
    raw = raw.strip()
    m = _TIME_RE.match(raw)
    if not m:
        # Last resort: let datetime try a couple of common forms.
        for fmt in ("%Y/%m/%d %H:%M:%S.%f", "%Y-%m-%dT%H:%M:%S.%f",
                    "%Y-%m-%dT%H:%M:%S"):
            try:
                return _dt.datetime.strptime(raw, fmt).strftime(
                    "%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
            except ValueError:
                continue
        return None
    year, mon, day, hh, mm = (int(m.group(i)) for i in range(1, 6))
    sec = float(m.group(6))
    whole = int(sec)
    micro = int(round((sec - whole) * 1_000_000))
    # Guard against rounding seconds up to 60.
    base = _dt.datetime(year, mon, day, hh, mm, 0, tzinfo=_dt.timezone.utc)
    base += _dt.timedelta(seconds=whole, microseconds=micro)
    return base.strftime("%Y-%m-%dT%H:%M:%S.") + f"{base.microsecond // 1000:03d}Z"


def parse_axis(raw: Optional[str]) -> Optional[dict]:
    """Parse a ``"length/plunge/azimuth"`` principal-axis string."""
    if not raw:
        return None
    parts = raw.split("/")
    if len(parts) != 3:
        return None
    try:
        return {
            "length": float(parts[0]),
            "plunge": float(parts[1]),
            "azimuth": float(parts[2]),
        }
    except ValueError:
        return None


def to_float(v) -> Optional[float]:
    """Best-effort float coercion (handles ``"2.21e+24"`` strings and ints)."""
    if v is None or v == "":
        return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


# Coarse mechanism-class buckets, used as a fallback/normaliser for faceting.
# The pipeline already supplies a richer ``mechanism_type``; we keep its label
# verbatim but also expose this 3-way bucket for simple colour coding.
def mechanism_bucket(mechanism_type: Optional[str]) -> str:
    if not mechanism_type:
        return "unknown"
    m = mechanism_type.upper()
    if "NORMAL" in m:
        return "normal"
    if "REVERSE" in m or "THRUST" in m:
        return "reverse"
    if "STRIKE" in m:
        return "strike-slip"
    return "oblique"
