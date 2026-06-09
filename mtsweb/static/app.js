/* MTS Solution Viewer — single-page frontend (vanilla JS + Leaflet). */
"use strict";

// ----------------------------------------------------------------------------
// State & constants
// ----------------------------------------------------------------------------
const MECH_COLOR = {
  reverse: "#e8553b", normal: "#4a90d9", "strike-slip": "#46b96b",
  oblique: "#b07cd6", unknown: "#8b98a5",
};
const PAGE_SIZE = 50;

const state = {
  meta: null,
  filters: {
    q: "", mw_min: null, mw_max: null, depth_min: null, depth_max: null,
    t0: null, t1: null, mech: new Set(), quality: new Set(),
    vr_min: 0, azgap_max: 360, bbox: null, has_external: false,
    include_failed: false,
  },
  sort: "time", order: "desc",
  page: 0, total: 0,
  map: null, bbLayer: null, tile: null,
  sliders: {},
  colorMode: "mech", selected: null,
  compare: new Set(JSON.parse(localStorage.getItem("mts_compare") || "[]")),
};

// Depth colour ramp (km) — shallow warm → deep cool, NZ-subduction friendly.
const DEPTH_BINS = [
  [15, "#e8553b"], [40, "#e8853b"], [70, "#e0c52e"], [120, "#46b96b"],
  [200, "#3a9bd9"], [350, "#4a5bd9"], [Infinity, "#8a4bd6"],
];
function depthColor(d) {
  if (d == null || isNaN(d)) return "#8b98a5";
  for (const [hi, c] of DEPTH_BINS) if (d <= hi) return c;
  return "#8a4bd6";
}

// Continuous colour ramps for the sandbox "colour by" options.
function _lerp(stops, t) {
  t = Math.max(0, Math.min(1, t));
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i][0]) {
      const [p0, c0] = stops[i - 1], [p1, c1] = stops[i];
      const f = (t - p0) / (p1 - p0 || 1);
      const m = (a, b) => Math.round(a + (b - a) * f);
      return `rgb(${m(c0[0], c1[0])},${m(c0[1], c1[1])},${m(c0[2], c1[2])})`;
    }
  }
  return `rgb(${stops[stops.length - 1][1].join(",")})`;
}
// viridis-ish (low→high): deep blue → teal → green → yellow
const _RAMP = [[0, [68, 1, 84]], [0.33, [59, 82, 139]], [0.55, [33, 145, 140]], [0.78, [94, 201, 98]], [1, [253, 231, 37]]];
const _rampColor = (v, lo, hi) => (v == null || isNaN(v)) ? "#8b98a5" : _lerp(_RAMP, (v - lo) / (hi - lo));
const mwColor = (v) => _rampColor(v, 3, 7.5);
const vrColor = (v) => (v == null) ? "#8b98a5" : _lerp([[0, [232, 85, 59]], [0.5, [224, 165, 46]], [1, [63, 185, 104]]], v / 100);   // red→amber→green
const azColor = (v) => (v == null) ? "#8b98a5" : _lerp([[0, [63, 185, 104]], [0.5, [224, 165, 46]], [1, [232, 85, 59]]], v / 360);    // good(green)→poor(red)
const stationsColor = (v) => (v == null) ? "#8b98a5" : _lerp([[0, [232, 85, 59]], [0.5, [224, 165, 46]], [1, [63, 185, 104]]], Math.min(1, v / 30));
const QUAL_COLOR = { Excellent: "#3fb968", Good: "#4a90d9", Fair: "#e3a92f", Poor: "#ec5b46" };
const qualityColor = (q) => QUAL_COLOR[q] || "#8b98a5";

// Resolve an event's colour for the current sandbox "colour by" mode.
function sandboxColorOf(e) {
  switch (sandboxColorMode()) {
    case "mech": return mechColor(e.mechanism_type);
    case "mw": return mwColor(e.mw);
    case "vr": return vrColor(e.vr);
    case "azgap": return azColor(e.az_gap);
    case "stations": return stationsColor(e.n_stations);
    case "quality": return qualityColor(e.quality);
    default: return depthColor(e.depth);
  }
}
const COLOR_LABEL = { depth: "depth", mech: "mechanism", mw: "magnitude", vr: "variance reduction", azgap: "az-gap", stations: "stations", quality: "quality" };

// ---- Sandbox colour-key (legend) ---------------------------------------- //
function _rampCss(fn, lo, hi) {
  const s = [];
  for (let i = 0; i <= 12; i++) s.push(fn(lo + (hi - lo) * i / 12));
  return `linear-gradient(90deg, ${s.join(",")})`;
}
function colorLegendSpec(maxDepth) {
  const mode = sandboxColorMode();
  if (mode === "mech") return { kind: "swatch", title: "Mechanism", items: (state.meta.mechanism_types || []).map((m) => [m, mechColor(m)]) };
  if (mode === "quality") return { kind: "swatch", title: "Quality", items: Object.entries(QUAL_COLOR) };
  if (mode === "depth") return { kind: "ramp", title: "Depth (km)", lo: 0, hi: maxDepth || 300, css: _rampCss(depthColor, 0, maxDepth || 300) };
  if (mode === "mw") return { kind: "ramp", title: "Magnitude (Mw)", lo: 3, hi: 7.5, css: _rampCss(mwColor, 3, 7.5) };
  if (mode === "vr") return { kind: "ramp", title: "Variance reduction (%)", lo: 0, hi: 100, css: _rampCss(vrColor, 0, 100) };
  if (mode === "azgap") return { kind: "ramp", title: "Azimuthal gap (°)", lo: 0, hi: 360, css: _rampCss(azColor, 0, 360) };
  if (mode === "stations") return { kind: "ramp", title: "Station count", lo: 0, hi: 30, css: _rampCss(stationsColor, 0, 30) };
  return null;
}
function renderColorLegend(maxDepth) {
  const host = document.getElementById("xsLegend"); if (!host) return;
  const spec = colorLegendSpec(maxDepth);
  if (!spec) { host.hidden = true; host.replaceChildren(); return; }
  host.hidden = false;
  const kids = [el("div", { class: "leg-title" }, spec.title)];
  if (spec.kind === "swatch") {
    const row = el("div", { class: "leg-swatches" });
    for (const [name, c] of spec.items) row.append(el("span", { class: "leg-sw" }, el("i", { style: `background:${c}` }), name));
    kids.push(row);
  } else {
    const mid = Math.round((spec.lo + spec.hi) / 2);
    kids.push(el("div", { class: "leg-bar", style: `background:${spec.css}` }));
    kids.push(el("div", { class: "leg-scale" },
      el("span", {}, String(Math.round(spec.lo))), el("span", {}, String(mid)), el("span", {}, String(Math.round(spec.hi)))));
  }
  host.replaceChildren(...kids);
}
function clearColorLegend() { const h = document.getElementById("xsLegend"); if (h) { h.hidden = true; h.replaceChildren(); } }
// Client-side QC check (mirrors the server thresholds from /api/meta) so the
// list can badge failing solutions when "Show QC-failed" is on.
function qcFail(ev) {
  const t = (state.meta && state.meta.qc && state.meta.qc.thresholds) || {};
  const r = [];
  if (ev.mw == null || ev.mw > (t.max_mw ?? 8)) r.push("implausible Mw");
  if (ev.n_stations == null || ev.n_stations < (t.min_stations ?? 8)) r.push(`<${t.min_stations ?? 8} stations`);
  if (ev.variance_reduction != null && ev.variance_reduction < (t.min_vr ?? 40)) r.push(`VR<${t.min_vr ?? 40}%`);
  if (ev.az_gap != null && ev.az_gap > (t.max_azgap ?? 180)) r.push(`az-gap>${t.max_azgap ?? 180}°`);
  return r;
}

function mechBucket(t) {
  if (!t) return "unknown";
  const m = t.toUpperCase();
  if (m.includes("NORMAL")) return "normal";
  if (m.includes("REVERSE") || m.includes("THRUST")) return "reverse";
  if (m.includes("STRIKE")) return "strike-slip";
  return "oblique";
}
const mechColor = (t) => MECH_COLOR[mechBucket(t)];

// ----------------------------------------------------------------------------
// Small utilities
// ----------------------------------------------------------------------------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") n.className = v;
    else if (k === "html") n.innerHTML = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (v !== null && v !== undefined) n.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null) n.append(kid.nodeType ? kid : document.createTextNode(kid));
  return n;
};
const fmt = (v, d = 1) => (v === null || v === undefined || v === "") ? "–" : Number(v).toFixed(d);
const fmtInt = (v) => (v === null || v === undefined) ? "–" : Math.round(v);
const epochToDate = (e) => new Date(e * 1000).toISOString().slice(0, 10);
const isoShort = (s) => s ? s.replace("T", " ").replace(/\.\d+Z$/, "").slice(0, 19) : "–";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[c]));

function toast(msg) {
  const t = $("#toast"); t.textContent = msg; t.hidden = false;
  clearTimeout(t._timer); t._timer = setTimeout(() => (t.hidden = true), 2400);
}
function debounce(fn, ms) { let h; return (...a) => { clearTimeout(h); h = setTimeout(() => fn(...a), ms); }; }

async function api(path) {
  const r = await fetch(path);
  if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
  return r.json();
}

// ----------------------------------------------------------------------------
// Dual-range slider component
// ----------------------------------------------------------------------------
function makeDualRange(container, { min, max, step, fmt: f = (v) => v, onChange }) {
  container.innerHTML = "";
  const track = el("div", { class: "track" });
  const fill = el("div", { class: "fill" });
  const lo = el("input", { type: "range", min, max, step, value: min });
  const hi = el("input", { type: "range", min, max, step, value: max });
  const vals = el("div", { class: "vals" });
  const loLbl = el("span"), hiLbl = el("span");
  vals.append(loLbl, hiLbl);
  container.append(track, fill, lo, hi, vals);

  const obj = { min, max, lo, hi, atEnds: () => +lo.value === min && +hi.value === max,
                value: () => [+lo.value, +hi.value] };

  function paint() {
    let a = +lo.value, b = +hi.value;
    if (a > b) { if (document.activeElement === lo) hi.value = a, b = a; else lo.value = b, a = b; }
    const pa = ((a - min) / (max - min)) * 100, pb = ((b - min) / (max - min)) * 100;
    fill.style.left = pa + "%"; fill.style.width = (pb - pa) + "%";
    loLbl.textContent = f(a); hiLbl.textContent = f(b);
  }
  const fire = () => { paint(); onChange(obj); };
  lo.addEventListener("input", paint); hi.addEventListener("input", paint);
  lo.addEventListener("change", fire); hi.addEventListener("change", fire);
  obj.set = (a, b) => { lo.value = a; hi.value = b; paint(); };
  obj.reset = () => { lo.value = min; hi.value = max; paint(); };
  paint();
  return obj;
}

// ----------------------------------------------------------------------------
// Query construction
// ----------------------------------------------------------------------------
function filterParams() {
  const f = state.filters, p = new URLSearchParams();
  if (f.q) p.set("q", f.q);
  if (f.mw_min != null) p.set("mw_min", f.mw_min);
  if (f.mw_max != null) p.set("mw_max", f.mw_max);
  if (f.depth_min != null) p.set("depth_min", f.depth_min);
  if (f.depth_max != null) p.set("depth_max", f.depth_max);
  if (f.t0 != null) p.set("t0", f.t0);
  if (f.t1 != null) p.set("t1", f.t1);
  if (f.mech.size) p.set("mech", [...f.mech].join(","));
  if (f.quality.size) p.set("quality", [...f.quality].join(","));
  if (f.vr_min > 0) p.set("vr_min", f.vr_min);
  if (f.azgap_max < 360) p.set("azgap_max", f.azgap_max);
  if (f.bbox) p.set("bbox", f.bbox);
  if (f.has_external) p.set("has_external", "1");
  if (f.include_failed) p.set("include_failed", "1");
  return p;
}

// ----------------------------------------------------------------------------
// Shareable filter permalinks — full browse state lives in the URL hash.
// ----------------------------------------------------------------------------
function isBrowseHash(h) { return !h || h === "#" || h === "#/" || h.startsWith("#/?"); }
function browseQuery(h) { const i = (h || "").indexOf("?"); return i >= 0 ? h.slice(i + 1) : ""; }

function serializeBrowse() {
  const p = filterParams();
  if (state.sort !== "time") p.set("sort", state.sort);
  if (state.order !== "desc") p.set("order", state.order);
  if (state.colorMode !== "mech") p.set("color", state.colorMode);
  return p.toString();
}

function browseHref() { const qs = serializeBrowse(); return "#/" + (qs ? "?" + qs : ""); }

// Keep the browse URL in sync (no re-route — uses replaceState).
function updateHash() {
  if (!isBrowseHash(location.hash)) return;
  const qs = serializeBrowse();
  history.replaceState(null, "", "#/" + (qs ? "?" + qs : ""));
}

function applyBrowse(qs) {
  const p = new URLSearchParams(qs), f = state.filters;
  f.q = p.get("q") || "";
  f.mw_min = p.has("mw_min") ? +p.get("mw_min") : null;
  f.mw_max = p.has("mw_max") ? +p.get("mw_max") : null;
  f.depth_min = p.has("depth_min") ? +p.get("depth_min") : null;
  f.depth_max = p.has("depth_max") ? +p.get("depth_max") : null;
  f.t0 = p.has("t0") ? +p.get("t0") : null;
  f.t1 = p.has("t1") ? +p.get("t1") : null;
  f.mech = new Set(p.get("mech") ? p.get("mech").split(",") : []);
  f.quality = new Set(p.get("quality") ? p.get("quality").split(",") : []);
  f.vr_min = p.has("vr_min") ? +p.get("vr_min") : 0;
  f.azgap_max = p.has("azgap_max") ? +p.get("azgap_max") : 360;
  f.bbox = p.get("bbox") || null;
  f.has_external = p.get("has_external") === "1";
  f.include_failed = p.get("include_failed") === "1";
  state.sort = p.get("sort") || "time";
  state.order = p.get("order") || "desc";
  state.colorMode = p.get("color") || "mech";
  syncFilterUI();
}

