"""Focal-mechanism geometry: moment tensors from nodal planes, the Kagan angle
between two double-couple solutions, and simple scalar deltas.

We drive everything from (strike, dip, rake) because the pipeline's nodal planes
are reliable, whereas its JSON moment-tensor components have a known glitch.

References
----------
Aki & Richards (2002), *Quantitative Seismology* — moment-tensor / nodal-plane
relations.  Kagan, Y.Y. (1991) "3-D rotation of double-couple earthquake
sources", *Geophys. J. Int.* 106, 709-716 — the minimum rotation angle.
"""
from __future__ import annotations

import math
from typing import Optional

import numpy as np

D2R = math.pi / 180.0


# --------------------------------------------------------------------------- #
# Moment tensor from strike/dip/rake
# --------------------------------------------------------------------------- #
def sdr_to_mt_use(strike: float, dip: float, rake: float, m0: float = 1.0):
    """Moment tensor in the Up-South-East (r, theta, phi) basis used by GCMT.

    Returns (Mrr, Mtt, Mpp, Mrt, Mrp, Mtp).  Standard Harvard CMT relations.
    """
    s, d, r = strike * D2R, dip * D2R, rake * D2R
    sd, cd = math.sin(d), math.cos(d)
    s2d, c2d = math.sin(2 * d), math.cos(2 * d)
    sr, cr = math.sin(r), math.cos(r)
    ss, cs = math.sin(s), math.cos(s)
    s2s, c2s = math.sin(2 * s), math.cos(2 * s)

    mrr = m0 * (s2d * sr)
    mtt = -m0 * (sd * cr * s2s + s2d * sr * ss * ss)
    mpp = m0 * (sd * cr * s2s - s2d * sr * cs * cs)
    mrt = -m0 * (cd * cr * cs + c2d * sr * ss)
    mrp = m0 * (cd * cr * ss - c2d * sr * cs)
    mtp = -m0 * (sd * cr * c2s + 0.5 * s2d * sr * s2s)
    return mrr, mtt, mpp, mrt, mrp, mtp


def _sdr_to_rotation(strike: float, dip: float, rake: float) -> np.ndarray:
    """Orthonormal rotation matrix whose columns are the T, B (null) and P axes.

    Built from the fault normal ``n`` and slip vector ``u`` in a North-East-Down
    frame (Aki & Richards).  The proper-rotation matrix [T B P] uniquely encodes
    the double-couple orientation and is what the Kagan computation rotates.
    """
    s, d, r = strike * D2R, dip * D2R, rake * D2R
    # Fault normal (NED) and slip direction (NED).
    n = np.array([-math.sin(d) * math.sin(s),
                  math.sin(d) * math.cos(s),
                  -math.cos(d)])
    u = np.array([
        math.cos(r) * math.cos(s) + math.sin(r) * math.cos(d) * math.sin(s),
        math.cos(r) * math.sin(s) - math.sin(r) * math.cos(d) * math.cos(s),
        -math.sin(r) * math.sin(d),
    ])
    t = (n + u)
    p = (n - u)
    t /= np.linalg.norm(t)
    p /= np.linalg.norm(p)
    b = np.cross(t, p)
    b /= np.linalg.norm(b)
    R = np.column_stack([t, b, p])
    if np.linalg.det(R) < 0:          # enforce a proper rotation (det = +1)
        R[:, 1] = -R[:, 1]
    return R


