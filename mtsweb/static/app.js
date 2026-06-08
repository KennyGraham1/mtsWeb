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
    exclude_suspect: false,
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
function isSuspect(ev) {
  return ev.mw == null || ev.mw > 8 || ev.n_stations === 0;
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
  if (f.exclude_suspect) p.set("exclude_suspect", "1");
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
  f.exclude_suspect = p.get("exclude_suspect") === "1";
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
  $("#excludeSuspect").checked = f.exclude_suspect;
  $("#bboxFilter").checked = !!f.bbox;
  $("#sortSel").value = `${state.sort}:${state.order}`;
  $("#colorMode").value = state.colorMode;
  buildFacets();
  if (state.bbLayer) state.bbLayer.setColorMode(state.colorMode);
  renderLegend();
}

// ----------------------------------------------------------------------------
// Resizable browse panels (filters | map | results)
// ----------------------------------------------------------------------------
function wireResizers() {
  const vb = $("#view-browse");
  const saved = JSON.parse(localStorage.getItem("mts_cols") || "{}");
  if (saved.filters) vb.style.setProperty("--col-filters", saved.filters + "px");
  if (saved.results) vb.style.setProperty("--col-results", saved.results + "px");
  setupResizer($("#resizeL"), "filters", "--col-filters", 1, [200, 560]);
  setupResizer($("#resizeR"), "results", "--col-results", -1, [260, 620]);
}

function setupResizer(handle, key, cssVar, sign, [lo, hi]) {
  if (!handle) return;
  handle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const vb = $("#view-browse");
    const startX = e.clientX;
    const startW = parseFloat(getComputedStyle(vb).getPropertyValue(cssVar)) ||
      (key === "filters" ? 288 : 376);
    handle.classList.add("dragging");
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    const onMove = (ev) => {
      const w = Math.max(lo, Math.min(hi, startW + sign * (ev.clientX - startX)));
      vb.style.setProperty(cssVar, w + "px");
    };
    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      handle.classList.remove("dragging");
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      if (state.map) state.map.invalidateSize();   // re-fit Leaflet after resize
      const cur = JSON.parse(localStorage.getItem("mts_cols") || "{}");
      cur[key] = parseFloat(getComputedStyle(vb).getPropertyValue(cssVar));
      localStorage.setItem("mts_cols", JSON.stringify(cur));
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
  // Double-click a divider to reset that panel to its default width.
  handle.addEventListener("dblclick", () => {
    $("#view-browse").style.removeProperty(cssVar);
    const cur = JSON.parse(localStorage.getItem("mts_cols") || "{}");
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
          el("strong", {}, f.event_id), ` · Mw ${fmt(f.mw, 1)}`, el("br"),
          f.mechanism_type || "", el("br"),
          `${isoShort(f.origin_time)} · ${fmtInt(f.depth_km)} km`);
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
  state.map.on("mouseout", () => { tip.hidden = true; });

  state.map.on("moveend", () => {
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
  for (const f of data.features) {
    const [lon, lat] = f.geometry.coordinates;
    const p = f.properties;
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
      origin_time: p.origin_time, paths,
      colorMech: mechColor(p.mechanism_type), colorDepth: depthColor(p.depth_km),
    });
  }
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
          isSuspect(ev) ? el("span", { class: "suspect", title: "Implausible solution (Mw>8 or no stations)" }, "⚠ ") : "",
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
  $("#excludeSuspect").addEventListener("change", (e) => { state.filters.exclude_suspect = e.target.checked;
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
    bbox: null, has_external: false, exclude_suspect: false };
  $("#q").value = ""; $("#vrMin").value = 0; $("#vrVal").textContent = "0";
  $("#azMax").value = 360; $("#azVal").textContent = "360";
  $("#hasExternal").checked = false; $("#bboxFilter").checked = false;
  $("#excludeSuspect").checked = false;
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

  if (isSuspect(e)) view.append(el("div", { class: "suspect-banner" },
    "⚠ This solution looks implausible — " +
    (e.mw > 8 ? `Mw ${fmt(e.mw, 1)} is physically unrealistic for this catalogue. ` : "") +
    (e.n_stations === 0 ? "No stations were recorded for the inversion. " : "") +
    "Treat it as a poorly-constrained / artefact result."));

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
      "Run `python -m mtsweb.external geonet` or `… gcmt <file.ndk>` to populate."));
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
  links.append(el("a", { onclick: () => copyText(location.origin + `/#/event/${id}`, "Permalink copied") }, "🔗 Permalink"));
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
// Router
// ----------------------------------------------------------------------------
function navigate(hash) { if (location.hash === hash) route(); else location.hash = hash; }

function showView(name) {
  for (const v of ["browse", "detail", "compare"]) $(`#view-${v}`).hidden = (v !== name);
  for (const a of $$(".tabs a")) a.classList.toggle("active",
    (name === "compare" && a.dataset.tab === "compare") ||
    (name !== "compare" && a.dataset.tab === "browse"));
}

function route() {
  const h = location.hash || "#/";
  const mEvent = h.match(/^#\/event\/(.+)$/);
  if (mEvent) { showView("detail"); renderDetail(decodeURIComponent(mEvent[1])); return; }
  if (h.startsWith("#/compare")) { showView("compare"); renderCompare(); return; }
  showView("browse");
  // The hash is the source of truth for browse state. Apply it only when it
  // carries a (different) query — a bare "#/" keeps the in-memory filters, so
  // the logo / back links never silently wipe an active search.
  const qs = browseQuery(h);
  if (qs && qs !== serializeBrowse()) { applyBrowse(qs); refresh(); }
  updateHash();
  if (state.map) setTimeout(() => { state.map.invalidateSize(); recenterSelected(); }, 60);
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
    `${m.event_count.toLocaleString()} solutions` +
    (m.external_event_count ? ` · ${m.external_event_count} with external` : "");
  $("#compareCount").textContent = state.compare.size;
  initMap();
  buildFacets();
  wireFilters();
  wireResizers();
  window.addEventListener("hashchange", route);
  route();          // applies any shared filter state carried in the URL
  refresh();
}
init();