function syncFilterUI() {
  const f = state.filters, ex = state.meta.extent;
  const mwMin = Math.floor(ex.c ?? 2), mwMax = Math.min(Math.ceil(ex.d ?? 8), 8);
  const dMax = Math.ceil(ex.f ?? 300);
  const tMin = Math.floor(ex.a ?? 0), tMax = Math.ceil(ex.b ?? 1);
  $("#q").value = f.q;
  if (state.sliders.mw) {
    state.sliders.mw.set(f.mw_min ?? mwMin, f.mw_max ?? mwMax);
    state.sliders.depth.set(f.depth_min ?? 0, f.depth_max ?? dMax);
    state.sliders.time.set(f.t0 ?? tMin, f.t1 ?? tMax);
  }
  $("#vrMin").value = f.vr_min; $("#vrVal").textContent = f.vr_min;
  $("#azMax").value = f.azgap_max; $("#azVal").textContent = f.azgap_max;
  $("#hasExternal").checked = f.has_external;
  $("#qcToggle").checked = !f.include_failed;   // switch on = QC active
  $("#bboxFilter").checked = !!f.bbox;
  $("#sortSel").value = `${state.sort}:${state.order}`;
  $("#colorMode").value = state.colorMode;
  buildFacets();
  if (state.bbLayer) state.bbLayer.setColorMode(state.colorMode);
  renderLegend();
  updateActiveFilterCount();
}

function updateActiveFilterCount() {
  const f = state.filters;
  const count = [
    f.q,
    f.mw_min != null || f.mw_max != null,
    f.depth_min != null || f.depth_max != null,
    f.t0 != null || f.t1 != null,
    f.mech.size,
    f.quality.size,
    f.vr_min > 0,
    f.azgap_max < 360,
    f.bbox,
    f.has_external,
    f.include_failed,
  ].filter(Boolean).length;
  const label = $("#activeFilterCount");
  label.textContent = count ? `${count} active` : "All solutions";
  label.classList.toggle("active", count > 0);
}

// ----------------------------------------------------------------------------
// Resizable browse panels (filters | map | results)
// ----------------------------------------------------------------------------
function wireResizers() {
  const vb = $("#view-browse");
  applySavedPanelWidths();
  setupResizer($("#resizeL"), "filters", "--col-filters", 1, [200, 560]);
  setupResizer($("#resizeR"), "results", "--col-results", -1, [260, 620]);
  window.addEventListener("resize", debounce(() => {
    applySavedPanelWidths();
    if (state.map) state.map.invalidateSize();
    // The section's V.E. (and any fixed-factor height) is computed from the plot
    // width, so re-plot the cross-section on resize (from cached data — no
    // refetch, and without disturbing the user's map pan/zoom).
    if (state.sandboxChart && $("#sandboxPlotType").value === "cross-section" && !$("#view-sandbox").hidden) {
      replotCrossSection();
    }
  }, 150));
}

function savedPanelWidths() {
  try { return JSON.parse(localStorage.getItem("mts_cols") || "{}"); }
  catch (e) { return {}; }
}

function constrainedPanelWidths(filters, results) {
  const vb = $("#view-browse");
  const minFilters = 200, minResults = 260, minMap = 320, gutters = 10;
  let left = Math.max(minFilters, Math.min(560, filters || 296));
  let right = Math.max(minResults, Math.min(620, results || 388));
  const available = vb.clientWidth - minMap - gutters;
  const excess = left + right - available;
  if (excess > 0) {
    const shrinkable = (left - minFilters) + (right - minResults);
    if (shrinkable > 0) {
      left -= excess * (left - minFilters) / shrinkable;
      right -= excess * (right - minResults) / shrinkable;
    }
    left = Math.max(minFilters, left);
    right = Math.max(minResults, Math.min(right, available - left));
  }
  return { filters: left, results: right };
}

function applySavedPanelWidths() {
  const vb = $("#view-browse");
  if (window.matchMedia("(max-width: 900px)").matches) {
    vb.style.removeProperty("--col-filters");
    vb.style.removeProperty("--col-results");
    return;
  }
  const saved = savedPanelWidths();
  const widths = constrainedPanelWidths(saved.filters, saved.results);
  vb.style.setProperty("--col-filters", widths.filters + "px");
  vb.style.setProperty("--col-results", widths.results + "px");
}

function setupResizer(handle, key, cssVar, sign, [lo, hi]) {
  if (!handle) return;
  handle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const vb = $("#view-browse");
    const startX = e.clientX;
    const startW = parseFloat(getComputedStyle(vb).getPropertyValue(cssVar)) ||
      (key === "filters" ? 296 : 388);
    const otherVar = key === "filters" ? "--col-results" : "--col-filters";
    const otherW = parseFloat(getComputedStyle(vb).getPropertyValue(otherVar)) ||
      (key === "filters" ? 388 : 296);
    const viewportHi = vb.clientWidth - otherW - 320 - 10;
    handle.classList.add("dragging");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    const onMove = (ev) => {
      const w = Math.max(lo, Math.min(hi, viewportHi,
        startW + sign * (ev.clientX - startX)));
      vb.style.setProperty(cssVar, w + "px");
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      handle.classList.remove("dragging");
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      if (state.map) state.map.invalidateSize();   // re-fit Leaflet after resize
      const cur = savedPanelWidths();
      cur[key] = parseFloat(getComputedStyle(vb).getPropertyValue(cssVar));
      localStorage.setItem("mts_cols", JSON.stringify(cur));
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
  // Double-click a divider to reset that panel to its default width.
  handle.addEventListener("dblclick", () => {
    $("#view-browse").style.removeProperty(cssVar);
    const cur = savedPanelWidths();
    delete cur[key]; localStorage.setItem("mts_cols", JSON.stringify(cur));
    if (state.map) state.map.invalidateSize();
  });
}

// Highlight + recenter the last-opened event when returning to the map.
function recenterSelected() {
  if (!state.selected || !state.bbLayer) return;
  state.bbLayer.setSelected(state.selected.id);
  const { lat, lon } = state.selected;
  if (lat != null && lon != null) {
    state.map.setView(L.latLng(lat, lon), Math.max(state.map.getZoom(), 7));
  }
}

function restoreBboxView() {
  if (!state.filters.bbox || !state.map) return false;
  const values = state.filters.bbox.split(",").map(Number);
  if (values.length !== 4 || values.some((v) => !Number.isFinite(v))) return false;
  const [west, south, east, north] = values;
  state._preserveBboxOnce = true;
  state.map.fitBounds([[south, west], [north, east]], { animate: false });
  return true;
}

function zoomToData() {
  const points = state.mapPoints || [];
  if (!points.length) {
    toast("No matching events to show");
    return;
  }
  if (points.length === 1) {
    state.map.setView(points[0], Math.max(state.map.getZoom(), 8));
    return;
  }
  state.map.fitBounds(L.latLngBounds(points), {
    animate: false,
    padding: [36, 36],
    maxZoom: 9,
  });
}

// Clipboard with a fallback (navigator.clipboard needs a secure context).
function copyText(text, okMsg) {
  const done = () => toast(okMsg);
  const fallback = () => {
    const ta = el("textarea", {}); ta.value = text;
    ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.append(ta); ta.select();
    try { document.execCommand("copy"); done(); }
    catch (e) { toast("Copy this URL: " + text); }
    ta.remove();
  };
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(fallback);
    } else fallback();
  } catch (e) { fallback(); }
}

// ----------------------------------------------------------------------------
// Map
// ----------------------------------------------------------------------------
function initMap() {
  const m = state.meta;
  state.map = L.map("map", { zoomControl: true, worldCopyJump: true })
    .setView(m.map_center, m.map_zoom);
  if (m.tile_url) {
    state.tile = L.tileLayer(m.tile_url, { attribution: m.tile_attribution, maxZoom: 12 })
      .addTo(state.map);
  }
  // Beachball canvas overlay (no clustering): one canvas, focal mechanisms
  // drawn from each event's nodal plane.
  state.bbLayer = new BeachballCanvasLayer();   // size ∝ Mw (see layer defaults)
  state.bbLayer._onModeChange = (dots, n) => setLegendNote(dots, n);
  state.bbLayer.addTo(state.map);

  // Hover tooltip + click navigation via canvas hit-testing.
  const tip = state._maptip = el("div", { class: "bb-tip" }); tip.hidden = true;
  $("#map").appendChild(tip);
  let lastHitId = null;
  state.map.on("mousemove", (e) => {
    const f = state.bbLayer.hitTest(e.containerPoint);
    if (f) {
      if (f.event_id !== lastHitId) {            // only rebuild the DOM on change
        lastHitId = f.event_id;
        tip.replaceChildren(                     // text nodes — no innerHTML/XSS
          el("div", { class: "tip-title" }, f.event_id),
          el("div", { class: "tip-grid" },
            el("span", {}, "Magnitude"), el("strong", {}, "Mw " + fmt(f.mw, 1)),
            el("span", {}, "Depth"), el("strong", {}, fmtInt(f.depth_km) + " km"),
            el("span", {}, "Mechanism"), el("strong", {}, f.mechanism_type || "Unknown"),
            el("span", {}, "Quality"), el("strong", {}, f.quality_label || "Unknown"),
            el("span", {}, "Origin"), el("strong", {}, isoShort(f.origin_time))),
          el("div", { class: "tip-note" }, "Click to open event details"));
        tip.hidden = false;
        state.map.getContainer().style.cursor = "pointer";
      }
      tip.style.left = (e.containerPoint.x + 14) + "px";
      tip.style.top = (e.containerPoint.y + 14) + "px";
    } else if (lastHitId !== null) {
      lastHitId = null; tip.hidden = true; state.map.getContainer().style.cursor = "";
    }
  });
  state.map.on("click", (e) => {
    const f = state.bbLayer.hitTest(e.containerPoint);
    if (f) navigate(`#/event/${f.event_id}`);
  });
  state.map.on("mouseout", () => {
    lastHitId = null;
    tip.hidden = true;
    state.map.getContainer().style.cursor = "";
  });

  state.map.on("moveend", () => {
    if (state._preserveBboxOnce) {
      state._preserveBboxOnce = false;
      return;
    }
    if (state.filters.bbox !== null) { applyBboxFromMap(); refresh(); }
  });
  renderLegend();
}

function applyBboxFromMap() {
  const b = state.map.getBounds();
  state.filters.bbox = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]
    .map((x) => x.toFixed(4)).join(",");
}

function renderLegend() {
  const lg = $("#maplegend");
  lg.innerHTML = "";
  if (state.colorMode === "depth") {
    lg.append(el("div", { style: "color:var(--muted);margin-bottom:4px" }, "Depth (km) · size ∝ Mw"));
    const labels = ["0–15", "15–40", "40–70", "70–120", "120–200", "200–350", "350+"];
    DEPTH_BINS.forEach(([, c], i) => lg.append(
      el("div", { class: "row" }, el("span", { class: "swatch", style: `background:${c}` }), labels[i])));
  } else {
    lg.append(el("div", { style: "color:var(--muted);margin-bottom:4px" }, "Mechanism · size ∝ Mw"));
    for (const [k, c] of Object.entries(MECH_COLOR)) {
      lg.append(el("div", { class: "row" }, el("span", { class: "swatch", style: `background:${c}` }), k));
    }
  }
  lg.append(el("div", { class: "legend-note", id: "legendNote" }, ""));
}
function setLegendNote(dots, n) {
  const note = $("#legendNote"); if (!note) return;
  note.textContent = dots
    ? `${n.toLocaleString()} in view — zoom/filter for beachballs`
    : "";
}

// Beachball unit-polygons are expensive-ish to compute, so cache per event id.
const bbCache = new Map();

async function updateMap() {
  const data = await api("/api/events.geojson?" + filterParams().toString());
  const feats = [];
  const points = [];
  for (const f of data.features) {
    const [lon, lat] = f.geometry.coordinates;
    const p = f.properties;
    points.push(L.latLng(lat, lon));
    let paths = bbCache.get(p.event_id);
    if (paths === undefined) {
      paths = null;
      if (p.np1_strike != null && p.np1_dip != null && p.np1_rake != null) {
        try { paths = beachballPaths(p.np1_strike, p.np1_dip, p.np1_rake); }
        catch (e) { paths = null; }
      }
      bbCache.set(p.event_id, paths);
    }
    feats.push({
      event_id: p.event_id, lat, lon,
      mw: (p.mw == null || isNaN(p.mw)) ? 4 : p.mw,
      mechanism_type: p.mechanism_type, depth_km: p.depth_km,
      origin_time: p.origin_time, quality_label: p.quality_label,
      n_stations: p.n_stations, paths,
      colorMech: mechColor(p.mechanism_type), colorDepth: depthColor(p.depth_km),
    });
  }
  state.mapPoints = points;
  $("#zoomToData").disabled = points.length === 0;
  state.bbLayer.setFeatures(feats);
}

// ----------------------------------------------------------------------------
// Results list + facets
// ----------------------------------------------------------------------------
function beachThumb(p, size) {
  if (p.has_focal_png) {
    const img = el("img", { class: "bball", src: `/api/events/${p.event_id}/assets/${p.event_id}_focal.png`,
                            loading: "lazy", width: size, height: size });
    img.addEventListener("error", () => img.replaceWith(colorDot(p, size)));
    return img;
  }
  return colorDot(p, size);
}
function colorDot(p, size) {
  return el("div", { class: "bball", style:
    `width:${size}px;height:${size}px;background:${mechColor(p.mechanism_type)};` });
}
function qbadge(q) { return el("span", { class: `qbadge q-${q || "unknown"}` }, q || "unknown"); }

