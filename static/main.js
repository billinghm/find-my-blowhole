/* =========================================================
   Find My Blowhole — Base Station UI  |  main.js
   Handles: Leaflet map, SSE stream, detection log,
            filter-on-read (table + map), CSV export,
            WAV playback, node status, historical replay
   ========================================================= */

"use strict";

// ─── State ────────────────────────────────────────────────
let allEvents   = [];
let nodeStatus  = {};
let map, nodeMarkers = {};

// Per-species track layers: polyline + marker array
const speciesLayers = {};
const SPECIES_COLOURS = {
  "Humpback": "#00c9a7",
  "Minke":    "#5599ff",
  "Bryde's":  "#c084fc",
  "Unknown":  "#94a3b8",
};

let sessionStart = Date.now();
let filterSpecies = "All";
let filterMinSNR  = 0;

// ─── Session timer ────────────────────────────────────────
setInterval(() => {
  const secs = Math.floor((Date.now() - sessionStart) / 1000);
  const h = String(Math.floor(secs / 3600)).padStart(2, "0");
  const m = String(Math.floor((secs % 3600) / 60)).padStart(2, "0");
  const s = String(secs % 60).padStart(2, "0");
  document.getElementById("session-timer").textContent = `${h}:${m}:${s}`;
}, 1000);

// ─── Leaflet map init ─────────────────────────────────────
function initMap() {
  map = L.map("map", {
    center: [DEPLOY_LAT, DEPLOY_LON],
    zoom: 13,
    zoomControl: true,
    attributionControl: false,
  });

  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 18,
  }).addTo(map);

  // Array centre
  L.circleMarker([DEPLOY_LAT, DEPLOY_LON], {
    radius: 6, color: "#0f3fa0", fillColor: "#1a6fff",
    fillOpacity: 1, weight: 2,
  }).addTo(map).bindPopup("<b>Array Centre</b><br>Moreton Island");

  // Node markers
  for (const [nid, pos] of Object.entries(NODE_POSITIONS)) {
    const m = L.circleMarker([pos.lat, pos.lon], nodeMarkerStyle("online"))
      .addTo(map)
      .bindPopup(`<b>${pos.label}</b><br>Status: online`);
    nodeMarkers[nid] = m;
  }

  map.on("mousemove", (e) => {
    document.getElementById("map-coords").textContent =
      `${Math.abs(e.latlng.lat).toFixed(4)}°S, ${e.latlng.lng.toFixed(4)}°E`;
  });
}

function nodeMarkerStyle(status) {
  const c = { online: "#00c9a7", offline: "#ef4444" }[status] || "#94a3b8";
  return { radius: 8, color: c, fillColor: c, fillOpacity: 0.25, weight: 2.5 };
}

// ─── Species track layers ─────────────────────────────────
function getOrCreateLayer(species) {
  if (!speciesLayers[species]) {
    const colour = SPECIES_COLOURS[species] || "#6a8090";
    speciesLayers[species] = {
      colour,
      points: [],       // array of [lat, lon]
      polyline: null,
      markers: [],
    };
  }
  return speciesLayers[species];
}

// ─── Add detection to map (respects current filters) ──────
function addDetectionToMap(evt, skipFilterCheck = false) {
  // Apply filters to map — only plot if event passes current filter state
  if (!skipFilterCheck) {
    if (filterSpecies !== "All" && evt.species_label !== filterSpecies) return;
    if (evt.snr_db < filterMinSNR) return;
  }

  const wlat = evt.whale_lat;
  const wlon = evt.whale_lon;
  if (wlat == null || wlon == null) return;

  const layer  = getOrCreateLayer(evt.species_label);
  const colour = layer.colour;

  // Add point to track
  layer.points.push([wlat, wlon]);

  // Update or create polyline trail
  if (layer.polyline) {
    layer.polyline.setLatLngs(layer.points);
  } else {
    layer.polyline = L.polyline(layer.points, {
      color: colour, weight: 2, opacity: 0.5, dashArray: "5 4",
    }).addTo(map);
  }

  // Detection dot — bearing/range are from array centre (TDOA output)
  const nodeShort = (evt.node_ids || []).map(n => n.replace("node-", "N")).join(", ");
  const dot = L.circleMarker([wlat, wlon], {
    radius: 5, color: colour, fillColor: colour,
    fillOpacity: 0.7, weight: 1.5,
  }).addTo(map).bindPopup(
    `<b>${evt.species_label}</b><br>` +
    `Bearing: ${evt.bearing_deg}° from array centre<br>` +
    `Range: ${evt.range_m} m from array centre<br>` +
    `SNR: ${evt.snr_db} dB &nbsp;&nbsp; Conf: ${(evt.confidence * 100).toFixed(0)}%<br>` +
    `Detected by: ${nodeShort}<br>` +
    `<span style="color:#6a8090;font-size:11px">${fmtTime(evt.timestamp_utc)}</span>`
  );
  layer.markers.push(dot);
}

