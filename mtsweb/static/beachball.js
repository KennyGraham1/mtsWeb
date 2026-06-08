/* Focal-mechanism (beachball) rendering for the map.
 *
 * `beachballPaths(strike,dip,rake)` is a faithful JS port of ObsPy's
 * imaging.beachball `plot_dc` / `aux_plane` (Andy Michael / Chen Ji / Oliver
 * Boyd, via ObsPy). It returns the compressional + dilatational polygons in a
 * unit circle, in (east, north) coordinates, so the same orientation as ObsPy's
 * pre-rendered `*_focal.png`.
 *
 * `BeachballCanvasLayer` draws all events onto one canvas (no per-marker DOM, no
 * clustering). Each beachball's unit polygon is computed once and cached; on
 * pan/zoom we only scale + translate it to pixels, so redraws stay cheap.
 */
"use strict";

const D2Rb = Math.PI / 180;

function _arange(start, stop, step) {
  const out = [];
  if (step > 0) for (let v = start; v < stop; v += step) out.push(v);
  else if (step < 0) for (let v = start; v > stop; v += step) out.push(v);
  return out;
}

function _strikeDip(n, e, u) {
  const r2d = 180 / Math.PI;
  if (u < 0) { n = -n; e = -e; u = -u; }
  let strike = Math.atan2(e, n) * r2d - 90;
  while (strike >= 360) strike -= 360;
  while (strike < 0) strike += 360;
  const x = Math.sqrt(n * n + e * e);
  const dip = Math.atan2(x, u) * r2d;
  return [strike, dip];
}

function _auxPlane(s1, d1, r1) {
  const r2d = 180 / Math.PI;
  const z = (s1 + 90) / r2d, z2 = d1 / r2d, z3 = r1 / r2d;
  const sl1 = -Math.cos(z3) * Math.cos(z) - Math.sin(z3) * Math.sin(z) * Math.cos(z2);
  const sl2 = Math.cos(z3) * Math.sin(z) - Math.sin(z3) * Math.cos(z) * Math.cos(z2);
  const sl3 = Math.sin(z3) * Math.sin(z2);
  const [strike, dip] = _strikeDip(sl2, sl1, sl3);
  return [strike, dip, sl3];   // rake sign not needed by plot_dc
}

// ObsPy plot_dc port. Returns {comp:[[e,n]…], dil:[[e,n]…]} in a unit circle.
function beachballPaths(s1, d1, r1) {
  let m = 0;
  if (r1 > 180) { r1 -= 180; m = 1; }
  if (r1 < 0) { r1 += 180; m = 1; }
  const [s2raw, d2raw] = _auxPlane(s1, d1, r1);
  const s2 = s2raw;
  let dd1 = d1 >= 90 ? 89.9999 : d1;
  let dd2 = d2raw >= 90 ? 89.9999 : d2raw;

  const phi = _arange(0, Math.PI, 0.05);
  const l1 = phi.map((p) => Math.sqrt(
    Math.pow(90 - dd1, 2) / (Math.pow(Math.sin(p), 2) +
      Math.pow(Math.cos(p), 2) * Math.pow(90 - dd1, 2) / 8100)));
  const l2 = phi.map((p) => Math.sqrt(
    Math.pow(90 - dd2, 2) / (Math.pow(Math.sin(p), 2) +
      Math.pow(Math.cos(p), 2) * Math.pow(90 - dd2, 2) / 8100)));

  const pol = (th, r) => [r * Math.cos(th), r * Math.sin(th)];
  const patches = [];
  for (const m_ of [(m + 1) % 2, m]) {
    let inc = 1;
    const x1 = [], y1 = [];
    for (let i = 0; i < phi.length; i++) {
      const [cx, cy] = pol(phi[i] + s1 * D2Rb, l1[i]); x1.push(cx); y1.push(cy);
    }
    let th1, x2 = [], y2 = [], th2;
    if (m_ === 1) {
      if (s1 - 180 > s2) inc = -1;
      th1 = _arange(s1 - 180, s2, inc);
      for (let i = 0; i < phi.length; i++) {
        const [cx, cy] = pol(phi[i] + s2 * D2Rb, l2[i]); x2.push(cx); y2.push(cy);
      }
      th2 = _arange(s2 + 180, s1, -inc);
    } else {
      const hi = s1 - 180, lo = s2 - 180;
      if (lo > hi) inc = -1;
      th1 = _arange(hi, lo, -inc);
      for (let i = 0; i < phi.length; i++) {
        const [cx, cy] = pol(phi[i] + s2 * D2Rb, l2[i]); x2.push(cx); y2.push(cy);
      }
      x2.reverse(); y2.reverse();
      th2 = _arange(s2, s1, inc);
    }
    const xs1 = th1.map((t) => pol(t * D2Rb, 90)[0]);
    const ys1 = th1.map((t) => pol(t * D2Rb, 90)[1]);
    const xs2 = th2.map((t) => pol(t * D2Rb, 90)[0]);
    const ys2 = th2.map((t) => pol(t * D2Rb, 90)[1]);
    const xs = x1.concat(xs1, x2, xs2);
    const ys = y1.concat(ys1, y2, ys2);
    // ObsPy swaps (y,x): horizontal = y (East), vertical = x (North). Normalise
    // to unit radius (divide by 90). Store as [east, north].
    const pts = [];
    for (let i = 0; i < xs.length; i++) pts.push([ys[i] / 90, xs[i] / 90]);
    patches.push(pts);
  }
  return { comp: patches[0], dil: patches[1] };
}