async function updateList() {
  const p = filterParams();
  p.set("sort", state.sort); p.set("order", state.order);
  p.set("limit", PAGE_SIZE); p.set("offset", state.page * PAGE_SIZE);
  const data = await api("/api/events?" + p.toString());
  state.total = data.total;
  $("#resultCount").textContent = data.total.toLocaleString();

  const list = $("#resultList"); list.innerHTML = "";
  if (!data.events.length) list.append(el("div", { class: "empty", style: "padding:16px" }, "No events match."));
  for (const ev of data.events) {
    const row = el("div", { class: "evrow", onclick: () => navigate(`#/event/${ev.event_id}`) },
      beachThumb(ev, 34),
      el("div", { class: "meta" },
        el("div", { class: "id" }, ev.event_id),
        el("div", { class: "sub" }, `${isoShort(ev.origin_time)} · ${ev.mechanism_type || "?"}`),
        el("div", { class: "sub" }, `${ev.region || ""}`)),
      el("div", { class: "right" },
        el("div", { class: "mw" },
          (() => { const qf = qcFail(ev); return qf.length
            ? el("span", { class: "suspect", "data-tooltip": "Fails quality control: " + qf.join(", ") }, "QC ") : ""; })(),
          "Mw " + fmt(ev.mw, 1)),
        el("div", { class: "sub" }, fmtInt(ev.depth_km) + " km"),
        qbadge(ev.quality_label)));
    list.append(row);
  }
  // Pager
  const pages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
  $("#pageInfo").textContent = `Page ${state.page + 1} / ${pages}`;
  $("#prevPage").disabled = state.page <= 0;
  $("#nextPage").disabled = state.page >= pages - 1;
  updateFacetCounts(data.facets);
}

function buildFacets() {
  const mechBox = $("#mechFacets"); mechBox.innerHTML = "";
  for (const m of state.meta.mechanism_types) {
    mechBox.append(facetRow(m, mechColor(m), state.filters.mech, "mech"));
  }
  const qualBox = $("#qualFacets"); qualBox.innerHTML = "";
  const qcolors = { Excellent: "#46b96b", Good: "#4a90d9", Fair: "#e0a52e", Poor: "#e8553b" };
  for (const q of state.meta.quality_labels) {
    qualBox.append(facetRow(q, qcolors[q] || "#8b98a5", state.filters.quality, "quality"));
  }
}
function facetRow(name, color, set, kind) {
  const row = el("div", { class: "facet" + (set.size && !set.has(name) ? " off" : ""), "data-name": name },
    el("span", { class: "swatch", style: `background:${color}` }),
    el("span", { class: "fname" }, name),
    el("span", { class: "fcount", "data-count": name }, ""));
  row.addEventListener("click", () => {
    set.has(name) ? set.delete(name) : set.add(name);
    buildFacets(); state.page = 0; refresh();
  });
  return row;
}
function updateFacetCounts(facets) {
  for (const [name, c] of Object.entries(facets.mechanism_type || {})) {
    const n = $(`#mechFacets .fcount[data-count="${CSS.escape(name)}"]`); if (n) n.textContent = c;
  }
  for (const [name, c] of Object.entries(facets.quality_label || {})) {
    const n = $(`#qualFacets .fcount[data-count="${CSS.escape(name)}"]`); if (n) n.textContent = c;
  }
}

// ----------------------------------------------------------------------------
// Browse orchestration
// ----------------------------------------------------------------------------
const refresh = debounce(async () => {
  updateHash();
  updateActiveFilterCount();
  try { await Promise.all([updateList(), updateMap()]); }
  catch (e) { toast("Error: " + e.message); }
}, 180);

function wireFilters() {
  const ex = state.meta.extent;
  // Cap the visual Mw max at 8 so the dense 3–6 range has good resolution. A
  // handful of artifact solutions reach Mw ~10; "handle at max" sends no upper
  // bound, so those still appear by default and via the "Largest Mw" sort.
  const mwMin = Math.floor(ex.c ?? 2), mwMax = Math.min(Math.ceil(ex.d ?? 8), 8);
  const dMin = 0, dMax = Math.ceil(ex.f ?? 300);
  const tMin = Math.floor(ex.a ?? 0), tMax = Math.ceil(ex.b ?? 1);

  state.sliders.mw = makeDualRange($("#mwSlider"), {
    min: mwMin, max: mwMax, step: 0.1, fmt: (v) => v.toFixed(1),
    onChange: (o) => { const [a, b] = o.value();
      state.filters.mw_min = a > mwMin ? a : null; state.filters.mw_max = b < mwMax ? b : null;
      state.page = 0; refresh(); } });
  state.sliders.depth = makeDualRange($("#depthSlider"), {
    min: dMin, max: dMax, step: 1, fmt: (v) => v + "km",
    onChange: (o) => { const [a, b] = o.value();
      state.filters.depth_min = a > dMin ? a : null; state.filters.depth_max = b < dMax ? b : null;
      state.page = 0; refresh(); } });
  state.sliders.time = makeDualRange($("#timeSlider"), {
    min: tMin, max: tMax, step: 86400, fmt: (v) => epochToDate(v).slice(0, 7),
    onChange: (o) => { const [a, b] = o.value();
      state.filters.t0 = a > tMin ? a : null; state.filters.t1 = b < tMax ? b : null;
      state.page = 0; refresh(); } });

  $("#vrMin").addEventListener("input", (e) => { $("#vrVal").textContent = e.target.value;
    state.filters.vr_min = +e.target.value; state.page = 0; refresh(); });
  $("#azMax").addEventListener("input", (e) => { $("#azVal").textContent = e.target.value;
    state.filters.azgap_max = +e.target.value; state.page = 0; refresh(); });
  $("#hasExternal").addEventListener("change", (e) => { state.filters.has_external = e.target.checked;
    state.page = 0; refresh(); });
  $("#qcToggle").addEventListener("change", (e) => { state.filters.include_failed = !e.target.checked;
    state.page = 0; refresh(); });
  $("#bboxFilter").addEventListener("change", (e) => {
    if (e.target.checked) applyBboxFromMap(); else state.filters.bbox = null;
    state.page = 0; refresh(); });

  $("#q").addEventListener("input", debounce((e) => {
    state.filters.q = e.target.value.trim(); state.page = 0; refresh(); }, 250));

  $("#sortSel").addEventListener("change", (e) => {
    const [s, o] = e.target.value.split(":"); state.sort = s; state.order = o;
    state.page = 0; updateHash(); updateList(); });

  $("#colorMode").addEventListener("change", (e) => {
    state.colorMode = e.target.value;
    state.bbLayer.setColorMode(state.colorMode); renderLegend(); updateHash(); });

  $("#zoomToData").addEventListener("click", zoomToData);

  $("#copySearchLink").addEventListener("click", () => {
    updateHash();
    copyText(location.href, "Search link copied to clipboard");
  });

  $("#prevPage").addEventListener("click", () => { if (state.page > 0) { state.page--; updateList(); } });
  $("#nextPage").addEventListener("click", () => { state.page++; updateList(); });

  $("#resetFilters").addEventListener("click", resetFilters);

  for (const a of $$(".exportbar .exp")) {
    a.addEventListener("click", () => {
      window.location = `/api/export?format=${a.dataset.fmt}&` + filterParams().toString();
    });
  }
}

function resetFilters() {
  state.filters = { q: "", mw_min: null, mw_max: null, depth_min: null, depth_max: null,
    t0: null, t1: null, mech: new Set(), quality: new Set(), vr_min: 0, azgap_max: 360,
    bbox: null, has_external: false, include_failed: false };
  $("#q").value = ""; $("#vrMin").value = 0; $("#vrVal").textContent = "0";
  $("#azMax").value = 360; $("#azVal").textContent = "360";
  $("#hasExternal").checked = false; $("#bboxFilter").checked = false;
  $("#qcToggle").checked = true;   // QC back on
  state.sliders.mw.reset(); state.sliders.depth.reset(); state.sliders.time.reset();
  buildFacets(); state.page = 0; refresh();
}

// ----------------------------------------------------------------------------
// Detail view
// ----------------------------------------------------------------------------
function paramRow(k, v) { return el("tr", {}, el("td", {}, k), el("td", { class: "num" }, v)); }

function agreeClass(kind, v) {
  if (v == null) return "";
  if (kind === "kagan") return v < 20 ? "agree-good" : v < 40 ? "agree-mid" : "agree-bad";
  if (kind === "depth") return v < 5 ? "agree-good" : v < 15 ? "agree-mid" : "agree-bad";
  if (kind === "mw") return v < 0.2 ? "agree-good" : v < 0.4 ? "agree-mid" : "agree-bad";
  return "";
}

async function renderDetail(id) {
  const view = $("#view-detail"); view.innerHTML = "<div class='empty'>Loading…</div>";
  let d;
  try { d = await api(`/api/events/${id}`); }
  catch (e) {
    // Build via el()/text nodes — `id` comes from the URL hash and must not be
    // interpolated into innerHTML (XSS via a shared link).
    view.replaceChildren(el("div", { class: "empty" }, `Could not load ${id}: ${e.message}`));
    return;
  }
  const e = d.event;
  const inCompare = state.compare.has(id);
  state.selected = { id, lat: e.latitude, lon: e.longitude };

  view.innerHTML = "";
  view.append(el("div", { class: "crumbs" }, el("a", { "data-nav": browseHref() }, "‹ Back to browse")));

  // Header
  const head = el("div", { class: "detail-head" });
  head.append(
    el("div", { class: "detail-title" },
      el("h1", {}, `Event ${e.event_id}`),
      el("div", { class: "region" }, e.region || "")),
    el("div", { style: "flex:1" }),
    el("div", {},
      el("button", { class: "btn " + (inCompare ? "" : "btn-accent"),
        onclick: (ev) => { toggleCompare(id); ev.target.textContent = state.compare.has(id) ? "✓ In compare" : "+ Add to compare"; } },
        inCompare ? "✓ In compare" : "+ Add to compare")));
  view.append(head);

  // Key facts
  const kvs = el("div", { class: "kvs" });
  const kv = (k, v) => el("div", { class: "kv" }, el("span", { class: "k" }, k), v);
  kvs.append(
    kv("Origin", isoShort(e.origin_time)),
    kv("Lat/Lon", `${fmt(e.latitude, 3)}, ${fmt(e.longitude, 3)}`),
    kv("Depth", fmtInt(e.depth_km) + " km"),
    kv("Mw", fmt(e.mw, 2)), kv("ML", fmt(e.ml, 2)),
    kv("Mechanism", e.mechanism_type || "–"),
    kv("Quality", qbadge(e.quality_label)),
    kv("VR", fmt(e.variance_reduction, 0) + "%"));
  view.append(kvs);

  // QC verdict banner (failures hide this solution from the default view).
  if (d.qc && !d.qc.pass) {
    view.append(el("div", { class: "suspect-banner" },
      el("strong", {}, "Quality-control warning: "),
      "hidden from the default view. Reasons: " + d.qc.fails.join("; ") + ".",
      d.qc.warnings.length ? " Also note: " + d.qc.warnings.join("; ") + "." : ""));
  } else if (d.qc && d.qc.warnings.length) {
    view.append(el("div", { class: "suspect-banner" },
      el("strong", {}, "Note — "), d.qc.warnings.join("; ") + "."));
  }

  // Two-column body
  const grid = el("div", { class: "detail-grid" });

  // Left column: beachball + solution params
  const left = el("div", {});
  const bbCard = el("div", { class: "card" }, el("h3", {}, "Focal mechanism"));
  if (d.beachball_url) bbCard.append(el("img", { class: "beachball-big", src: d.beachball_url, onclick: (ev) => lightbox(ev.target.src) }));
  else bbCard.append(el("div", { class: "empty" }, "No beachball image"));
  left.append(bbCard);

  const sol = el("table", { class: "params" });
  sol.append(
    paramRow("NP1 strike/dip/rake", `${fmt(e.np1_strike,0)} / ${fmt(e.np1_dip,0)} / ${fmt(e.np1_rake,0)}`),
    paramRow("NP2 strike/dip/rake", `${fmt(e.np2_strike,0)} / ${fmt(e.np2_dip,0)} / ${fmt(e.np2_rake,0)}`),
    paramRow("T axis (val/pl/az)", `${fmt(e.t_len,2)} / ${fmt(e.t_plunge,0)} / ${fmt(e.t_az,0)}`),
    paramRow("N axis (val/pl/az)", `${fmt(e.n_len,2)} / ${fmt(e.n_plunge,0)} / ${fmt(e.n_az,0)}`),
    paramRow("P axis (val/pl/az)", `${fmt(e.p_len,2)} / ${fmt(e.p_plunge,0)} / ${fmt(e.p_az,0)}`),
    paramRow("DC / CLVD", `${fmt(e.dc_pct,0)}% / ${fmt(e.clvd_pct,0)}%`),
    paramRow("Scalar moment", e.scalar_moment ? e.scalar_moment.toExponential(2) + " dyne·cm" : "–"),
    paramRow("Kagan / ω", `${fmt(e.kagan_angle,1)}° / ${fmt(e.omega_angle,1)}°`),
    paramRow("Confidence", fmt(e.confidence_score, 1)));
  left.append(el("div", { class: "card" }, el("h3", {}, "Solution parameters"), sol));

  const prov = el("table", { class: "params" });
  prov.append(
    paramRow("Stations (MT)", `${e.n_stations}`),
    paramRow("Used phases / stations", `${fmtInt(e.used_phase_count)} / ${fmtInt(e.used_station_count)}`),
    paramRow("Azimuthal gap", fmt(e.az_gap, 0) + "°"),
    paramRow("Std error", fmt(e.standard_error, 3)),
    paramRow("Misfit", fmt(e.misfit, 3)));
  if (e.stations_used && e.stations_used.length)
    prov.append(paramRow("Station list", e.stations_used.join(", ")));
  left.append(el("div", { class: "card" }, el("h3", {}, "Provenance"), prov));
  grid.append(left);

  // Right column: comparison + diagnostics + assets
  const right = el("div", {});

  // Comparison card
  const cmpCard = el("div", { class: "card" }, el("h3", {}, "Comparison · GeoNet / GCMT"));
  if (!d.comparison.length) {
    cmpCard.append(el("div", { class: "empty" },
      "No external (GeoNet official / GCMT) solution ingested for this event. " +
      "Run `python -m mtsweb.external geonet` or `python -m mtsweb.external gcmt <file.ndk>` to populate."));
  } else {
    const t = el("table", { class: "cmptable" });
    t.append(el("tr", {}, el("th", {}, "Source"), el("th", {}, "Mw"),
      el("th", {}, "Depth"), el("th", {}, "NP1 (s/d/r)"),
      el("th", {}, "Kagan"), el("th", {}, "ΔDepth"), el("th", {}, "ΔMw")));
    // Our own row first
    t.append(el("tr", {},
      el("td", {}, el("strong", {}, "This study")), el("td", { class: "num" }, fmt(e.mw, 2)),
      el("td", { class: "num" }, fmtInt(e.depth_km)),
      el("td", { class: "num" }, `${fmt(e.np1_strike,0)}/${fmt(e.np1_dip,0)}/${fmt(e.np1_rake,0)}`),
      el("td", { class: "num" }, "—"), el("td", { class: "num" }, "—"), el("td", { class: "num" }, "—")));
    for (const c of d.comparison) {
      const s = c.solution, dl = c.deltas;
      t.append(el("tr", {},
        el("td", {}, c.source), el("td", { class: "num" }, fmt(s.mw, 2)),
        el("td", { class: "num" }, fmtInt(s.depth)),
        el("td", { class: "num" }, s.np1 ? s.np1.map((x) => fmt(x, 0)).join("/") : "–"),
        el("td", { class: "num " + agreeClass("kagan", dl.kagan_deg) }, dl.kagan_deg != null ? fmt(dl.kagan_deg, 1) + "°" : "–"),
        el("td", { class: "num " + agreeClass("depth", dl.depth_delta_km) }, dl.depth_delta_km != null ? fmt(dl.depth_delta_km, 1) : "–"),
        el("td", { class: "num " + agreeClass("mw", dl.mw_delta) }, dl.mw_delta != null ? fmt(dl.mw_delta, 2) : "–")));
    }
    cmpCard.append(t);
  }
  right.append(cmpCard);

  // Diagnostics images
  const diag = el("div", { class: "card" }, el("h3", {}, "Diagnostics"));
  const imgGrid = el("div", { class: "imggrid" });
  const wanted = [
    ["WaveformBest4.png", "Best 4 waveform fits"],
    ["WaveformFitQuality.png", "Waveform fit quality"],
    ["StationMap.jpg", "Station map"],
    ["AzGap.png", "Azimuthal gap"],
    ["DepthVariance.jpg", "Depth vs variance"],
    ["SourceType.png", "Hudson source type"],
    ["Map.jpg", "Location map"],
  ];
  const assetNames = new Set(d.assets.map((a) => a.name));
  let anyImg = false;
  for (const [name, cap] of wanted) {
    if (!assetNames.has(name)) continue;
    anyImg = true;
    const url = `/api/events/${id}/assets/${name}`;
    imgGrid.append(el("div", { class: "imgcard" },
      el("img", { src: url, loading: "lazy", onclick: (ev) => lightbox(ev.target.src) }),
      el("div", { class: "cap" }, cap)));
  }
  diag.append(anyImg ? imgGrid : el("div", { class: "empty" }, "No diagnostic images"));
  right.append(diag);

  // Downloads / assets
  const dl = el("div", { class: "card" }, el("h3", {}, "Downloads & provenance"));
  const links = el("div", { class: "assetlinks" });
  if (d.quakeml_url) links.append(el("a", { href: d.quakeml_url }, "QuakeML"));
  const summary = d.assets.find((a) => a.name.endsWith("_Summary.html"));
  if (summary) links.append(el("a", { href: summary.url, target: "_blank" }, "Summary (HTML)"));
  const pdf = d.assets.find((a) => a.name.endsWith("_Summary.pdf"));
  if (pdf) links.append(el("a", { href: pdf.url, target: "_blank" }, "Summary (PDF)"));
  const zip = d.assets.find((a) => a.name.endsWith("_archived_files.zip"));
  if (zip) links.append(el("a", { href: zip.url }, "Archive (zip)"));
  for (const fmtName of ["quakeml", "ndk", "csv", "geojson"])
    links.append(el("a", { href: `/api/export?format=${fmtName}&ids=${id}` }, fmtName.toUpperCase()));
  links.append(el("a", { onclick: () => copyText(location.origin + `/#/event/${id}`, "Permalink copied") }, "Copy permalink"));
  dl.append(links);
  right.append(dl);

  grid.append(right);
  view.append(grid);
}