// ─── Rebuild map from scratch using current filters ───────
function rebuildMap() {
  // Clear all track layers
  for (const sp of Object.keys(speciesLayers)) {
    const layer = speciesLayers[sp];
    if (layer.polyline) { map.removeLayer(layer.polyline); layer.polyline = null; }
    layer.markers.forEach(m => map.removeLayer(m));
    layer.markers = [];
    layer.points  = [];
  }
  // Re-plot all events that pass filters
  // allEvents is newest-first; reverse to plot in chronological order so trails are correct
  [...allEvents].reverse().forEach(e => addDetectionToMap(e, false));
}

// ─── Node status panel ────────────────────────────────────
function renderNodeGrid(statusMap) {
  const grid = document.getElementById("node-grid");
  grid.innerHTML = "";

  for (const [nid, pos] of Object.entries(NODE_POSITIONS)) {
    const hb  = statusMap[nid] || {};
    const st  = hb.status || "unknown";
    const bat = hb.battery_pct != null ? `${hb.battery_pct}%` : "—";

    const card = document.createElement("div");
    card.className = `node-card status-${st}`;
    card.innerHTML = `
      <div class="node-indicator"></div>
      <div class="node-info">
        <div class="node-name">${pos.label}</div>
        <div class="node-status-text">${st.toUpperCase()}</div>
      </div>
      <div class="node-battery">
        <span class="bat-label">BAT</span>
        ${st === "offline" ? "—" : bat}
      </div>`;
    grid.appendChild(card);

    if (nodeMarkers[nid]) {
      nodeMarkers[nid].setStyle(nodeMarkerStyle(st));
      nodeMarkers[nid].setPopupContent(
        `<b>${pos.label}</b><br>Status: ${st}<br>Battery: ${st === "offline" ? "—" : bat}`
      );
    }
  }
}

// ─── Detection table ──────────────────────────────────────
function spClass(species) {
  return { Humpback: "sp-Humpback", Minke: "sp-Minke", "Bryde's": "sp-Brydes" }[species] || "sp-Unknown";
}

function fmtTime(iso) {
  return new Date(iso).toISOString().slice(11, 19);
}

function buildRow(evt, flash = false) {
  const tr = document.createElement("tr");
  if (flash) tr.classList.add("new-flash");

  const confClass = evt.confidence >= 0.75 ? "conf-value" : "conf-low";
  const nodes = (evt.node_ids || []).join(", ");

  tr.innerHTML = `
    <td>${fmtTime(evt.timestamp_utc)}</td>
    <td><span class="species-tag ${spClass(evt.species_label)}">${evt.species_label}</span></td>
    <td title="From array centre">${evt.bearing_deg}°</td>
    <td title="From array centre">${evt.range_m} m</td>
    <td>${evt.snr_db} dB</td>
    <td class="${confClass}">${(evt.confidence * 100).toFixed(0)}%</td>
    <td>${nodes}</td>
    <td><button class="btn-wav" onclick="playAudio('${evt.event_id}','${evt.audio_ref}')">▶ WAV</button></td>`;
  return tr;
}

function renderTable(events) {
  const tbody = document.getElementById("detection-tbody");
  tbody.innerHTML = "";
  const filtered = applyLocalFilters(events);
  filtered.forEach(e => tbody.appendChild(buildRow(e)));
  document.getElementById("log-count").textContent = `${filtered.length} events`;
  document.getElementById("detection-count").textContent = allEvents.length;
}

function applyLocalFilters(events) {
  return events.filter(e => {
    if (filterSpecies !== "All" && e.species_label !== filterSpecies) return false;
    if (e.snr_db < filterMinSNR) return false;
    return true;
  });
}

// ─── Filter controls — update table AND map ───────────────
function applyFilters() {
  filterSpecies = document.getElementById("filter-species").value;
  filterMinSNR  = parseFloat(document.getElementById("filter-snr").value) || 0;
  renderTable(allEvents);
  rebuildMap();
}