def _rotation_to_quaternion(R: np.ndarray) -> np.ndarray:
    """Convert a 3x3 rotation matrix to a unit quaternion (w, x, y, z)."""
    tr = np.trace(R)
    if tr > 0:
        S = math.sqrt(tr + 1.0) * 2
        w = 0.25 * S
        x = (R[2, 1] - R[1, 2]) / S
        y = (R[0, 2] - R[2, 0]) / S
        z = (R[1, 0] - R[0, 1]) / S
    elif R[0, 0] > R[1, 1] and R[0, 0] > R[2, 2]:
        S = math.sqrt(1.0 + R[0, 0] - R[1, 1] - R[2, 2]) * 2
        w = (R[2, 1] - R[1, 2]) / S
        x = 0.25 * S
        y = (R[0, 1] + R[1, 0]) / S
        z = (R[0, 2] + R[2, 0]) / S
    elif R[1, 1] > R[2, 2]:
        S = math.sqrt(1.0 + R[1, 1] - R[0, 0] - R[2, 2]) * 2
        w = (R[0, 2] - R[2, 0]) / S
        x = (R[0, 1] + R[1, 0]) / S
        y = 0.25 * S
        z = (R[1, 2] + R[2, 1]) / S
    else:
        S = math.sqrt(1.0 + R[2, 2] - R[0, 0] - R[1, 1]) * 2
        w = (R[1, 0] - R[0, 1]) / S
        x = (R[0, 2] + R[2, 0]) / S
        y = (R[1, 2] + R[2, 1]) / S
        z = 0.25 * S
    q = np.array([w, x, y, z])
    return q / np.linalg.norm(q)


def _quat_mul(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    w1, x1, y1, z1 = a
    w2, x2, y2, z2 = b
    return np.array([
        w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2,
        w1 * x2 + x1 * w2 + y1 * z2 - z1 * y2,
        w1 * y2 - x1 * z2 + y1 * w2 + z1 * x2,
        w1 * z2 + x1 * y2 - y1 * x2 + z1 * w2,
    ])


# The double-couple symmetry group: identity plus 180° rotations about the T, B
# and P axes (quaternions i, j, k).  The Kagan angle minimises over these.
_DC_SYMMETRY = [
    np.array([1.0, 0.0, 0.0, 0.0]),
    np.array([0.0, 1.0, 0.0, 0.0]),
    np.array([0.0, 0.0, 1.0, 0.0]),
    np.array([0.0, 0.0, 0.0, 1.0]),
]


def kagan_angle(sdr1, sdr2) -> float:
    """Kagan angle (degrees, 0–120) between two (strike, dip, rake) mechanisms.

    The minimum rotation that maps one double-couple onto the other, taken over
    the source's 4-fold symmetry.  0° means identical mechanisms.
    """
    q1 = _rotation_to_quaternion(_sdr_to_rotation(*sdr1))
    q2 = _rotation_to_quaternion(_sdr_to_rotation(*sdr2))
    q1_conj = q1 * np.array([1.0, -1.0, -1.0, -1.0])
    best = 180.0
    for s in _DC_SYMMETRY:
        qr = _quat_mul(_quat_mul(q2, s), q1_conj)
        w = min(1.0, abs(qr[0]))
        ang = 2.0 * math.degrees(math.acos(w))
        if ang > 180.0:
            ang = 360.0 - ang
        best = min(best, ang)
    return best


# --------------------------------------------------------------------------- #
# Scalar agreement metrics
# --------------------------------------------------------------------------- #
def solution_deltas(a: dict, b: dict) -> dict:
    """Agreement metrics between two solution dicts.

    Each dict may carry ``np1`` = (strike, dip, rake), ``depth`` and ``mw``.
    Missing inputs yield ``None`` for that metric rather than an error.
    """
    out = {"kagan_deg": None, "depth_delta_km": None, "mw_delta": None}
    if a.get("np1") and b.get("np1"):
        try:
            out["kagan_deg"] = round(kagan_angle(a["np1"], b["np1"]), 2)
        except Exception:
            out["kagan_deg"] = None
    if a.get("depth") is not None and b.get("depth") is not None:
        out["depth_delta_km"] = round(abs(a["depth"] - b["depth"]), 2)
    if a.get("mw") is not None and b.get("mw") is not None:
        out["mw_delta"] = round(abs(a["mw"] - b["mw"]), 2)
    return out


def mw_from_moment_dynecm(m0_dynecm: Optional[float]) -> Optional[float]:
    """Moment magnitude from scalar moment in dyne·cm (Hanks & Kanamori)."""
    if not m0_dynecm or m0_dynecm <= 0:
        return None
    return (2.0 / 3.0) * (math.log10(m0_dynecm) - 16.1)