function lightbox(src) {
  const lb = el("div", { class: "lightbox", onclick: () => lb.remove() }, el("img", { src }));
  document.body.append(lb);
}

// ----------------------------------------------------------------------------
// Compare view
// ----------------------------------------------------------------------------
function toggleCompare(id) {
  state.compare.has(id) ? state.compare.delete(id) : state.compare.add(id);
  localStorage.setItem("mts_compare", JSON.stringify([...state.compare]));
  $("#compareCount").textContent = state.compare.size;
  toast(state.compare.has(id) ? `Added ${id} to compare` : `Removed ${id}`);
}

async function renderCompare() {
  const view = $("#view-compare"); view.innerHTML = "";
  view.append(el("div", { class: "crumbs" }, el("a", { "data-nav": browseHref() }, "‹ Back to browse")));
  view.append(el("h1", {}, "Compare solutions"));
  const ids = [...state.compare];
  if (!ids.length) {
    view.append(el("div", { class: "empty" }, "No events selected. Open an event and click “Add to compare”."));
    return;
  }
  const details = await Promise.all(ids.map((id) => api(`/api/events/${id}`).catch(() => null)));
  const events = details.filter(Boolean).map((d) => d.event);

  // Pairwise Kagan matrix (computed client-side from nodal planes via the API deltas).
  view.append(el("div", { style: "margin:8px 0 16px" },
    el("button", { class: "btn", onclick: () => { state.compare.clear(); localStorage.setItem("mts_compare", "[]"); $("#compareCount").textContent = 0; renderCompare(); } }, "Clear all"),
    " ",
    el("a", { class: "btn", href: `/api/export?format=quakeml&ids=${ids.join(",")}` }, "Export QuakeML"),
    " ",
    el("a", { class: "btn", href: `/api/export?format=ndk&ids=${ids.join(",")}` }, "Export NDK"),
    " ",
    el("a", { class: "btn", href: `/api/export?format=csv&ids=${ids.join(",")}` }, "Export CSV")));

  // Cards
  const cols = el("div", { class: "compare-cols" });
  for (const d of details.filter(Boolean)) {
    const e = d.event;
    const card = el("div", { class: "cmpcard" });
    card.append(el("button", { class: "removebtn", onclick: () => { toggleCompare(e.event_id); renderCompare(); } }, "×"));
    card.append(el("div", {}, el("a", { "data-nav": `#/event/${e.event_id}` }, el("strong", {}, e.event_id))));
    if (d.beachball_url) card.append(el("img", { class: "bb", src: d.beachball_url }));
    const t = el("table", { class: "params" });
    t.append(
      paramRow("Origin", isoShort(e.origin_time)),
      paramRow("Mw", fmt(e.mw, 2)),
      paramRow("Depth", fmtInt(e.depth_km) + " km"),
      paramRow("Mechanism", e.mechanism_type || "–"),
      paramRow("NP1 s/d/r", `${fmt(e.np1_strike,0)}/${fmt(e.np1_dip,0)}/${fmt(e.np1_rake,0)}`),
      paramRow("VR", fmt(e.variance_reduction, 0) + "%"),
      paramRow("Quality", e.quality_label || "–"));
    card.append(t);
    cols.append(card);
  }
  view.append(cols);

  // Pairwise Kagan matrix via a dedicated compute call to the server.
  if (events.length >= 2) {
    try {
      const matrix = await api("/api/kagan_matrix?ids=" + ids.join(","));
      const mt = el("table", { class: "kagan-matrix", style: "margin-top:18px;border-collapse:collapse" });
      const header = el("tr", {}, el("th", {}, "Kagan °"));
      for (const id of matrix.ids) header.append(el("th", {}, id));
      mt.append(header);
      matrix.ids.forEach((id, i) => {
        const tr = el("tr", {}, el("th", {}, id));
        matrix.ids.forEach((_, j) => {
          const v = matrix.matrix[i][j];
          tr.append(el("td", { class: agreeClass("kagan", i === j ? null : v) },
            i === j ? "—" : (v == null ? "?" : fmt(v, 1))));
        });
        mt.append(tr);
      });
      view.append(el("h3", { style: "margin-top:22px" }, "Pairwise Kagan angles"), mt);
    } catch (e) { /* matrix endpoint optional */ }
  }
}

// ----------------------------------------------------------------------------
// Sandbox view
// ----------------------------------------------------------------------------
const KM_PER_DEG = 111.195;

function localXY(lat, lon, lat0, lon0) {
  const c = Math.cos(lat0 * Math.PI / 180);
  return { x: (lon - lon0) * KM_PER_DEG * c, y: (lat - lat0) * KM_PER_DEG };
}

function localLL(x, y, lat0, lon0) {
  const c = Math.cos(lat0 * Math.PI / 180);
  return [lat0 + y / KM_PER_DEG, lon0 + x / (KM_PER_DEG * c)];
}

function sandboxProfile() {
  const a = { lat: +$("#profileALat").value, lon: +$("#profileALon").value };
  const b = { lat: +$("#profileBLat").value, lon: +$("#profileBLon").value };
  const halfWidth = +$("#profileWidth").value;
  if (![a.lat, a.lon, b.lat, b.lon, halfWidth].every(Number.isFinite)) {
    throw new Error("Profile coordinates must be numeric");
  }
  const lat0 = (a.lat + b.lat) / 2, lon0 = (a.lon + b.lon) / 2;
  const ax = localXY(a.lat, a.lon, lat0, lon0), bx = localXY(b.lat, b.lon, lat0, lon0);
  const dx = bx.x - ax.x, dy = bx.y - ax.y;
  const length = Math.hypot(dx, dy);
  if (length < 1) throw new Error("Profile endpoints are too close together");
  return { a, b, halfWidth, lat0, lon0, ax, ux: dx / length, uy: dy / length, length };
}

function profileSwathLatLngs(profile) {
  const nx = -profile.uy, ny = profile.ux;
  const bx = profile.ax.x + profile.ux * profile.length;
  const by = profile.ax.y + profile.uy * profile.length;
  const w = profile.halfWidth;
  return [
    localLL(profile.ax.x + nx * w, profile.ax.y + ny * w, profile.lat0, profile.lon0),
    localLL(bx + nx * w, by + ny * w, profile.lat0, profile.lon0),
    localLL(bx - nx * w, by - ny * w, profile.lat0, profile.lon0),
    localLL(profile.ax.x - nx * w, profile.ax.y - ny * w, profile.lat0, profile.lon0),
  ];
}

function profileEvent(feature, profile) {
  const [lon, lat] = feature.geometry.coordinates;
  const p = feature.properties;
  if (p.depth_km == null || lat == null || lon == null) return null;
  const pt = localXY(lat, lon, profile.lat0, profile.lon0);
  const vx = pt.x - profile.ax.x, vy = pt.y - profile.ax.y;
  const along = vx * profile.ux + vy * profile.uy;
  const across = vx * -profile.uy + vy * profile.ux;
  if (along < 0 || along > profile.length || Math.abs(across) > profile.halfWidth) return null;
  return {
    id: p.event_id,
    lat, lon,
    along, across,
    depth: +p.depth_km,
    mw: p.mw == null ? null : +p.mw,
    mechanism_type: p.mechanism_type,
    origin_time: p.origin_time,
    strike: p.np1_strike == null ? null : +p.np1_strike,
    dip: p.np1_dip == null ? null : +p.np1_dip,
    rake: p.np1_rake == null ? null : +p.np1_rake,
    vr: p.variance_reduction == null ? null : +p.variance_reduction,
    az_gap: p.az_gap == null ? null : +p.az_gap,
    quality: p.quality_label, n_stations: p.n_stations,
  };
}

function niceCeil(v, step) {
  return Math.max(step, Math.ceil(v / step) * step);
}

// ----------------------------------------------------------------------------
// Sandbox plots — Highcharts (the profile map stays on Leaflet)
// ----------------------------------------------------------------------------
let _hcThemed = false;
function ensureHcTheme() {
  if (_hcThemed || typeof Highcharts === "undefined") return;
  _hcThemed = true;
  Highcharts.setOptions({
    lang: { thousandsSep: "," },
    colors: ["#4c91e8", "#46b96b", "#e3a92f", "#b07cd6", "#ea6956", "#3fb8b8"],
    chart: { backgroundColor: "transparent", style: { fontFamily: "Inter, -apple-system, system-ui, sans-serif" }, animation: false, plotBorderColor: "#303843", plotBorderWidth: 1 },
    title: { style: { color: "#e8ebf1", fontSize: "14px", fontWeight: "650" }, align: "left", margin: 16 },
    subtitle: { style: { color: "#a4acb5", fontSize: "12px" }, align: "left" },
    xAxis: { gridLineColor: "#222a33", lineColor: "#3a424d", tickColor: "#3a424d", labels: { style: { color: "#a4acb5" } }, title: { style: { color: "#d9dee4" } } },
    yAxis: { gridLineColor: "#222a33", lineColor: "#3a424d", tickColor: "#3a424d", labels: { style: { color: "#a4acb5" } }, title: { style: { color: "#d9dee4" } } },
    legend: { itemStyle: { color: "#c6ccd4" }, itemHoverStyle: { color: "#fff" } },
    tooltip: {
      // `outside: true` renders the tooltip in a top-level container so it sits
      // ABOVE the cross-section beachball canvas overlay (z-index) — otherwise it
      // hides behind the focal mechanisms.
      useHTML: true, outside: true, backgroundColor: "rgba(13,15,18,.97)", borderColor: "#3a424d",
      borderRadius: 8, borderWidth: 1, shadow: true, padding: 10, hideDelay: 80,
      style: { color: "#e8ebf1", fontSize: "12px", zIndex: 9999 },
    },
    credits: { enabled: false },
    plotOptions: { series: { animation: false, states: { inactive: { opacity: 0.35 } } } },
    // Client-side download of the chart (image) and the plotted data — never
    // sends anything to Highcharts' export server.
    exporting: {
      enabled: true, fallbackToExportServer: false, sourceWidth: 1280, sourceHeight: 720, scale: 2,
      filename: "mts-sandbox",
      chartOptions: { chart: { backgroundColor: "#0f1216" }, title: { style: { color: "#e8ebf1" } } },
      buttons: { contextButton: { enabled: false } },   // visible Export bar instead
    },
    navigation: {
      menuStyle: { background: "#161a20", border: "1px solid #2d3340", borderRadius: "8px", boxShadow: "0 10px 30px rgba(0,0,0,.5)", padding: "5px" },
      menuItemStyle: { color: "#c6ccd4", fontSize: "12px", padding: "6px 12px", borderRadius: "5px" },
      menuItemHoverStyle: { background: "#252b34", color: "#fff" },
    },
  });
}