// ─── Initial data load ────────────────────────────────────
async function loadEvents() {
  try {
    const res  = await fetch("/api/events?limit=200");
    allEvents  = await res.json();
    // Plot in chronological order for correct trails
    [...allEvents].reverse().forEach(e => addDetectionToMap(e, false));
    renderTable(allEvents);
  } catch (e) { console.error("Event load failed", e); }
}

async function loadNodes() {
  try {
    const res  = await fetch("/api/nodes");
    nodeStatus = await res.json();
    renderNodeGrid(nodeStatus);
  } catch (e) { console.error("Node load failed", e); }
}

// ─── SSE stream ───────────────────────────────────────────
function connectStream() {
  const es = new EventSource("/api/events/stream");

  es.onopen = () => {
    document.getElementById("stream-status").innerHTML =
      `<span class="status-dot dot-ok"></span> LIVE`;
  };

  es.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }

    if (msg.type === "detection") {
      const evt = msg.data;
      allEvents.unshift(evt);
      addDetectionToMap(evt, false);   // respects current filters

      if (filterSpecies === "All" || evt.species_label === filterSpecies) {
        if (evt.snr_db >= filterMinSNR) {
          const tbody = document.getElementById("detection-tbody");
          tbody.insertBefore(buildRow(evt, true), tbody.firstChild);
          document.getElementById("log-count").textContent =
            `${applyLocalFilters(allEvents).length} events`;
          document.getElementById("detection-count").textContent = allEvents.length;
        }
      }

      if (evt.species_label === "Humpback" && evt.confidence >= 0.90) {
        showAlert(`HIGH-CONFIDENCE HUMPBACK — Bearing ${evt.bearing_deg}° Range ${evt.range_m} m`);
      }
    }

    if (msg.type === "heartbeat") {
      const hb = msg.data;
      nodeStatus[hb.node_id] = hb;
      renderNodeGrid(nodeStatus);
      if (hb.node_id === "node-4" && hb.status === "offline") {
        showAlert("NODE-4 OFFLINE — check deployment", "danger");
      }
    }
  };

  es.onerror = () => {
    document.getElementById("stream-status").innerHTML =
      `<span class="status-dot dot-danger"></span> DISCONNECTED`;
    setTimeout(connectStream, 5000);
    es.close();
  };
}

// ─── Toast notifications ──────────────────────────────────
const _shownToasts = new Set();
function showAlert(msg, type = "warn") {
  // Debounce repeated identical messages within 30 s
  if (_shownToasts.has(msg)) return;
  _shownToasts.add(msg);
  setTimeout(() => _shownToasts.delete(msg), 30000);

  const container = document.getElementById("toast-container");
  const toast = document.createElement("div");
  toast.className = `toast${type === "danger" ? " toast-danger" : ""}`;
  toast.innerHTML = `${msg}<button class="toast-dismiss" onclick="this.parentElement.remove()">✕</button>`;
  container.appendChild(toast);
  setTimeout(() => { if (toast.parentElement) toast.remove(); }, 8000);
}
function dismissAlert() {}

// ─── Audio playback ───────────────────────────────────────
function playAudio(eventId, filename) {
  const bar    = document.getElementById("audio-bar");
  const player = document.getElementById("audio-player");
  document.getElementById("audio-filename").textContent = filename;
  player.src = `/api/audio/${eventId}`;
  bar.hidden = false;
  player.play();
}
function closeAudio() {
  document.getElementById("audio-player").pause();
  document.getElementById("audio-bar").hidden = true;
}

// ─── Historical Replay overlay ────────────────────────────
function toggleReplay() {
  const overlay = document.getElementById("replay-overlay");
  overlay.hidden = !overlay.hidden;
  if (!overlay.hidden) loadReplay();
}

async function loadReplay() {
  const species = document.getElementById("replay-species").value;
  const minSnr  = document.getElementById("replay-snr").value || 0;
  let url = `/api/events?limit=500`;
  if (species !== "All") url += `&species=${encodeURIComponent(species)}`;
  if (minSnr > 0)        url += `&min_snr=${minSnr}`;
  try {
    const res  = await fetch(url);
    const evts = await res.json();
    const tbody = document.getElementById("replay-tbody");
    tbody.innerHTML = "";
    evts.forEach(e => tbody.appendChild(buildRow(e)));
    document.getElementById("replay-count").textContent = `${evts.length} events`;
  } catch (e) { console.error("Replay load failed", e); }
}

// ─── Boot ─────────────────────────────────────────────────
document.addEventListener("DOMContentLoaded", () => {
  initMap();
  loadNodes();
  loadEvents();
  connectStream();
});