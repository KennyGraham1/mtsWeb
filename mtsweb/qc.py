"""Quality control for moment-tensor solutions.

A solution *passes* QC when it meets every hard criterion below; failing
solutions are filtered out of the app by default (reversible toggle — nothing is
deleted). Thresholds live in :mod:`config` and are environment-overridable.

Hard criteria (research- and literature-backed):
  * **Plausible Mw** — present and ``<= QC_MAX_MW`` (rejects ~Mw 8–10 artefacts).
  * **Enough stations** — ``n_stations >= QC_MIN_STATIONS``. Few-station
    solutions overfit: they report high variance reduction yet the mechanism is
    wrong (empirically ~50° off GeoNet at ≤7 stations).
  * **Adequate fit** — ``variance_reduction >= QC_MIN_VR`` (the standard VR≥0.4).
  * **Adequate coverage** — azimuthal ``gap <= QC_MAX_AZGAP``.

Advisory (flagged in the UI, *not* excluded): low double-couple % (large CLVD),
since a genuinely non-DC source can be physically real.

(The condition number of the Green's-function matrix is another standard QC
metric but is not present in the pipeline output, so it cannot be applied here.)
"""
from __future__ import annotations

from . import config


def sql_pass_clause() -> str:
    """SQL boolean expression that is true for QC-passing rows.

    Thresholds are trusted numeric config values, so interpolating them is safe.
    NULL fit/coverage are treated as *passing* that sub-criterion (don't penalise
    a missing metric); missing Mw or station count fail.
    """
    c = config
    return (
        f"(mw IS NOT NULL AND mw <= {c.QC_MAX_MW} "
        f"AND n_stations IS NOT NULL AND n_stations >= {c.QC_MIN_STATIONS} "
        f"AND (variance_reduction IS NULL OR variance_reduction >= {c.QC_MIN_VR}) "
        f"AND (az_gap IS NULL OR az_gap <= {c.QC_MAX_AZGAP}))"
    )


def evaluate(row) -> dict:
    """Per-row QC verdict: ``{pass, fails[], warnings[]}`` with readable reasons."""
    c = config
    mw = row.get("mw"); ns = row.get("n_stations")
    vr = row.get("variance_reduction"); az = row.get("az_gap"); dc = row.get("dc_pct")
    fails = []
    if mw is None or mw > c.QC_MAX_MW:
        fails.append(f"implausible Mw ({'missing' if mw is None else round(mw, 1)}; "
                     f"limit {c.QC_MAX_MW:g})")
    if ns is None or ns < c.QC_MIN_STATIONS:
        fails.append(f"too few stations ({ns if ns is not None else 0} "
                     f"< {c.QC_MIN_STATIONS})")
    if vr is not None and vr < c.QC_MIN_VR:
        fails.append(f"low variance reduction ({round(vr)}% < {int(c.QC_MIN_VR)}%)")
    if az is not None and az > c.QC_MAX_AZGAP:
        fails.append(f"poor azimuthal coverage (gap {round(az)}° > {int(c.QC_MAX_AZGAP)}°)")
    warnings = []
    if dc is not None and dc < c.QC_LOW_DC:
        warnings.append(f"low double-couple ({round(dc)}% < {int(c.QC_LOW_DC)}% — large CLVD)")
    return {"pass": not fails, "fails": fails, "warnings": warnings}


def thresholds() -> dict:
    c = config
    return {"max_mw": c.QC_MAX_MW, "min_stations": c.QC_MIN_STATIONS,
            "min_vr": c.QC_MIN_VR, "max_azgap": c.QC_MAX_AZGAP, "low_dc": c.QC_LOW_DC}