// Consistent professional tooltip building blocks.
function ttHead(title) { return `<span style="font-size:12.5px;font-weight:700;color:#fff">${esc(title)}</span>`; }
function ttRow(label, value) {
  return `<br><span style="color:#8b96a2">${label}</span>&nbsp;<span style="color:#e8ebf1;font-weight:600">${value}</span>`;
}

function mountChart(config) {
  ensureHcTheme();
  clearColorLegend();   // colour plots re-render it after mounting
  // The toolbar (#sandboxTitle) owns the heading and #crossSectionSummary owns the
  // stats, so suppress the on-chart title to avoid doubled labels. Subtitles are
  // suppressed too unless a plot opts in (the cross-section keeps one for V.E.).
  config.title = { text: undefined };
  if (!config._keepSubtitle) config.subtitle = { text: undefined };
  delete config._keepSubtitle;
  state.linkHoverId = null;   // a re-mounted chart carries no hover halo
  if (state.sandboxChart) { state.sandboxChart.destroy(); state.sandboxChart = null; }
  const host = $("#crossSectionPlot");
  host.classList.remove("empty");
  host.replaceChildren();
  state.sandboxChart = Highcharts.chart(host, config);
  setTimeout(() => { if (state.sandboxChart) state.sandboxChart.reflow(); }, 30);
  return state.sandboxChart;
}

function statEvent(f) {
  const p = f.properties;
  let epoch = null;
  if (p.origin_time) { const t = Date.parse(p.origin_time.replace(" ", "T")); if (!isNaN(t)) epoch = t / 1000; }
  return { id: p.event_id, depth: p.depth_km == null ? null : +p.depth_km,
    mw: p.mw == null ? null : +p.mw, mechanism_type: p.mechanism_type, epoch,
    strike: p.np1_strike == null ? null : +p.np1_strike,
    dip: p.np1_dip == null ? null : +p.np1_dip,
    rake: p.np1_rake == null ? null : +p.np1_rake,
    vr: p.variance_reduction == null ? null : +p.variance_reduction,
    az_gap: p.az_gap == null ? null : +p.az_gap,
    quality: p.quality_label, n_stations: p.n_stations };
}

const mwRadius = (mw, a = 2.5, k = 1.8, max = 9) => Math.max(a, Math.min(max, a + ((mw || 3.5) - 3) * k));

// ---- Depth cross-section with focal-mechanism beachballs ----------------- //
const xsBbSize = () => { const v = parseFloat(($("#bbSize") || {}).value); return isFinite(v) ? v : 1; };
const xsBbThresh = () => { const v = parseFloat(($("#bbThresh") || {}).value); return isFinite(v) ? v : 0; };
const mwRadiusXS = (mw) => Math.max(5, Math.min(22, 5 + ((mw || 3.5) - 3.5) * 4)) * xsBbSize();
// Plots that draw focal-mechanism beachballs on a canvas overlay.
const BEACHBALL_PLOTS = new Set(["cross-section", "mag-time", "depth-mag"]);
function redrawBeachballs() {
  if (state.sandboxChart && BEACHBALL_PLOTS.has($("#sandboxPlotType").value)) drawXSBeachballs(state.sandboxChart);
}

// Section beachballs are reprojected onto the vertical section plane (GMT
// pscoupe-style back hemisphere) via sectionSdr() — so they read correctly in
// depth view rather than as map-view glyphs. Set false to fall back to map view.
const SECTION_REPROJECT = true;
let SECTION_PROJ_LABEL = SECTION_REPROJECT ? "section-projected (back hemisphere)" : "map-view (lower-hemisphere) mechanisms";

// Bidirectional map↔section linked hover (coordinated-views brushing): hovering
// a section glyph rings its epicentre on the map and vice-versa.
function highlightMapMarker(id, on) {
  const mk = state.profileMarkers && state.profileMarkers[id];
  if (!mk) return;
  if (on) { mk.setStyle({ weight: 2.4, color: "#fff" }); if (mk.setRadius) mk.setRadius((mk._baseRadius || 4) + 4); mk.bringToFront(); }
  else { mk.setStyle({ weight: 0.8, color: "#071018" }); if (mk.setRadius) mk.setRadius(mk._baseRadius || 4); }
}
function setLinkHover(id, source) {
  if (source === "map") {                       // hovering the map → ring the section glyph
    if (state.linkHoverId === (id || null)) return;   // avoid redundant full repaints
    state.linkHoverId = id || null;
    redrawBeachballs();
  } else {                                      // hovering the section → ring the map epicentre
    if (state._mapHi && state._mapHi !== id) highlightMapMarker(state._mapHi, false);
    state._mapHi = id || null;
    if (id) highlightMapMarker(id, true);
  }
}

// Beachballs are drawn on a CANVAS overlay above the Highcharts plot (the same
// approach the map uses) — SVG can't render ~1000+ multi-hundred-point paths
// without blocking the main thread. The invisible Highcharts markers underneath
// still drive zoom + tooltips. Geometry is computed once per event and cached.
function drawBeachCanvas(ctx, cx, cy, r, paths, color) {
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, 2 * Math.PI); ctx.fillStyle = "#fff"; ctx.fill();
  const poly = (pts, style) => {
    if (!pts || !pts.length) return;
    ctx.beginPath(); ctx.moveTo(cx + pts[0][0] * r, cy - pts[0][1] * r);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(cx + pts[i][0] * r, cy - pts[i][1] * r);
    ctx.closePath(); ctx.fillStyle = style; ctx.fill();
  };
  if (paths) { poly(paths.comp, color); poly(paths.dil, "#fff"); }
  else { ctx.beginPath(); ctx.arc(cx, cy, r, 0, 2 * Math.PI); ctx.fillStyle = color; ctx.globalAlpha = 0.72; ctx.fill(); ctx.globalAlpha = 1; }
  ctx.lineWidth = 0.8; ctx.strokeStyle = "#05070a"; ctx.beginPath(); ctx.arc(cx, cy, r, 0, 2 * Math.PI); ctx.stroke();
}

function drawXSBeachballs(chart) {
  let cv = chart.bbCanvas;
  if (!cv) {
    cv = chart.bbCanvas = document.createElement("canvas");
    cv.style.cssText = "position:absolute;left:0;top:0;pointer-events:none;z-index:6";
    chart.container.appendChild(cv);
  }
  if (cv.width !== chart.chartWidth) cv.width = chart.chartWidth;
  if (cv.height !== chart.chartHeight) cv.height = chart.chartHeight;
  const ctx = cv.getContext("2d");
  ctx.clearRect(0, 0, cv.width, cv.height);
  ctx.save();
  const byMw = chart.series[0].points
    .filter((p) => p.plotX != null && p.plotY != null)
    .sort((a, b) => (a.mw || 0) - (b.mw || 0));   // ascending → largest drawn last (on top)
  // Clip to the plot area expanded by the largest glyph, so a beachball sitting
  // at an axis extreme is drawn in full rather than cut by the plot edge.
  const m = byMw.reduce((mx, p) => Math.max(mx, mwRadiusXS(p.mw)), 8) + 2;
  ctx.beginPath(); ctx.rect(chart.plotLeft - m, chart.plotTop - m, chart.plotWidth + 2 * m, chart.plotHeight + 2 * m); ctx.clip();
  const thr = xsBbThresh();
  let nBall = 0, nDot = 0;
  for (const p of byMw) {
    const cx = chart.plotLeft + p.plotX, cy = chart.plotTop + p.plotY;
    const color = p.color || depthColor(p.depth);
    if ((p.mw || 0) < thr) {                       // below the cutoff → faint dot (declutter)
      ctx.beginPath(); ctx.arc(cx, cy, 2.1, 0, 2 * Math.PI);
      ctx.fillStyle = color; ctx.globalAlpha = 0.5; ctx.fill(); ctx.globalAlpha = 1;
      nDot++;
      continue;
    }
    nBall++;
    if (p._bb === undefined) {
      p._bb = null;
      if (p.s != null && p.d != null && p.r != null) { try { p._bb = beachballPaths(p.s, p.d, p.r); } catch (e) { p._bb = null; } }
    }
    drawBeachCanvas(ctx, cx, cy, mwRadiusXS(p.mw), p._bb, color);
  }
  if (state.linkHoverId != null) {              // linked-hover halo from the map
    const hp = chart.series[0].points.find((p) => p.id === state.linkHoverId && p.plotX != null);
    if (hp) {
      ctx.beginPath(); ctx.arc(chart.plotLeft + hp.plotX, chart.plotTop + hp.plotY, mwRadiusXS(hp.mw) + 5, 0, 2 * Math.PI);
      ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 2.5; ctx.stroke();
    }
  }
  ctx.restore();
  const cnt = document.getElementById("bbCount");
  if (cnt) cnt.textContent = nBall.toLocaleString() + " beachball" + (nBall === 1 ? "" : "s")
    + (nDot ? ` · ${nDot.toLocaleString()} as dots` : "");
}

// What the section's vertical axis can show. Depth is the true cross-section
// (reversed, V.E. + back-hemisphere reprojection apply); the others plot a
// per-event variable against along-profile distance (no V.E./reprojection).
const Y_AXES = {
  depth:    { field: "depth",      title: "Depth (km)",             reversed: true,  step: 25, hero: "Depth cross-section" },
  mw:       { field: "mw",         title: "Magnitude (Mw)",         reversed: false, step: 1,  hero: "Magnitude along A–B" },
  vr:       { field: "vr",         title: "Variance reduction (%)", reversed: false, step: 10, hero: "Variance reduction along A–B" },
  azgap:    { field: "az_gap",     title: "Azimuthal gap (°)",      reversed: false, step: 30, hero: "Azimuthal gap along A–B" },
  stations: { field: "n_stations", title: "Station count",          reversed: false, step: 5,  hero: "Station count along A–B" },
};

function plotCrossSectionHC(events, profile, colorMode) {
  const yMode = ($("#xsYAxis") || {}).value || "depth";
  const ycfg = Y_AXES[yMode] || Y_AXES.depth;
  const isDepth = yMode === "depth";
  const reproj = isDepth && SECTION_REPROJECT;
  const evs = events.filter((e) => e[ycfg.field] != null);     // need the chosen y value
  const ys = evs.map((e) => +e[ycfg.field]);
  const yMaxData = Math.max(1, ...ys), yMinData = Math.min(...ys);
  // nominal data range [lo, hi]; the axis is padded past it (below) so glyphs at
  // the surface / extremes are never clipped at the plot edge.
  const hi = isDepth ? niceCeil(Math.max(20, yMaxData), 25)
    : yMode === "vr" ? 100 : yMode === "azgap" ? 360 : niceCeil(yMaxData, ycfg.step);
  const lo = yMode === "mw" ? Math.max(0, Math.floor(yMinData)) : 0;
  // depth colour ramp range is independent of the y-axis
  const maxDepth = niceCeil(Math.max(20, ...evs.map((e) => e.depth || 0)), 25);

  const data = [...evs].sort((a, b) => (a.mw || 0) - (b.mw || 0)).map((e) => {
    // s/d/r drive the drawn glyph; on a DEPTH section they are reprojected
    // (back-hemisphere) angles, otherwise the map-view nodal plane. np1* always
    // keep the true map-view plane for the tooltip.
    let s = e.strike, d = e.dip, r = e.rake;
    if (reproj && e.strike != null && e.dip != null && e.rake != null) {
      const sr = sectionSdr(e.strike, e.dip, e.rake, profile.ux, profile.uy);
      s = sr[0]; d = sr[1]; r = sr[2];
    }
    return {
      x: e.along, y: +e[ycfg.field], mw: e.mw, s, d, r,
      np1s: e.strike, np1d: e.dip, np1r: e.rake,
      id: e.id, across: e.across, mech: e.mechanism_type, depth: e.depth,
      vr: e.vr, az_gap: e.az_gap, quality: e.quality, n_stations: e.n_stations,
      color: sandboxColorOf(e),
      // Full-size but transparent marker: the canvas paints the beachball on top,
      // while the marker gives a hit-area that matches the glyph (click/hover).
      marker: { radius: mwRadiusXS(e.mw), fillColor: "rgba(0,0,0,0)", lineWidth: 0 },
    };
  });
  const beachable = evs.filter((e) => e.strike != null).length;

  const plotW = Math.max(200, (($("#crossSectionPlot") || {}).clientWidth || 900) - 90);
  const containerH = Math.max(260, ($("#crossSectionPlot") || {}).clientHeight || 460);
  const pxPerKmX = plotW / profile.length;
  const fmtVE = (v) => (v >= 1 ? v.toFixed(1) + "×" : "1:" + (1 / v).toFixed(1));
  const chartCfg = { type: "scatter", zooming: { type: "xy" }, events: { render() { drawXSBeachballs(this); } } };
  // Pad BOTH ends of the value axis by the largest glyph radius (R px) so a
  // beachball at 0 km (or the deepest event) is never clipped by the plot edge.
  const R = mwRadiusXS(Math.max(3, ...evs.map((e) => e.mw || 0))) + 3, D = hi - lo;
  // For a filled plot, pad = R·D/(H−2R) makes the rendered edge gap exactly R px.
  const fillPad = (H) => (H > 2 * R + 1 ? (R * D) / (H - 2 * R) : D * 0.06);

  // V.E. only applies to a depth section (km vs km); the factor is ALWAYS reported
  // so an exaggerated section can never silently mislead. Other axes just fill.
  let yMin, yMax, subText;
  if (isDepth) {
    const veMode = ($("#xsVE") || {}).value || "fill";
    if (veMode === "fill") {
      const pad = fillPad(containerH - 70);
      yMin = lo - pad; yMax = hi + pad;
      subText = "V.E. ≈ " + fmtVE(((containerH - 70) / (yMax - yMin)) / pxPerKmX);
    } else {
      const ve = parseFloat(veMode), pxPerKmY = ve * pxPerKmX, pad = R / pxPerKmY;
      yMin = lo - pad; yMax = hi + pad;
      chartCfg.height = Math.round(Math.max(260, Math.min(2800, (yMax - yMin) * pxPerKmY + 70)));
      subText = "V.E. " + (ve === 1 ? "1:1 (true scale)" : ve + "×");
    }
    subText += ` · ±${profile.halfWidth} km swath · ${SECTION_PROJ_LABEL}`;
  } else {
    const pad = fillPad(containerH - 70);
    yMin = lo - pad; yMax = hi + pad;
    subText = `${beachable.toLocaleString()} mechanisms · ±${profile.halfWidth} km swath · map-view (lower-hemisphere) mechanisms`;
  }

  const labStyle = { color: "#cfd6df", fontWeight: "700", fontSize: "13px" };
  mountChart({
    chart: chartCfg,
    _keepSubtitle: true,
    subtitle: { text: subText, style: { fontSize: "11px" } },
    xAxis: { min: 0, max: profile.length, title: { text: "Distance along profile A–B (km)" }, gridLineWidth: 1,
      plotLines: [
        { value: 0, color: "rgba(255,255,255,.30)", width: 1, zIndex: 5, label: { text: "A", align: "left", x: 4, y: 16, style: labStyle } },
        { value: profile.length, color: "rgba(255,255,255,.30)", width: 1, zIndex: 5, label: { text: "B", align: "right", x: -4, y: 16, style: labStyle } },
      ] },
    yAxis: { min: yMin, max: yMax, reversed: ycfg.reversed, startOnTick: false, endOnTick: false, title: { text: ycfg.title }, gridLineWidth: 1 },
    legend: { enabled: false },
    tooltip: {
      pointFormatter() {
        return ttHead(this.id) +
          ttRow("Magnitude", "Mw " + (this.mw ?? 0).toFixed(1)) +
          ttRow("Depth", Math.round(this.depth) + " km") +
          ttRow("Along profile", Math.round(this.x) + " km") +
          ttRow("Off profile", Math.round(this.across) + " km") +
          ttRow("Mechanism", this.mech || "—") +
          (this.np1s != null ? ttRow("NP1 s/d/r", `${Math.round(this.np1s)} / ${Math.round(this.np1d)} / ${Math.round(this.np1r)}`) : "") +
          `<br><span style="color:#6b7682;font-size:11px">click to open event</span>`;
      },
    },
    plotOptions: { scatter: { cursor: "pointer", point: { events: {
      click() { if (this.id) navigate(`#/event/${this.id}`); },
      mouseOver() { setLinkHover(this.id, "section"); },
      mouseOut() { setLinkHover(null, "section"); },
    } } } },
    series: [{ name: "Hypocentres", data, marker: { fillOpacity: 0.5, lineWidth: 0, states: { hover: { lineWidthPlus: 0, radiusPlus: 2 } } } }],
  });
  renderColorLegend(maxDepth);
  $("#sandboxTitle").textContent = ycfg.hero;   // heading reflects the chosen axis
}