// --- Canvas layer ---------------------------------------------------------- //
const BeachballCanvasLayer = L.Layer.extend({
  initialize(opts) {
    this._features = [];
    // Radius (px) = minR at mwBase, growing mwScale px per magnitude unit,
    // clamped to maxR. Steep enough that the dense Mw 3.5–5.5 range reads as
    // visibly different sizes, not a uniform field.
    this._opts = Object.assign(
      { minR: 4, maxR: 20, mwBase: 3.5, mwScale: 4.5, dotThreshold: 9000 },
      opts || {});
    this._hits = [];
    this._selectedId = null;
    this._colorMode = "mech";   // 'mech' | 'depth'
  },
  setSelected(id) { this._selectedId = id; if (this._map) this._reset(); },
  setColorMode(mode) { this._colorMode = mode; if (this._map) this._reset(); },
  _colorFor(f) { return this._colorMode === "depth" ? f.colorDepth : f.colorMech; },
  onAdd(map) {
    this._map = map;
    const canvas = this._canvas = L.DomUtil.create("canvas", "mts-bb-canvas leaflet-zoom-hide");
    const size = map.getSize();
    canvas.width = size.x; canvas.height = size.y;
    canvas.style.position = "absolute";
    map.getPanes().overlayPane.appendChild(canvas);
    map.on("moveend viewreset zoomend resize", this._reset, this);
    this._reset();
  },
  onRemove(map) {
    L.DomUtil.remove(this._canvas);
    map.off("moveend viewreset zoomend resize", this._reset, this);
  },
  setFeatures(features) { this._features = features || []; if (this._map) this._reset(); },
  _reset() {
    if (!this._map) return;
    const size = this._map.getSize();
    const topLeft = this._map.containerPointToLayerPoint([0, 0]);
    L.DomUtil.setPosition(this._canvas, topLeft);
    this._canvas.width = size.x; this._canvas.height = size.y;
    this._draw();
  },
  _draw() {
    const map = this._map, size = map.getSize();
    const ctx = this._canvas.getContext("2d");
    ctx.clearRect(0, 0, size.x, size.y);
    this._hits = [];
    const pad = 30;
    // First pass: which features are in view?
    const vis = [];
    for (const f of this._features) {
      const ll = f._ll || (f._ll = L.latLng(f.lat, f.lon));
      const pt = map.latLngToContainerPoint(ll);
      if (pt.x < -pad || pt.y < -pad || pt.x > size.x + pad || pt.y > size.y + pad) continue;
      vis.push([f, pt]);
    }
    // Z-order: draw smallest magnitudes first so the largest events sit on top.
    vis.sort((a, b) => (a[0].mw || 0) - (b[0].mw || 0));
    const dots = vis.length > this._opts.dotThreshold;
    for (const [f, pt] of vis) {
      const o = this._opts;
      const r = Math.max(3, Math.min(o.maxR, o.minR + (f.mw - o.mwBase) * o.mwScale)) || 5;
      this._hits.push({ x: pt.x, y: pt.y, r, f });
      const color = this._colorFor(f);
      if (dots || !f.paths) this._drawDot(ctx, pt.x, pt.y, Math.max(3, r * 0.6), color);
      else this._drawBeach(ctx, pt.x, pt.y, r, f, color);
      if (f.event_id === this._selectedId) this._drawHighlight(ctx, pt.x, pt.y, r);
    }
    if (this._onModeChange) this._onModeChange(dots, vis.length);
  },
  _drawDot(ctx, x, y, r, color) {
    ctx.beginPath(); ctx.arc(x, y, r, 0, 2 * Math.PI);
    ctx.fillStyle = color; ctx.globalAlpha = 0.85; ctx.fill(); ctx.globalAlpha = 1;
    ctx.lineWidth = 0.7; ctx.strokeStyle = "#0b0f14"; ctx.stroke();
  },
  _drawBeach(ctx, cx, cy, r, f, color) {
    // white disc background
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, 2 * Math.PI);
    ctx.fillStyle = "#ffffff"; ctx.fill();
    // compressional region in mechanism/depth colour, then dilatational white
    const fillPoly = (pts, style) => {
      if (!pts || !pts.length) return;
      ctx.beginPath();
      ctx.moveTo(cx + pts[0][0] * r, cy - pts[0][1] * r);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(cx + pts[i][0] * r, cy - pts[i][1] * r);
      ctx.closePath(); ctx.fillStyle = style; ctx.fill();
    };
    fillPoly(f.paths.comp, color);
    fillPoly(f.paths.dil, "#ffffff");
    // outline
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, 2 * Math.PI);
    ctx.lineWidth = 0.8; ctx.strokeStyle = "#0b0f14"; ctx.stroke();
  },
  _drawHighlight(ctx, cx, cy, r) {
    ctx.beginPath(); ctx.arc(cx, cy, r + 4, 0, 2 * Math.PI);
    ctx.lineWidth = 3; ctx.strokeStyle = "#ffd23f"; ctx.stroke();
    ctx.beginPath(); ctx.arc(cx, cy, r + 4, 0, 2 * Math.PI);
    ctx.lineWidth = 1; ctx.strokeStyle = "#0b0f14"; ctx.stroke();
  },
  hitTest(containerPoint) {
    // search from the end (drawn last = on top)
    for (let i = this._hits.length - 1; i >= 0; i--) {
      const h = this._hits[i];
      const dx = containerPoint.x - h.x, dy = containerPoint.y - h.y;
      if (dx * dx + dy * dy <= h.r * h.r) return h.f;
    }
    return null;
  },
});