// V.E. only makes sense for a depth section; hide it for the other axes.
function syncYAxisControls() {
  const ve = $("#veRow");
  if (ve) ve.style.display = (($("#xsYAxis") || {}).value || "depth") === "depth" ? "" : "none";
}

// ---- Depth distribution histogram ---------------------------------------- //
function plotDepthHistogram(events) {
  const depths = events.map((e) => e.depth).filter((d) => d != null);
  const maxD = niceCeil(Math.max(20, ...depths), 25);
  const binSel = ($("#histBin") || {}).value || "auto";
  const binW = binSel === "auto" ? (maxD <= 100 ? 5 : maxD <= 300 ? 10 : 20) : +binSel;
  const log = !!($("#histLog") && $("#histLog").checked);
  const nb = Math.ceil(maxD / binW);
  const counts = new Array(nb).fill(0);
  for (const d of depths) counts[Math.min(nb - 1, Math.floor(d / binW))]++;
  const data = counts.map((c, i) => [i * binW + binW / 2, c || null]);   // null bins draw no bar (log-safe)
  const sorted = [...depths].sort((a, b) => a - b); const med = sorted[sorted.length >> 1];
  mountChart({
    chart: { type: "column" },
    title: { text: "Depth distribution" },
    subtitle: { text: `${depths.length.toLocaleString()} events · ${binW} km bins` },
    xAxis: { min: 0, max: maxD, title: { text: "Focal depth (km)" }, plotLines: [{ value: med, color: "#e3a92f", dashStyle: "Dash", width: 1.6, zIndex: 5, label: { text: `median ${fmtInt(med)} km`, style: { color: "#e3a92f" } } }] },
    yAxis: { type: log ? "logarithmic" : "linear", min: log ? null : 0, title: { text: "Number of events" + (log ? " (log)" : "") } },
    legend: { enabled: false },
    tooltip: { headerFormat: "", pointFormatter() {
      return ttHead(`${Math.round(this.x - binW / 2)}–${Math.round(this.x + binW / 2)} km`) +
        ttRow("Events", this.y.toLocaleString()) + ttRow("Share", (100 * this.y / depths.length).toFixed(1) + "%");
    } },
    plotOptions: { column: { color: "#4c91e8", borderWidth: 0, pointPadding: 0, groupPadding: 0, pointRange: binW } },
    series: [{ name: "Events", data }],
  });
  return `${depths.length.toLocaleString()} events · median depth ${fmtInt(med)} km · ${binW} km bins${log ? " · log" : ""}`;
}

// ---- Gutenberg–Richter magnitude–frequency (b-value) --------------------- //
function plotMagFreq(events) {
  const mags = events.map((e) => e.mw).filter((m) => m != null);
  if (mags.length < 5) { mountChart({ title: { text: "Gutenberg–Richter" }, series: [] }); return "too few magnitudes"; }
  const bw = +(($("#mfBin") || {}).value || 0.1);
  const mMin = Math.floor(Math.min(...mags) / bw) * bw;
  const mMaxRaw = Math.max(...mags);
  const nb = Math.round((mMaxRaw - mMin) / bw) + 1;
  const inc = new Array(nb).fill(0);
  for (const m of mags) inc[Math.min(nb - 1, Math.round((m - mMin) / bw))]++;
  const cum = new Array(nb).fill(0);
  for (let i = nb - 1, s = 0; i >= 0; i--) { s += inc[i]; cum[i] = s; }
  const magAt = (i) => +(mMin + i * bw).toFixed(2);
  // Mc: manual override (slider > 0) else the max-curvature peak of the incremental count.
  const mcManual = +(($("#mfMc") || {}).value || 0);
  let mcIdx;
  if (mcManual > 0) mcIdx = Math.max(0, Math.min(nb - 1, Math.round((mcManual - mMin) / bw)));
  else { mcIdx = 0; for (let i = 0; i < nb; i++) if (inc[i] > inc[mcIdx]) mcIdx = i; }
  const Mc = magAt(mcIdx);
  const above = mags.filter((m) => m >= Mc - 1e-9);
  const meanM = above.reduce((a, b) => a + b, 0) / above.length;
  const b = Math.log10(Math.E) / (meanM - (Mc - bw / 2));
  const aval = Math.log10(above.length) + b * Mc;
  const varM = above.reduce((a, m) => a + (m - meanM) ** 2, 0) / (above.length * (above.length - 1));
  const bErr = 2.3 * b * b * Math.sqrt(Math.max(varM, 0));
  const mMax = Math.max(mMaxRaw, Mc + 0.1);
  const cumData = [], incData = [];
  for (let i = 0; i < nb; i++) {
    if (cum[i] > 0) cumData.push({ x: magAt(i), y: cum[i], color: i >= mcIdx ? "#4c91e8" : "#6b7682" });
    if (inc[i] > 0) incData.push([magAt(i), inc[i]]);
  }
  const lineN = (m) => Math.pow(10, aval - b * m);
  mountChart({
    chart: { zooming: { type: "xy" } },
    title: { text: "Gutenberg–Richter (cumulative)" },
    subtitle: { text: `b = ${b.toFixed(2)} ± ${bErr.toFixed(2)} · a = ${aval.toFixed(2)} · Mc = ${Mc.toFixed(1)}${mcManual > 0 ? " (manual)" : ""} · N≥Mc = ${above.length.toLocaleString()}` },
    xAxis: { title: { text: "Magnitude (Mw)" }, plotLines: [{ value: Mc, color: "#46b96b", dashStyle: "Dash", width: 1.4, zIndex: 4, label: { text: `Mc ${Mc.toFixed(1)}`, style: { color: "#46b96b" } } }] },
    yAxis: { type: "logarithmic", min: 0.7, title: { text: "Cumulative N (≥ M)" } },
    legend: { enabled: true, align: "right", verticalAlign: "top", floating: true, backgroundColor: "rgba(13,15,18,.55)" },
    tooltip: { pointFormatter() {
      const inc = this.series.name === "incremental";
      return ttHead(inc ? `M = ${this.x.toFixed(1)}` : `M ≥ ${this.x.toFixed(1)}`) +
        ttRow(inc ? "In bin" : "Cumulative", this.y.toLocaleString() + " events");
    } },
    series: [
      { type: "line", name: "GR fit", data: [[Mc, lineN(Mc)], [mMax, lineN(mMax)]], color: "#e3a92f", dashStyle: "Dash", lineWidth: 2, marker: { enabled: false }, enableMouseTracking: false },
      { type: "scatter", name: "N ≥ M", data: cumData, marker: { radius: 4, symbol: "circle" } },
      { type: "scatter", name: "incremental", data: incData, color: "#ea6956", marker: { radius: 2.6, symbol: "diamond" }, visible: !!($("#mfInc") && $("#mfInc").checked) },
    ],
  });
  return `b = ${b.toFixed(2)} ± ${bErr.toFixed(2)} · Mc = ${Mc.toFixed(1)}${mcManual > 0 ? " (manual)" : ""} · ${mags.length.toLocaleString()} events`;
}

// ---- Magnitude vs time --------------------------------------------------- //
function plotMagTime(events, colorMode) {
  const pts = events.filter((e) => e.mw != null && e.epoch != null);
  // Beachballs (map-view) drawn on a canvas overlay, like the cross-section.
  const data = pts.map((e) => ({ x: e.epoch * 1000, y: e.mw, mw: e.mw, id: e.id, depth: e.depth, mech: e.mechanism_type,
    s: e.strike, d: e.dip, r: e.rake, color: sandboxColorOf(e),
    marker: { radius: mwRadiusXS(e.mw), fillColor: "rgba(0,0,0,0)", lineWidth: 0 } }));
  mountChart({
    chart: { type: "scatter", zooming: { type: "xy" }, events: { render() { drawXSBeachballs(this); } } },
    title: { text: "Magnitude vs time" },
    subtitle: { text: `${pts.length.toLocaleString()} events · colour = ${COLOR_LABEL[sandboxColorMode()] || "depth"}` },
    xAxis: { type: "datetime", title: { text: "Year" }, minPadding: 0.03, maxPadding: 0.03 },
    yAxis: { title: { text: "Magnitude (Mw)" }, minPadding: 0.06, maxPadding: 0.06, startOnTick: false, endOnTick: false },
    legend: { enabled: false },
    tooltip: { pointFormatter() {
      return ttHead(this.id) + ttRow("Magnitude", "Mw " + this.y.toFixed(1)) +
        ttRow("Depth", Math.round(this.depth) + " km") +
        ttRow("Date", Highcharts.dateFormat("%e %b %Y", this.x)) +
        (this.mech ? ttRow("Mechanism", this.mech) : "") +
        `<br><span style="color:#6b7682;font-size:11px">click to open event</span>`;
    } },
    plotOptions: { scatter: { cursor: "pointer", point: { events: { click() { if (this.id) navigate(`#/event/${this.id}`); } } } } },
    series: [{ name: "Events", data, marker: { symbol: "circle", fillOpacity: 0.5, lineWidth: 0 } }],
  });
  renderColorLegend(Math.max(20, ...pts.map((e) => e.depth || 0)));
  return `${pts.length.toLocaleString()} events`;
}

// ---- Cumulative seismicity rate ------------------------------------------ //
function plotCumulative(events) {
  const ev = events.filter((e) => e.epoch != null).sort((a, b) => a.epoch - b.epoch);
  const mode = ($("#cumMode") || {}).value || "count";
  const moment = (mw) => Math.pow(10, 1.5 * mw + 9.1);   // scalar seismic moment M0 (N·m)
  let cum = 0;
  const data = ev.map((e) => { cum += mode === "moment" ? (e.mw != null ? moment(e.mw) : 0) : 1; return [e.epoch * 1000, cum]; });
  const isMoment = mode === "moment";
  $("#sandboxTitle").textContent = isMoment ? "Cumulative seismic moment" : "Cumulative seismicity rate";
  mountChart({
    chart: { type: "area", zooming: { type: "x" } },
    xAxis: { type: "datetime", title: { text: "Time" } },
    yAxis: { title: { text: isMoment ? "Cumulative seismic moment ΣM₀ (N·m)" : "Cumulative count" }, min: 0 },
    legend: { enabled: false },
    tooltip: { pointFormatter() {
      return ttHead(Highcharts.dateFormat("%e %b %Y", this.x)) +
        ttRow(isMoment ? "ΣM₀" : "Cumulative", isMoment ? this.y.toExponential(2) + " N·m" : this.y.toLocaleString() + " events");
    } },
    plotOptions: { area: { color: isMoment ? "#b07cd6" : "#4c91e8", fillOpacity: 0.16, lineWidth: 2, marker: { enabled: false }, step: isMoment ? null : "left", threshold: 0 } },
    series: [{ name: "Cumulative", data }],
  });
  return isMoment ? `ΣM₀ = ${cum.toExponential(2)} N·m · ${ev.length.toLocaleString()} events`
    : `${ev.length.toLocaleString()} events · slope = rate`;
}

// ---- Depth vs magnitude -------------------------------------------------- //
function plotDepthMag(events, colorMode) {
  const pts = events.filter((e) => e.mw != null && e.depth != null);
  // Beachballs (map-view) drawn on a canvas overlay, like the cross-section.
  const data = pts.map((e) => ({ x: e.mw, y: e.depth, mw: e.mw, depth: e.depth, id: e.id, mech: e.mechanism_type,
    s: e.strike, d: e.dip, r: e.rake, color: sandboxColorOf(e),
    marker: { radius: mwRadiusXS(e.mw), fillColor: "rgba(0,0,0,0)", lineWidth: 0 } }));
  mountChart({
    chart: { type: "scatter", zooming: { type: "xy" }, events: { render() { drawXSBeachballs(this); } } },
    title: { text: "Depth vs magnitude" },
    subtitle: { text: `${pts.length.toLocaleString()} events · colour = ${COLOR_LABEL[sandboxColorMode()] || "depth"}` },
    xAxis: { title: { text: "Magnitude (Mw)" }, minPadding: 0.05, maxPadding: 0.05, startOnTick: false, endOnTick: false },
    yAxis: { reversed: true, title: { text: "Depth (km)" }, minPadding: 0.05, maxPadding: 0.05, startOnTick: false, endOnTick: false },
    legend: { enabled: false },
    tooltip: { pointFormatter() {
      return ttHead(this.id) + ttRow("Magnitude", "Mw " + this.x.toFixed(1)) +
        ttRow("Depth", Math.round(this.y) + " km") + (this.mech ? ttRow("Mechanism", this.mech) : "") +
        `<br><span style="color:#6b7682;font-size:11px">click to open event</span>`;
    } },
    plotOptions: { scatter: { cursor: "pointer", point: { events: { click() { if (this.id) navigate(`#/event/${this.id}`); } } } } },
    series: [{ name: "Events", data, marker: { symbol: "circle", fillOpacity: 0.5, lineWidth: 0 } }],
  });
  renderColorLegend(Math.max(20, ...pts.map((e) => e.depth || 0)));
  return `${pts.length.toLocaleString()} events`;
}

// ---- Mechanism breakdown ------------------------------------------------- //
function plotMechBreakdown(events) {
  const counts = {};
  for (const e of events) { const m = e.mechanism_type || "Unknown"; counts[m] = (counts[m] || 0) + 1; }
  const cats = (state.meta.mechanism_types || []).filter((m) => counts[m]);
  for (const m in counts) if (!cats.includes(m)) cats.push(m);
  const data = cats.map((m) => ({ name: m, y: counts[m], color: mechColor(m) }));
  const pie = (($("#mechChart") || {}).value || "bar") === "pie";
  const tip = { headerFormat: "", pointFormatter() {
    return ttHead(this.name) + ttRow("Events", this.y.toLocaleString()) +
      ttRow("Share", (100 * this.y / events.length).toFixed(1) + "%");
  } };
  mountChart(pie ? {
    chart: { type: "pie" },
    tooltip: tip,
    plotOptions: { pie: { borderColor: "#0b0f14", borderWidth: 1, dataLabels: { enabled: true, format: "{point.name}: {point.percentage:.0f}%", style: { color: "#c6ccd4", textOutline: "none", fontWeight: "500" } } } },
    series: [{ name: "Events", data }],
  } : {
    chart: { type: "column" },
    xAxis: { type: "category", title: { text: null }, labels: { rotation: -25, style: { fontSize: "11px" } } },
    yAxis: { title: { text: "Number of events" } },
    legend: { enabled: false },
    tooltip: tip,
    plotOptions: { column: { borderWidth: 0, dataLabels: { enabled: true, color: "#c6ccd4", style: { textOutline: "none" } } } },
    series: [{ name: "Events", data }],
  });
  return `${events.length.toLocaleString()} events · ${cats.length} mechanism classes`;
}

function initProfileMap() {
  if (state.profileMap) return;
  const m = state.meta;
  state.profileMap = L.map("profileMap", {
    zoomControl: true,
    attributionControl: true,
    scrollWheelZoom: false,
  }).setView(m.map_center, m.map_zoom);
  if (m.tile_url) {
    L.tileLayer(m.tile_url, { attribution: m.tile_attribution, maxZoom: 12 })
      .addTo(state.profileMap);
  }
  state.profileLayer = L.layerGroup().addTo(state.profileMap);
  // Click-to-draw: place A then B.
  state.profileMap.on("click", (e) => {
    if (!state.drawing) return;
    state._drawPts.push(e.latlng);
    if (state._drawPts.length === 1) {
      $("#profileALat").value = e.latlng.lat.toFixed(3);
      $("#profileALon").value = e.latlng.lng.toFixed(3);
      $("#profileMapSummary").textContent = "Draw mode — now click point B";
      state._drawTemp = L.circleMarker(e.latlng, { radius: 6, color: "#fff", weight: 2,
        fillColor: "#4c91e8", fillOpacity: 1 }).addTo(state.profileLayer);
    } else {
      $("#profileBLat").value = e.latlng.lat.toFixed(3);
      $("#profileBLon").value = e.latlng.lng.toFixed(3);
      endDrawProfile();
      drawSandboxPlot();
    }
  });
}

function startDrawProfile() {
  if (!state.profileMap) initProfileMap();
  state.drawing = true; state._drawPts = [];
  state.profileMap.getContainer().style.cursor = "crosshair";
  $("#drawProfile").classList.add("active");
  $("#profileMapSummary").textContent = "Draw mode — click point A";
  toast("Click two points on the map to set A then B");
}
function endDrawProfile() {
  state.drawing = false; state._drawPts = [];
  if (state.profileMap) state.profileMap.getContainer().style.cursor = "";
  $("#drawProfile").classList.remove("active");
}

function profileBounds(profile, events) {
  const b = L.latLngBounds([profile.a.lat, profile.a.lon], [profile.b.lat, profile.b.lon]);
  for (const ll of profileSwathLatLngs(profile)) b.extend(ll);
  for (const ev of events) b.extend([ev.lat, ev.lon]);
  return b;
}

function eventTooltip(ev, extra = "") {
  return `<div class="leaflet-tip-title">${esc(ev.id)}</div>` +
    `<div class="leaflet-tip-grid">` +
    `<span>Magnitude</span><strong>Mw ${esc(fmt(ev.mw, 1))}</strong>` +
    `<span>Depth</span><strong>${esc(fmtInt(ev.depth))} km</strong>` +
    `<span>Mechanism</span><strong>${esc(ev.mechanism_type || "Unknown")}</strong>` +
    (extra ? `<span>Profile</span><strong>${esc(extra)}</strong>` : "") +
    `</div>`;
}

function renderProfileMap(profile, selected, allFeatures, colorMode) {
  initProfileMap();
  const layer = state.profileLayer;
  layer.clearLayers();
  const selectedIds = new Set(selected.map((e) => e.id));

  for (const f of allFeatures) {
    const [lon, lat] = f.geometry.coordinates;
    const p = f.properties;
    if (lat == null || lon == null || p.depth_km == null) continue;
    if (selectedIds.has(p.event_id)) continue;
    L.circleMarker([lat, lon], {
      radius: 2.3,
      color: "#7b8794",
      weight: 0,
      fillColor: "#7b8794",
      fillOpacity: 0.18,
      interactive: false,
    }).addTo(layer);
  }

  L.polygon(profileSwathLatLngs(profile), {
    color: "#70acf5",
    weight: 1.2,
    opacity: 0.85,
    fillColor: "#4c91e8",
    fillOpacity: 0.12,
  }).bindTooltip(`Profile swath: ±${profile.halfWidth} km`, { sticky: true }).addTo(layer);

  L.polyline([[profile.a.lat, profile.a.lon], [profile.b.lat, profile.b.lon]], {
    color: "#ffffff",
    weight: 3,
    opacity: 0.95,
  }).bindTooltip(`A–B profile · ${fmt(profile.length, 0)} km`, { sticky: true }).addTo(layer);

  const endpoint = (latlng, label, latId, lonId) => {
    const mk = L.marker(latlng, {
      icon: L.divIcon({ className: "profile-endpoint", html: label, iconSize: [24, 24], iconAnchor: [12, 12] }),
      draggable: true, keyboard: true,
    }).addTo(layer);
    mk.bindTooltip("Drag to move", { direction: "top" });
    mk.on("dragend", () => {
      const ll = mk.getLatLng();
      $(latId).value = ll.lat.toFixed(3); $(lonId).value = ll.lng.toFixed(3);
      drawSandboxPlot();
    });
    return mk;
  };
  endpoint([profile.a.lat, profile.a.lon], "A", "#profileALat", "#profileALon");
  endpoint([profile.b.lat, profile.b.lon], "B", "#profileBLat", "#profileBLon");

  // Index epicentre markers by event id so the section can highlight them (and
  // vice-versa) — bidirectional linked hover (coordinated-views brushing).
  state.profileMarkers = {};
  state._mapHi = null;   // previous markers were just cleared
  for (const ev of selected) {
    const color = sandboxColorOf(ev);                  // unified with the section encoding
    const radius = Math.max(3.5, Math.min(9, 3.5 + ((ev.mw || 3.5) - 3) * 1.7));
    const mk = L.circleMarker([ev.lat, ev.lon], {
      radius, color: "#071018", weight: 0.8, fillColor: color, fillOpacity: 0.86,
    }).bindTooltip(eventTooltip(ev, `${fmt(ev.along, 0)} km along, ${fmt(ev.across, 1)} km off`), {
      sticky: true, className: "profile-tooltip", direction: "top",
    }).addTo(layer);
    mk._baseRadius = radius;
    mk.on("mouseover", () => setLinkHover(ev.id, "map"));
    mk.on("mouseout", () => setLinkHover(null, "map"));
    state.profileMarkers[ev.id] = mk;
  }

  state.profileBounds = profileBounds(profile, selected);
  $("#profileMapSummary").textContent =
    `${selected.length.toLocaleString()} events inside the swath · ${fmt(profile.length, 0)} km A–B`;
  setTimeout(() => {
    state.profileMap.invalidateSize();
    if (state.profileBounds.isValid()) {
      state.profileMap.fitBounds(state.profileBounds.pad(0.08), { animate: false });
    }
  }, 30);
}

const sandboxColorMode = () => $("#sandboxColor").value;

function syncSandboxControls() {
  const type = $("#sandboxPlotType").value;
  const isXS = type === "cross-section";
  $("#crossSectionControls").style.display = isXS ? "" : "none";
  $("#profileMapCard").style.display = isXS ? "" : "none";
  // Colour-by lives in the toolbar next to the legend it drives; show it only on
  // the plots where colour actually encodes something.
  $("#colorGroup").style.display = (isXS || type === "mag-time" || type === "depth-mag") ? "" : "none";
  // focal-mechanism (beachball) density controls apply to every beachball plot
  $("#beachballControls").style.display = BEACHBALL_PLOTS.has(type) ? "" : "none";
  if (isXS) syncYAxisControls();
  // per-plot controls for the 6 secondary plots
  $("#statControls").style.display = isXS ? "none" : "";
  for (const g of $$("#statControls .stat-ctrl"))
    g.style.display = (!isXS && g.dataset.plots.split(/\s+/).includes(type)) ? "block" : "none";
  // Title is derived from the selected option (minus its parenthetical) so the
  // toolbar heading can never drift from the plot list — it is the single source
  // of truth now that the on-chart Highcharts titles are dropped.
  const opt = $("#sandboxPlotType").selectedOptions[0];
  $("#sandboxTitle").textContent = (opt ? opt.textContent : "Sandbox").replace(/\s*\(.*\)\s*$/, "");
}

async function renderSandbox() {
  showView("sandbox");
  $("#sandboxFilterCount").textContent = $("#activeFilterCount").textContent;
  syncSandboxControls();
  if ($("#sandboxPlotType").value === "cross-section") {
    initProfileMap();
    setTimeout(() => state.profileMap.invalidateSize(), 40);
  }
  await drawSandboxPlot();
}

// Fetch the filtered catalogue once, then dispatch to the selected plot.
function sandboxEmpty(msg, summary) {
  if (state.sandboxChart) { state.sandboxChart.destroy(); state.sandboxChart = null; }
  const plot = $("#crossSectionPlot");
  plot.classList.add("empty");
  plot.replaceChildren(el("div", { class: "empty" }, msg));
  if (summary != null) $("#crossSectionSummary").textContent = summary;
}

const STAT_PLOTS = {
  "depth-hist": (ev) => plotDepthHistogram(ev),
  "mag-freq": (ev) => plotMagFreq(ev),
  "mag-time": (ev) => plotMagTime(ev, sandboxColorMode()),
  "cumulative": (ev) => plotCumulative(ev),
  "depth-mag": (ev) => plotDepthMag(ev, sandboxColorMode()),
  "mech-breakdown": (ev) => plotMechBreakdown(ev),
};

async function drawSandboxPlot() {
  const type = $("#sandboxPlotType").value;
  sandboxEmpty("Loading data…", "Loading…");
  let data;
  try { data = await api("/api/events.geojson?" + filterParams().toString()); }
  catch (e) { sandboxEmpty("Error: " + e.message, "Load failed"); return; }
  state._statData = data;   // cache so per-plot controls re-render without refetching
  if (type === "cross-section") return renderCrossSection(data);

  const events = data.features.map(statEvent).filter(Boolean);
  if (!events.length) { sandboxEmpty("No events match the current filters", "0 events"); return; }
  const fn = STAT_PLOTS[type] || STAT_PLOTS["depth-hist"];
  $("#crossSectionSummary").textContent = fn(events);
}

// Re-render the current secondary plot from cached data (a control changed the
// binning/axis/type but not the filters) — no network refetch.
function replotStat() {
  const type = $("#sandboxPlotType").value;
  if (type === "cross-section" || !state._statData) return;
  const events = state._statData.features.map(statEvent).filter(Boolean);
  if (!events.length) return;
  const fn = STAT_PLOTS[type] || STAT_PLOTS["depth-hist"];
  $("#crossSectionSummary").textContent = fn(events);
}

function renderCrossSection(data) {
  let profile;
  try { profile = sandboxProfile(); }
  catch (e) { sandboxEmpty(e.message, "Profile error"); return; }
  const events = data.features.map((f) => profileEvent(f, profile)).filter(Boolean);
  const colour = sandboxColorMode();
  renderProfileMap(profile, events, data.features, colour);
  if (!events.length) {
    sandboxEmpty("No events inside the profile swath",
      `0 of ${data.features.length.toLocaleString()} events inside ±${profile.halfWidth} km`);
    return;
  }
  state._xs = { events, profile };   // cache for width-only re-plots (resize)
  plotCrossSectionHC(events, profile, colour);
  // swath + V.E. live in the on-chart subtitle; the toolbar carries the counts
  $("#crossSectionSummary").textContent =
    `${events.length.toLocaleString()} of ${data.features.length.toLocaleString()} events · ${fmt(profile.length, 0)} km A–B profile`;
}

// Re-plot the section only (recomputes width-dependent V.E.) without refetching
// the catalogue or refitting the Leaflet map — used on window resize.
function replotCrossSection() {
  const c = state._xs;
  if (c && c.events && c.events.length) plotCrossSectionHC(c.events, c.profile, sandboxColorMode());
}

function profileFromMap() {
  if (!state.map) return;
  const b = state.map.getBounds();
  $("#profileALat").value = b.getSouth().toFixed(3);
  $("#profileALon").value = b.getWest().toFixed(3);
  $("#profileBLat").value = b.getNorth().toFixed(3);
  $("#profileBLon").value = b.getEast().toFixed(3);
  drawSandboxPlot();
}

// Make each filter section collapsible (click the section label to fold it).
function makeFiltersCollapsible() {
  for (const g of $$("#filters .filt-group")) {
    if (g.classList.contains("qc-group")) continue;            // keep QC always visible
    const label = g.querySelector(":scope > .filt-label");
    if (!label) continue;
    g.classList.add("collapsible");
    label.addEventListener("click", (e) => {
      if (e.target.closest("input, select, a")) return;
      e.preventDefault();
      g.classList.toggle("collapsed");
    });
  }
}

function wireSandbox() {
  $("#profileWidth").addEventListener("input", (e) => { $("#profileWidthVal").textContent = e.target.value; });
  $("#profileWidth").addEventListener("change", drawSandboxPlot);
  $("#sandboxPlotType").addEventListener("change", renderSandbox);
  $("#drawProfile").addEventListener("click", startDrawProfile);
  $("#profileFromMap").addEventListener("click", profileFromMap);
  $("#swapProfile").addEventListener("click", () => {
    const aLat = $("#profileALat").value, aLon = $("#profileALon").value;
    $("#profileALat").value = $("#profileBLat").value; $("#profileALon").value = $("#profileBLon").value;
    $("#profileBLat").value = aLat; $("#profileBLon").value = aLon;
    drawSandboxPlot();
  });
  $("#resetProfile").addEventListener("click", () => {
    $("#profileALat").value = "-43.7"; $("#profileALon").value = "170.4";
    $("#profileBLat").value = "-36.2"; $("#profileBLon").value = "178.8";
    $("#profileWidth").value = "60"; $("#profileWidthVal").textContent = "60";
    drawSandboxPlot();
  });
  for (const id of ["#profileALat", "#profileALon", "#profileBLat", "#profileBLon"])
    $(id).addEventListener("change", drawSandboxPlot);
  $("#sandboxColor").addEventListener("change", drawSandboxPlot);
  // Density controls — beachball threshold + size just repaint the canvas (cheap).
  $("#bbThresh").addEventListener("input", (e) => { $("#bbThreshVal").textContent = (+e.target.value).toFixed(1); redrawBeachballs(); });
  $("#bbSize").addEventListener("input", (e) => {
    $("#bbSizeVal").textContent = (+e.target.value).toFixed(1);
    const ch = state.sandboxChart;
    if (ch && BEACHBALL_PLOTS.has($("#sandboxPlotType").value))
      ch.series[0].points.forEach((p) => { if (p.graphic) p.graphic.attr({ r: mwRadiusXS(p.mw) }); });   // keep hit-area in sync
    redrawBeachballs();
  });
  $("#xsVE").addEventListener("change", drawSandboxPlot);
  $("#xsYAxis").addEventListener("change", () => {
    syncYAxisControls();
    if (state._xs && state._xs.events) replotCrossSection();   // same data, new axis — no refetch
    else drawSandboxPlot();
  });
  // Per-plot secondary-plot controls (re-render from cached data, no refetch).
  for (const id of ["#histBin", "#histLog", "#mfBin", "#mfInc", "#cumMode", "#mechChart"])
    $(id).addEventListener("change", replotStat);
  $("#mfMc").addEventListener("input", (e) => { $("#mfMcVal").textContent = +e.target.value > 0 ? (+e.target.value).toFixed(1) : "auto"; });
  $("#mfMc").addEventListener("change", replotStat);
  $("#fitProfileMap").addEventListener("click", () => {
    if (state.profileMap && state.profileBounds && state.profileBounds.isValid()) {
      state.profileMap.fitBounds(state.profileBounds.pad(0.08), { animate: false });
    }
  });
  // Collapse / expand the profile map card.
  $("#toggleProfileMap").addEventListener("click", () => {
    const card = $("#profileMapCard");
    const collapsed = card.classList.toggle("collapsed");
    $("#toggleProfileMap").setAttribute("aria-expanded", String(!collapsed));
    // The hero plot card grows/shrinks when the inset collapses → reflow the chart
    // (and the Leaflet map when re-expanding).
    setTimeout(() => {
      if (!collapsed && state.profileMap) state.profileMap.invalidateSize();
      if (state.sandboxChart) state.sandboxChart.reflow();
    }, 90);
  });
  // Visible export bar.
  for (const b of $$("#sandboxExport .exp-btn"))
    b.addEventListener("click", () => sandboxExport(b.dataset.export));
}

function downloadBlob(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1500);
}

// The cross-section stashes the full scientific record on each point; Highcharts'
// getDataRows/downloadCSV only emit the x/y axes, so build the export ourselves.
function crossSectionRows(chart) {
  const r1 = (v) => (v == null ? "" : Math.round(v));
  return chart.series[0].points.map((p) => ({
    event_id: p.id, mw: p.mw, depth_km: r1(p.depth), along_km: r1(p.x), across_km: r1(p.across),
    strike: r1(p.np1s), dip: r1(p.np1d), rake: r1(p.np1r), mechanism: p.mech || "",
    variance_reduction: p.vr ?? "", az_gap: r1(p.az_gap), quality: p.quality || "", n_stations: p.n_stations ?? "",
  }));
}
function rowsToCSV(rows) {
  if (!rows.length) return "";
  const cols = Object.keys(rows[0]);
  const cell = (v) => (v == null ? "" : /[",\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v));
  return [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n");
}

// Beachballs live on a sibling <canvas>, which Highcharts' SVG export never sees.
// Composite the chart SVG and the beachball canvas into one faithful image.
function exportCrossSectionImage(chart, type, ext) {
  if (!chart.bbCanvas) { try { drawXSBeachballs(chart); } catch (e) { /* fall back to SVG only */ } }
  const w = chart.chartWidth, h = chart.chartHeight, bb = chart.bbCanvas;
  let svg = chart.getSVGForExport ? chart.getSVGForExport() : chart.getSVG();
  if (type === "image/svg+xml") {
    if (bb) {
      if (!/xmlns:xlink/.test(svg)) svg = svg.replace("<svg ", '<svg xmlns:xlink="http://www.w3.org/1999/xlink" ');
      const img = `<image x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" xlink:href="${bb.toDataURL("image/png")}"/>`;
      svg = svg.replace(/<\/svg>\s*$/, img + "</svg>");
    }
    downloadBlob(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }), "cross-section.svg");
    return;
  }
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml;charset=utf-8" }));
  const im = new Image();
  im.onload = () => {
    const scale = 2, c = document.createElement("canvas");
    c.width = w * scale; c.height = h * scale;
    const ctx = c.getContext("2d"); ctx.scale(scale, scale);
    if (type === "image/jpeg") { ctx.fillStyle = "#0e1116"; ctx.fillRect(0, 0, w, h); }
    ctx.drawImage(im, 0, 0, w, h);
    if (bb) ctx.drawImage(bb, 0, 0, w, h);
    c.toBlob((b) => { downloadBlob(b, "cross-section." + ext); URL.revokeObjectURL(url); }, type, 0.95);
  };
  im.onerror = () => { URL.revokeObjectURL(url); toast("Image export failed"); };
  im.src = url;
}

function sandboxExport(kind) {
  const c = state.sandboxChart;
  if (!c) { toast("No plot to export yet"); return; }
  // Cross-section always uses the canvas-compositing exporter so the beachballs
  // are included (Highcharts' own SVG export never sees the canvas overlay).
  const isXS = $("#sandboxPlotType").value === "cross-section";
  try {
    if (kind === "png") isXS ? exportCrossSectionImage(c, "image/png", "png") : c.exportChartLocal({ type: "image/png", scale: 2 });
    else if (kind === "jpeg") isXS ? exportCrossSectionImage(c, "image/jpeg", "jpg") : c.exportChartLocal({ type: "image/jpeg", scale: 2 });
    else if (kind === "svg") isXS ? exportCrossSectionImage(c, "image/svg+xml", "svg") : c.exportChartLocal({ type: "image/svg+xml" });
    else if (kind === "csv") isXS ? downloadBlob(new Blob([rowsToCSV(crossSectionRows(c))], { type: "text/csv;charset=utf-8" }), "cross-section.csv") : c.downloadCSV();
    else if (kind === "json") isXS ? downloadBlob(new Blob([JSON.stringify(crossSectionRows(c), null, 2)], { type: "application/json" }), "cross-section.json") : downloadSandboxJSON(c);
  } catch (e) { toast("Export failed: " + e.message); }
}

function downloadSandboxJSON(chart) {
  let json;
  if (chart.getDataRows) {
    const rows = chart.getDataRows();           // [header, ...rows] from export-data
    const header = rows[0].map((h) => String(h));
    json = rows.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i]])));
  } else {
    json = chart.series.map((s) => ({ name: s.name, data: s.options.data }));
  }
  const blob = new Blob([JSON.stringify(json, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = (chart.options.title && chart.options.title.text ? chart.options.title.text.replace(/\W+/g, "-").toLowerCase() : "mts-sandbox") + ".json";
  a.click();
  URL.revokeObjectURL(a.href);
  toast("Data downloaded as JSON");
}

// ----------------------------------------------------------------------------
// Router
// ----------------------------------------------------------------------------
function navigate(hash) { if (location.hash === hash) route(); else location.hash = hash; }

function showView(name) {
  for (const v of ["browse", "detail", "compare", "sandbox"]) $(`#view-${v}`).hidden = (v !== name);
  for (const a of $$(".tabs a")) a.classList.toggle("active",
    (name === a.dataset.tab) ||
    ((name === "detail") && a.dataset.tab === "browse"));
}

function route() {
  const h = location.hash || "#/";
  const mEvent = h.match(/^#\/event\/(.+)$/);
  if (mEvent) { showView("detail"); renderDetail(decodeURIComponent(mEvent[1])); return; }
  if (h.startsWith("#/compare")) { showView("compare"); renderCompare(); return; }
  if (h.startsWith("#/sandbox")) { renderSandbox(); return; }
  showView("browse");
  // The hash is the source of truth for browse state. Apply it only when it
  // carries a (different) query — a bare "#/" keeps the in-memory filters, so
  // the logo / back links never silently wipe an active search.
  const qs = browseQuery(h);
  if (qs && qs !== serializeBrowse()) { applyBrowse(qs); refresh(); }
  updateHash();
  if (state.map) setTimeout(() => {
    state.map.invalidateSize();
    if (!restoreBboxView()) recenterSelected();
  }, 60);
}

// ----------------------------------------------------------------------------
// Init
// ----------------------------------------------------------------------------
document.addEventListener("click", (e) => {
  const nav = e.target.closest("[data-nav]");
  if (nav) { e.preventDefault(); navigate(nav.dataset.nav); }
});

async function init() {
  try { state.meta = await api("/api/meta"); }
  catch (e) {
    document.body.replaceChildren(el("div", { style: "padding:40px" },
      `Backend not ready: ${e.message}. Build the index with: python -m mtsweb.ingest`));
    return;
  }
  const m = state.meta;
  $("#catstat").textContent =
    (m.qc ? `${m.qc.pass_count.toLocaleString()} of ${m.event_count.toLocaleString()} pass QC`
          : `${m.event_count.toLocaleString()} solutions`) +
    (m.external_event_count ? `, ${m.external_event_count.toLocaleString()} referenced` : "");
  if (m.qc) {
    const t = m.qc.thresholds;
    $("#qcNote").textContent =
      `Mw≤${t.max_mw} · ≥${t.min_stations} stations · VR≥${t.min_vr}% · gap≤${t.max_azgap}° — ` +
      `${m.qc.pass_count.toLocaleString()} of ${m.event_count.toLocaleString()} pass`;
  }
  $("#compareCount").textContent = state.compare.size;
  // Run each wiring step in isolation so one failure (e.g. a stale cached
  // app.js vs newer HTML) can't abort init and leave the tabs/navigation dead.
  const safe = (fn) => { try { fn(); } catch (e) { console.error("init step failed:", fn && fn.name, e); } };
  safe(initMap);
  safe(buildFacets);
  safe(wireFilters);
  safe(makeFiltersCollapsible);
  safe(wireSandbox);
  safe(wireResizers);
  window.addEventListener("hashchange", route);   // navigation must work regardless
  safe(route);                                     // applies shared filter state from the URL
  // Browse data backs the map under every view; on a deep link to a non-browse
  // view, defer it so the routed view (detail/sandbox/compare) gets the server first.
  if (isBrowseHash(location.hash)) safe(refresh);
  else setTimeout(() => safe(refresh), 350);
}
init();
