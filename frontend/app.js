// ================= MBANI WebGIS - app.js =================
//  1. Helpers            2. Projections          3. Zoning rules
//  4. Geometry           5. Map, basemaps & overlays
//  6. Permit layers      7. Data loading         8. Table & map rendering
//  9. Details modal     10. Search & tabs       11. Live GPS navigation
// 12. Drawer (register panel) & UI   13. Analysis (permits by district & year)   14. Start

// ---------- 1. Helpers ----------
const $ = (id) => document.getElementById(id);
const on = (id, ev, fn) => { const el = $(id); if (el) el.addEventListener(ev, fn); };
const setHTML = (id, html) => { const el = $(id); if (el) el.innerHTML = html; };
const na = (x) => (x === undefined || x === null || x === '' ? 'N/A' : x);

// Local / LAN / production backend, decided once from the page address
const API_BASE = (() => {
  const h = location.hostname;
  if (h === 'localhost' || h === '127.0.0.1' || location.protocol === 'file:') return 'http://localhost:5000';
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return `http://${h}:5000`;
  return 'https://mbani.onrender.com';
})();

// Status banner (also used to show any script error on screen)
function setDataStatus(msg, type = '') {
  const el = $('data-status');
  if (el) { el.className = msg ? 'data-status show ' + type : 'data-status'; el.textContent = msg || ''; }
}
window.addEventListener('error', (e) => setDataStatus('⚠️ ' + e.message, 'error'));

// ---------- 2. Projections (WGS84 <-> UTM 32N) ----------
proj4.defs('EPSG:32632', '+proj=utm +zone=32 +datum=WGS84 +units=m +no_defs');
const toUTM = (lng, lat) => proj4('EPSG:4326', 'EPSG:32632', [lng, lat]);
const toWGS = (x, y) => proj4('EPSG:32632', 'EPSG:4326', [x, y]);
const isUTM = (x, y) => Math.abs(x) > 180 || Math.abs(y) > 90;
const fmtUTM = (lng, lat) => { const [x, y] = toUTM(lng, lat); return `${x.toFixed(1)} E, ${y.toFixed(1)} N`; };

// ---------- 3. Zoning rules & compliance ----------
// Per arrondissement: [max CES, max COS, max floors, max height m]
const ZONING = {
  1: [.6, 2, 4, 12], 2: [.7, 2.5, 5, 15], 3: [.5, 1.5, 3, 9], 4: [.6, 2, 4, 12],
  5: [.55, 1.8, 3, 10], 6: [.5, 1.5, 3, 9], 7: [.45, 1.2, 2, 7.5], D: [.6, 2, 4, 12]
};
const zoneRules = (k) => {
  const [maxCES, maxCOS, maxFloors, maxHeightM] = ZONING[k] || ZONING.D;
  return { maxCES, maxCOS, maxFloors, maxHeightM };
};

// Spatial arrondissement from the map (one request per parcel, cached and shared with the parcel popup)
const spatialCache = {};
function getSpatialInfo(parcelId) {
  if (!parcelId) return Promise.resolve(null);
  if (!(parcelId in spatialCache)) {
    spatialCache[parcelId] = fetch(`${API_BASE}/api/parcelle/spatial-info/${parcelId}`)
      .then(res => (res.ok ? res.json() : null))
      .catch(() => null);
  }
  return spatialCache[parcelId];
}

// Reads a POS limit such as "20%", "0,1", "3 à 3,6", "20 à 28", "Non constructible", 0.
// A range gives its upper bound. Returns null when the POS gives no usable number.
function parsePOSLimit(v, isRatio) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v);
  if (/non\s*-?\s*constructible/i.test(s)) return 0;
  const nums = (s.replace(/,/g, '.').match(/\d+(\.\d+)?/g) || []).map(Number);
  if (!nums.length) return null;
  let n = Math.max(...nums);
  if (isRatio && (s.includes('%') || n > 1)) n = n / 100;   // CES 20% -> 0.20
  return n;
}

// Adds the map arrondissement and the official POS rules of the parcel's zone to every record
async function enrichWithSpatialArrondissement(data) {
  await Promise.all(data.map(async (r) => {
    const d = await getSpatialInfo(r.parcelle_id);
    if (!d) return;
    if (d.commune) {
      r.map_commune = d.commune;     // e.g. "Yaounde 2"
      r.map_quartier = d.quartier;   // e.g. "Ntoungou"
    }
    if (d.zone_code) {
      const status = String(d.constructibility_status || '');
      r.pos = {
        code: d.zone_code,
        vocation: d.zone_vocation,
        status,
        constructible: !/non/i.test(status),
        maxCES: parsePOSLimit(d.ces_max, true),
        maxCOS: parsePOSLimit(d.cos_max, false),
        maxHeightM: parsePOSLimit(d.hauteur_max, false),
        raw: { ces: d.ces_max, cos: d.cos_max, h: d.hauteur_max }
      };
      r.pos_zone = `${d.zone_code} - ${d.zone_vocation || ''}`;
      r.pos_limits = `CES: ${na(d.ces_max)} | COS: ${na(d.cos_max)} | H: ${na(d.hauteur_max)}m`;
    }
  }));
}

const ROMAN = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7 };

// Arrondissement number: the map (spatial) result first, typed fields only as fallback
function detectArrondissement(r) {
  for (const f of [r.map_commune, r.permit_arrondissement, r.parcel_arrondissement, r.arrondissement]) {
    if (f === undefined || f === null || f === '') continue;
    const s = String(f);

    // 1. Matches "YDE 1", "YDE1", "YDE-1", "Yaoundé 1", or "Yaounde-1"
    const prefixMatch = s.match(/(?:yaound[eé]|yde)[\s-]*([1-7])/i);
    if (prefixMatch) return prefixMatch[1];

    // 2. Matches standalone digits 1 to 7
    const digitMatch = s.match(/\b[1-7]\b/);
    if (digitMatch) return digitMatch[0];

    // 3. Matches Roman Numerals (e.g., III, II, I)
    const romanMatch = s.match(/\b(vii|vi|iv|v|iii|ii|i)\b/i);
    if (romanMatch) return String(ROMAN[romanMatch[1].toLowerCase()]);
  }
  return null; // Clean fallback to "Default" if no valid district text is present
}

function checkZoningCompliance(r) {
  const n = detectArrondissement(r);
  const arrLabel = n ? `Yaoundé ${n}` : 'Default';
  const fallback = zoneRules(n), pos = r.pos;

  // Official POS limits of the parcel's zone first; arrondissement table only where the POS gives no number.
  // The POS sets no floor count, so floors are only checked with the fallback table.
  const rules = pos ? {
    maxCES: pos.maxCES ?? fallback.maxCES,
    maxCOS: pos.maxCOS ?? fallback.maxCOS,
    maxHeightM: pos.maxHeightM ?? fallback.maxHeightM,
    maxFloors: Infinity
  } : fallback;
  const zone = pos ? `POS ${pos.code} · ${arrLabel}` : arrLabel;
  const area = parseFloat(r.cadastral_area || r.parcel_calculated_area || 0);
  const built = parseFloat(r.building_calculated_area || 0);

  const flRaw = String(r.etages_hors_sol || r.nombre_planchers || '1');
  const floors = parseInt((flRaw.match(/\d+/) || ['1'])[0], 10) + (/^\s*(g|r|rdc)\s*\+/i.test(flRaw) ? 1 : 0);
  const height = parseFloat(r.hauteur_construction || 0);

  // Use database CES if explicitly provided, otherwise compute from geometry
  const dbCES = parseFloat(r.ces || 0);
  const computedCES = area > 0 && built > 0 ? built / area : 0;
  const ces = dbCES > 0 ? dbCES : computedCES;

  const cos = area > 0 && built > 0 ? (built * floors) / area : parseFloat(r.cos || 0);

  const issues = [], src = pos ? 'POS' : 'zone';
  if (pos && !pos.constructible) {
    // Any building on a non-constructible POS zone is non-compliant, whatever its size
    issues.push(`Parcel lies in a non-constructible POS zone: ${pos.code} - ${pos.vocation || ''} (${pos.status})`);
  } else {
    if (height > rules.maxHeightM) issues.push(`Height ${height}m exceeds ${src} max ${rules.maxHeightM}m`);
    if (floors > rules.maxFloors) issues.push(`${floors} floors exceed max ${rules.maxFloors}`);
    // Small tolerance (0.001) to avoid floating-point false alarms (e.g. 0.7000000000000001 > 0.70)
    if (ces - rules.maxCES > 0.001) issues.push(`CES ${(ces * 100).toFixed(1)}% exceeds ${src} max ${+(rules.maxCES * 100).toFixed(1)}%`);
    if (cos - rules.maxCOS > 0.001) issues.push(`COS ${cos.toFixed(2)} exceeds ${src} max ${rules.maxCOS}`);
  }
  if (r.setback_ok === false) issues.push(`Front setback (${r.recul_voies_publiques || 0}m) violates urban certificate minimum (${r.retrait_minimal_m}m)`);
  const ok = !issues.length;
  return {
    isCompliant: ok, zoneUsed: zone, issuesList: issues,
    badgeHTML: `<span style="background:${ok ? '#2ecc71' : '#e74c3c'};color:#fff;padding:3px 8px;border-radius:4px;font-weight:bold;font-size:11px;white-space:nowrap;">${ok ? 'Compliant' : 'Non-Compliant'} (${zone})</span>`
  };
}
function displayZoneInfo(zone) {
  const r = zoneRules(String(zone).replace(/\D/g, ''));
  setHTML('zone-info-display', `Max Height: <strong>${r.maxHeightM}m</strong> | Max Floors: <strong>${r.maxFloors}</strong> | Max CES: <strong>${r.maxCES * 100}%</strong> | Max COS: <strong>${r.maxCOS}</strong>`);
}

// Table cell: arrondissement from the map, with a warning if the typed value disagrees
function arrCell(r) {
  const declared = r.permit_arrondissement || r.parcel_arrondissement;
  if (!r.map_commune) return na(declared);
  const mapN = detectArrondissement({ map_commune: r.map_commune });
  const declN = declared ? detectArrondissement({ arrondissement: declared }) : null;
  const warn = declN && declN !== mapN
    ? `<br><span title="Value typed in the database" style="color:#e67e22;font-size:11px;">⚠️ declared ${declared}</span>` : '';
  return `${r.map_commune}${warn}`;
}

// ---------- 4. Geometry helpers ----------
function parseGeom(g) {
  if (typeof g !== 'string') return g || null;
  try { return JSON.parse(g); } catch (e) { return null; }
}
// Recursively converts any UTM coordinates to WGS84
const reproj = (c) => typeof c[0] === 'number' ? (isUTM(c[0], c[1]) ? toWGS(c[0], c[1]) : c) : c.map(reproj);

// Full geometry (Geometry, Feature or GeometryCollection) in WGS84 for Leaflet
function toWGS84Geom(raw) {
  const g = parseGeom(raw);
  if (!g) return null;
  try {
    const c = JSON.parse(JSON.stringify(g));
    (c.geometries || [c.geometry || c]).forEach(x => { if (x && x.coordinates) x.coordinates = reproj(x.coordinates); });
    return c;
  } catch (e) { return g; }
}

// First ring of the first polygon, as [lng, lat] points
function ringWGS(raw) {
  const g = parseGeom(raw);
  if (!g) return [];
  const gg = g.geometries ? g.geometries[0] : g.geometry || g;
  let c = gg && gg.coordinates;
  if (!c) return [];
  while (Array.isArray(c[0]) && Array.isArray(c[0][0])) c = c[0];
  return c.filter(p => typeof p[0] === 'number' && typeof p[1] === 'number').map(p => isUTM(p[0], p[1]) ? toWGS(p[0], p[1]) : p);
}

function centroidUTM(raw) {
  const pts = ringWGS(raw);
  if (!pts.length) return { x: 'N/A', y: 'N/A' };
  const avg = (i) => pts.reduce((s, p) => s + p[i], 0) / pts.length;
  const [x, y] = toUTM(avg(0), avg(1));
  return { x: x.toFixed(4), y: y.toFixed(4) };
}

const combinedGeom = (r) => r.parcel_and_building_geom || r.view_combined_geom;

// Vertex lists in UTM for the details modal
function vertices(r) {
  const pts = (raw) => raw ? ringWGS(raw).map((p, i) => { const [x, y] = toUTM(p[0], p[1]); return { index: i + 1, x: x.toFixed(4), y: y.toFixed(4) }; }) : [];
  const out = { parcel: pts(r.parcel_geom), building: pts(r.building_geom) };
  if (!out.parcel.length && !out.building.length) out.parcel = pts(combinedGeom(r));
  return out;
}

// ---------- 5. Map, basemaps & overlays ----------
const map = L.map('map', { zoomControl: false }).setView([3.848, 11.502], 12);
L.control.zoom({ position: 'bottomright' }).addTo(map);

const tiles = (url, attribution, opts = {}) => L.tileLayer(url, { maxZoom: 19, attribution, ...opts });
const google = (lyr) => tiles(`https://mt1.google.com/vt/lyrs=${lyr}&x={x}&y={y}&z={z}`, 'Map data © Google', { maxZoom: 20 });
const baseLayers = {
  'Google Satellite': google('s'),
  'Google Satellite Hybrid': google('y'),
  'OpenStreetMap': location.protocol === 'file:'
    ? tiles('https://{s}.tile.openstreetmap.fr/osmfr/{z}/{x}/{y}.png', '&copy; OpenStreetMap contributors, OSM France', { subdomains: 'abc' })
    : tiles('https://tile.openstreetmap.org/{z}/{x}/{y}.png', '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'),
  'Streets (Esri)': tiles('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', 'Tiles &copy; Esri')
};
baseLayers['Google Satellite'].addTo(map);

// Small popup builder shared by the overlay layers
const infoPopup = (header, rows) => `<div style="font-family:sans-serif;font-size:12px;">${header}${rows.map(([k, v]) => `<strong>${k}:</strong>${v}`).join('<br>')}</div>`;

// POS zoning: dynamic color-coding based on zone properties
const ZONE_COLORS = [['habitat', '#2ecc71'], ['commercial', '#e74c3c'], ['industriel', '#9b59b6'], ['vert', '#27ae60']];
const zoningLayer = L.geoJSON(null, {
  style: (f) => {
    const t = f.properties.zone_type || '', hit = ZONE_COLORS.find(([k]) => t.includes(k));
    return { fillColor: hit ? hit[1] : '#3388ff', weight: 1, color: 'white', dashArray: '3', fillOpacity: 0.4 };
  },
  onEachFeature: (f, l) => {
    const p = f.properties || {};
    l.bindPopup(infoPopup('', [['Zone Code', na(p.zone_name)], ['Vocation', na(p.zone_type)], ['CES Max', na(p.ces)], ['COS Max', na(p.cos)], ['Hauteur Max', na(p.hauteur_max) + 'm']]));
  }
});

// Quartiers: light blue fill so the basemap stays visible
const quartiersLayer = L.geoJSON(null, {
  style: { color: '#2c3e50', weight: 1.5, fillColor: '#3498db', fillOpacity: 0.15 },
  onEachFeature: (f, l) => {
    const p = f.properties || {};
    l.bindPopup(infoPopup(`<h4 style="margin:0 0 5px;color:#2c3e50;">${p.name || 'Unknown Quartier'}</h4>`, [['Commune', na(p.commune)]]));
  }
});

const layersCtl = L.control.layers(baseLayers, { 'POS Zoning (Yaoundé)': zoningLayer, 'Quartiers (Yaoundé)': quartiersLayer }).addTo(map);
zoningLayer.addTo(map);
quartiersLayer.addTo(map);

// Both overlays are loaded only for the visible area (bbox), above a minimum zoom
const OVERLAYS = [
  { layer: zoningLayer, path: 'zones', minZoom: 12 },
  { layer: quartiersLayer, path: 'quartiers', minZoom: 10 }
];
async function loadOverlay({ layer, path, minZoom }) {
  if (map.getZoom() < minZoom) return layer.clearLayers();
  const b = map.getBounds();
  try {
    const res = await fetch(`${API_BASE}/api/${path}/bbox?minLng=${b.getWest()}&minLat=${b.getSouth()}&maxLng=${b.getEast()}&maxLat=${b.getNorth()}`);
    const data = await res.json();
    layer.clearLayers();
    layer.addData(data);
  } catch (err) { console.error(`Error loading ${path} layer:`, err); }
}
const refreshOverlays = () => OVERLAYS.forEach(loadOverlay);
map.on('moveend', refreshOverlays);

// Live UTM coordinates under the mouse
map.on('mousemove click', (e) => {
  const [x, y] = toUTM(e.latlng.lng, e.latlng.lat);
  setHTML('coord-display', `UTM Zone 32N (EPSG:32632) | X: ${x.toFixed(5)} m E | Y: ${y.toFixed(5)} m N`);
});

// ---------- 6. Permit layers & state ----------
map.createPane('parcelPane').style.zIndex = 410;   // parcels under buildings
map.createPane('buildingPane').style.zIndex = 420;
const PANE = { parcel: 'parcelPane', building: 'buildingPane' };
const STYLE = {
  parcel: { color: '#00d2ff', weight: 3, fillColor: '#00d2ff', fillOpacity: .25 },
  building: { color: '#ffea00', weight: 2, fillColor: '#ffab00', fillOpacity: .65 }
};
const geojsonGroup = L.featureGroup().addTo(map);       // permits on the map
const trackingLayerGroup = L.layerGroup().addTo(map);   // GPS marker, halo, step dot
const layersMap = {};  // permit key -> feature group (with .kinds, .bnds, .kb, .land)
const landMap = {};    // land id -> [permit keys] (permits on the same land)
let globalPermitData = [], activeKey = null, showingAll = false, layerMode = 'all', sortCol = null, asc = true;

// ---------- 7. Data loading ----------
const tableMessage = (msg, color = '') =>
  setHTML('permit-table-body', `<tr><td colspan="7" style="text-align:center;${color && 'color:' + color}">${msg}</td></tr>`);

async function loadBuildingPermit() {
  tableMessage('Loading building permit data...');
  setDataStatus('⏳ Loading records… (the Render server may take up to a minute to wake up)');
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 70000);
  try {
    const res = await fetch(`${API_BASE}/api/building-permit`, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    globalPermitData = await res.json();
    setDataStatus('🗺️ Matching each parcel to its arrondissement on the map…');
    await enrichWithSpatialArrondissement(globalPermitData);
    renderTableAndMap(globalPermitData);
    setDataStatus(`✅ ${globalPermitData.length} record(s) loaded.`, 'ok');
    if (analysisOpen()) refreshAnalysis();
    setTimeout(() => setDataStatus(''), 4000);
    refreshOverlays();
  } catch (err) {
    console.error('Error fetching data:', err);
    tableMessage('Failed to load data from the server.', 'red');
    setDataStatus('❌ Could not reach the server (' + err.message + '). If it is the Render server, wait a minute and refresh.', 'error');
  } finally { clearTimeout(timer); }
}

// ---------- 8. Table & map rendering ----------
// Arrondissement Filter Function (uses the map arrondissement through detectArrondissement)
function applyArrondissementFilter() {
  const selectedZone = document.getElementById('arrondissementFilter').value;
  const filteredData = selectedZone === 'all'
    ? globalPermitData
    : globalPermitData.filter(r => {
        const detected = detectArrondissement(r);
        if (selectedZone === 'Default') return !detected;
        return detected === selectedZone;
      });
  renderTableAndMap(filteredData);
}
function sortTableBy(col) {
  asc = sortCol === col ? !asc : true;
  sortCol = col;
  document.querySelectorAll('th[data-k]').forEach(th => {
    const isSorted = th.dataset.k === col, si = th.querySelector('.si');
    th.classList.toggle('sorted', isSorted);
    if (si) si.textContent = isSorted ? (asc ? '▲' : '▼') : '↕';
  });
  // Sorting the arrondissement column uses the map value when available
  const val = (r) => (/arrondissement/.test(col) ? (r.map_commune || r[col]) : r[col]);
  globalPermitData.sort((a, b) => {
    let x = (val(a) || '').toString().toLowerCase(), y = (val(b) || '').toString().toLowerCase();
    if (x !== '' && y !== '' && !isNaN(x) && !isNaN(y)) { x = +x; y = +y; }
    return x < y ? (asc ? -1 : 1) : x > y ? (asc ? 1 : -1) : 0;
  });
  renderTableAndMap(globalPermitData);
}

function updateShowAllButton() {
  const b = $('toggleAllGeomBtn');
  if (b) { b.classList.toggle('active', showingAll); b.innerHTML = showingAll ? '❌ Effacer les Entités' : '🌐 Afficher Toutes les Entités'; }
}

// Bounds of what is visible for the current mode (all / parcel / building)
const visBounds = (g) => layerMode === 'all' ? g.bnds : g.kb[layerMode];
const boundsOf = (keys) => keys.reduce((b, k) => { const v = layersMap[k] && visBounds(layersMap[k]); return v && v.isValid() ? b.extend(v) : b; }, L.latLngBounds([]));
const fit = (b, o) => b && b.isValid() && map.fitBounds(b, o);
const siblings = (key) => { const g = layersMap[key]; return (g && g.land && landMap[g.land]) || [key]; };

function openPopup(g) {
  const kind = layerMode !== 'parcel' && g.kinds.building.length ? 'building' : 'parcel';
  const l = g.kinds[kind][0] || g.kinds.parcel[0];
  if (l) l.openPopup(l.getBounds().getCenter());
}

// Show/hide parcel & building layers according to layerMode
function applyMode() {
  Object.values(layersMap).forEach(g => ['parcel', 'building'].forEach(k =>
    g.kinds[k].forEach(l => (layerMode === 'all' || layerMode === k) ? g.addLayer(l) : g.removeLayer(l))));
}

function display(keys = Object.keys(layersMap)) {
  geojsonGroup.clearLayers();
  keys.forEach(k => layersMap[k] && geojsonGroup.addLayer(layersMap[k]));
  applyMode();
}

function setView(key, all) {
  activeKey = key;
  showingAll = all && geojsonGroup.getLayers().length > 0;
  updateShowAllButton();
}

function showAll() {
  display();
  setView(null, true);
  fit(boundsOf(Object.keys(layersMap)), { padding: [30, 30], animate: true });
  return showingAll;
}

function clearMap() { geojsonGroup.clearLayers(); setView(null, false); }

// Show one permit together with the other permits on the same land
function showPermitOnMap(key) {
  const g = layersMap[key];
  if (!g) return false;
  display(siblings(key));
  setView(key, false);
  fit(boundsOf(siblings(key)), { padding: [30, 30], maxZoom: 19, animate: true });
  openPopup(g);
  return true;
}

// Zoom on a permit without hiding the others (table row click)
function focusOnPermit(key) {
  const g = layersMap[key];
  if (!g) return;
  if (!geojsonGroup.hasLayer(g)) { geojsonGroup.addLayer(g); applyMode(); }
  fit(visBounds(g), { padding: [50, 50], maxZoom: 19 });
  openPopup(g);
}

function togglePermitOnMap(key) { if (layersMap[key]) activeKey === key ? clearMap() : showPermitOnMap(key); }
function toggleAllPermitsOnMap() {
  if (showingAll) return clearMap();
  if (!showAll()) alert('No spatial geometries found.');
}

function setMode(m) {
  layerMode = m;
  document.querySelectorAll('#layer-mode button').forEach(b => b.classList.toggle('on', b.dataset.mode === m));
  if (!geojsonGroup.getLayers().length) return showAll();
  applyMode();
  fit(boundsOf(activeKey ? siblings(activeKey) : Object.keys(layersMap)), { padding: [30, 30], maxZoom: 19, animate: true });
}
document.querySelectorAll('#layer-mode button').forEach(b => b.onclick = () => setMode(b.dataset.mode));

// Building popup: permit summary
function popupHTML(title, color, r, comp, raw, idx) {
  const c = centroidUTM(raw);
  return `<div style="font-size:13px;"><strong style="color:${color};font-size:14px;">${title}</strong><br>
    <strong>Permit:</strong> ${na(r.numero_permis)}<br><strong>Applicant:</strong> ${na(r.name)}<br>
    <strong>Zoning:</strong> ${comp.badgeHTML}<br><strong>Center UTM X:</strong> ${c.x} m E<br><strong>Center UTM Y:</strong> ${c.y} m N<br><br>
    <a href="#" onclick="showDetails(${idx}); return false;">View Details</a></div>`;
}

// Parcel popup: land & urban-planning diagnostic from the server (reuses the cache)
async function fetchAndShowParcelDiagnostic(parcelId, layer, idx) {
  try {
    const d = await getSpatialInfo(parcelId);
    if (!d) throw new Error('Failed to fetch spatial info');
    layer.bindPopup(`
      <div style="font-family:sans-serif;font-size:12px;width:240px;">
        <strong style="color:#0284c7;font-size:14px;">📍 Diagnostic Foncier & Urbanisme</strong><br><br>
        <div style="background:${d.status_color};color:#fff;padding:5px 8px;border-radius:4px;font-weight:bold;margin-bottom:8px;text-align:center;">${d.constructibility_status}</div>
        <strong>🏡 Quartier:</strong> ${d.quartier} (${d.commune})<br>
        <strong>🏛️ Zone POS:</strong> ${d.zone_code} - ${d.zone_vocation}<br>
        <strong>📏 Limit Rules:</strong> CES: ${d.ces_max} | COS: ${d.cos_max} | H: ${d.hauteur_max}m<br><br>
        <a href="#" onclick="showDetails(${idx}); return false;">View Full Details</a>
      </div>`).openPopup();
  } catch (err) { console.error('Failed to load parcel spatial diagnostic:', err); }
}

// Builds one map feature group + one table row per permit
function renderTableAndMap(data) {
  const body = $('permit-table-body');
  body.innerHTML = '';
  geojsonGroup.clearLayers();
  [layersMap, landMap].forEach(obj => Object.keys(obj).forEach(k => delete obj[k]));
  activeKey = null; showingAll = false;

  updateCount(data ? data.length : 0);
  if (!data || !data.length) { tableMessage('No records found.'); return updateShowAllButton(); }

  data.forEach((r) => {
    // Index in globalPermitData, so "View Details" opens the right record even after filtering
    const idx = globalPermitData.indexOf(r);
    let key = String(r.permis_id || r.numero_permis || idx);
    if (layersMap[key]) key += '#' + idx;
    r.__key = key;
    const comp = checkZoningCompliance(r);

    // --- map layers ---
    const g = L.featureGroup();
    g.kinds = { parcel: [], building: [] };
    [[r.parcel_geom, 'parcel', 'Parcel', '#0284c7'],
     [r.building_geom, 'building', 'Building Permit', 'red'],
     [!r.parcel_geom && !r.building_geom && combinedGeom(r), 'parcel', 'Parcel / Building', '#0284c7']
    ].forEach(([raw, kind, title, color]) => {
      const geo = raw && toWGS84Geom(raw);
      if (!geo) return;
      const l = L.geoJSON(geo, { style: STYLE[kind], pane: PANE[kind] });
      if (kind === 'parcel' && r.parcelle_id) l.on('click', () => fetchAndShowParcelDiagnostic(r.parcelle_id, l, idx));
      else l.bindPopup(popupHTML(title, color, r, comp, raw, idx));
      g.kinds[kind].push(l);
      g.addLayer(l);
    });
    if (g.getLayers().length) {
      g.bnds = g.getBounds();
      g.kb = {};
      ['parcel', 'building'].forEach(k => { const b = L.latLngBounds([]); g.kinds[k].forEach(l => b.extend(l.getBounds())); g.kb[k] = b; });
      layersMap[key] = g;
      const pg = r.parcel_geom;
      g.land = r.parcelle_id || r.titre_foncier || r.title_rec_no || (pg ? (typeof pg === 'string' ? pg : JSON.stringify(pg)) : '');
      if (g.land) (landMap[g.land] = landMap[g.land] || []).push(key);
    }

    // --- table row ---
    const row = document.createElement('tr');
    row.innerHTML = `
      <td><strong>${na(r.numero_permis)}</strong></td>
      <td>${na(r.proprietaire_nom || r.proprietaire)}</td>
      <td>${arrCell(r)}</td>
      <td>${comp.badgeHTML}</td>
      <td style="white-space:nowrap;">
        <button class="btn-details" title="Afficher / masquer sur la carte" onclick="event.stopPropagation(); togglePermitOnMap('${key}'); peekMap()">👁️ Carte</button>
        <button class="btn-details btn-dark" onclick="event.stopPropagation(); showDetails(${idx})">Détails</button>
      </td>`;
    row.onclick = () => { focusOnPermit(key); peekMap(); };
    body.appendChild(row);
  });

  showAll();
  setTimeout(() => map.invalidateSize(), 200);
}

// ---------- 9. Details modal ----------
// Each section: [title, open by default?, [[label, field, unit?], ...]]
const SECTIONS = [
  ['🏠 1. Permit Holder Information (Propriétaire)', true, [
    ['Owner Name', 'proprietaire_nom'], ['Owner NUI', 'proprietaire_nui'], ['Owner Phone', 'proprietaire_telephone'],
    ['Owner Email', 'proprietaire_email'], ['Owner Address', 'proprietaire_adresse'], ['Owner Sex', 'proprietaire_sexe'],
    ['Owner CNI', 'proprietaire_cni'], ['Owner Nationality', 'proprietaire_nationalite']]],
  ['🌍 1b. Land Owner of the Parcel (Terrain)', false, [
    ['Land Owner Name', 'terrain_proprietaire_nom'], ['Land Owner NUI', 'terrain_proprietaire_nui'],
    ['Land Owner Phone', 'terrain_proprietaire_telephone']]],
  ['👤 2. Applicant Information (Personne)', false, [
    ['Full Name', 'name'], ['NUI', 'nui'], ['Phone', 'telephone'], ['Email', 'email'],
    ['Address', 'adresse'], ['Sex', 'sexe'], ['CNI', 'cni']]],
  ['🗺️ 3. Parcel & Cadastre Details (Parcelle)', false, [
    ['Plot No', 'plot_no'], ['Arrondissement (map)', 'map_commune'], ['Quarter (map)', 'map_quartier'],
    ['Arrondissement (declared)', 'parcel_arrondissement'], ['Quarter (declared)', 'quartier'], ['Lieu-dit', 'lieu_dit'],
    ['Cadastral Area', 'cadastral_area'], ['Calculated Area', 'parcel_calculated_area', 'm²'],
    ['Land Title No', 'titre_foncier'], ['Parent Title No', 'num_tit_foncier_mere'], ['Lot No', 'num_lot'],
    ['Subdivision (Lotissement)', 'lotissement'], ['Easements (Servitudes)', 'servitudes'], ['Co-Owners', 'co_owners'],
    ['Property Cert No', 'prop_cert_no'], ['Property Cert Date', 'prop_cert_date']]],
  ["📜 4. Urban Certificate Details (Certificat d'Urbanisme)", false, [
    ['CU Number', 'cu_number'], ['CU Dossier No', 'cu_num_dossier'], ['Date Demande', 'date_demande'],
    ['Qualité Demandeur', 'qualite_demandeur'], ['Opération Demandée', 'operation_demandee'], ['Usage du Bâti (CU)', 'cu_usage_bati'],
    ['Code Zone', 'code_zone'], ['Nom Zone', 'nom_zone'], ['Min Road Width', 'largeur_voie_minimale_m', 'm'],
    ['Min Setback', 'retrait_minimal_m', 'm'], ['Min Facade', 'facade_minimale_m', 'm'],
    ['Min Parcel Area', 'superficie_parcelle_minimale_m2', 'm²'], ['Prohibited Activities', 'activites_interdites'],
    ['CU Status', 'statut_cu'], ['CU Issue Date', 'date_delivrance'], ['CU Expiry Date', 'date_expiration']]],
  ['🏢 5. Building Permit Details (Permis de Construire)', false, [
    ['Permit No', 'numero_permis'], ['Arrondissement (declared)', 'permit_arrondissement'], ['Arrete No', 'arrete_number'], ['Technical File No', 'technical_file_no'],
    ['Commission Date', 'commission_date'], ['Nature Travaux', 'nature_travaux'], ['Nombre Planchers', 'nombre_planchers'],
    ['Etages Hors-Sol', 'etages_hors_sol'], ['Etages Sous-Sol', 'etages_sous_sol'], ['Building Use', 'usage_bati'],
    ['Parking Places', 'nombre_places_parkings'], ['Height', 'hauteur_construction', 'm'], ['Terrain Area', 'superficie_terrain', 'm²'],
    ['Calculated Area', 'building_calculated_area', 'm²'], ['Building Cost', 'building_cost'], ['Total Project Cost', 'cout_total_projet'],
    ['COS', 'cos'], ['CES', 'ces'], ['Front Setback', 'recul_voies_publiques', 'm'], ['Side Setback', 'recul_limites_separatives', 'm'],
    ['Title Rec No', 'title_rec_no'], ['Lead Architect', 'architecte_responsable'], ['Architect ONAC No', 'architect_onac_no'],
    ['Permit Status', 'statut_permis'], ['Input Database Date', 'input_database_date'], ['Issue Date', 'issue_date'], ['Expiry Date', 'expiry_date']]]
];

const detailItem = (label, val, unit) => { const v = na(val); return `<div class="details-item"><span>${label}</span>${v !== 'N/A' && unit ? `${v}${unit}` : v}</div>`; };

const section = (title, content, open) => `
  <details ${open ? 'open' : ''} style="grid-column:span 2;margin-top:10px;border:1px solid #cbd5e1;border-radius:6px;background:#fff;padding:8px 12px;">
    <summary style="font-weight:bold;font-size:15px;color:#0f172a;cursor:pointer;padding:4px 0;user-select:none;">${title}</summary>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:10px;padding-top:10px;border-top:1px solid #e2e8f0;">${content}</div>
  </details>`;

function vertexTable(pts, title) {
  const wide = 'class="details-item" style="grid-column:span 2;"', th = 'style="padding:4px 8px;background:#f1f5f9;color:#0f172a;"', td = 'style="padding:3px 8px;"';
  if (!pts.length) return `<div ${wide}><span>${title}</span>N/A</div>`;
  return `<div ${wide}><span>${title} (${pts.length} Vertices)</span>
    <div style="max-height:130px;overflow-y:auto;margin-top:6px;border:1px solid #e2e8f0;border-radius:4px;">
      <table style="width:100%;font-size:11px;"><thead style="position:sticky;top:0;"><tr><th ${th}>Point</th><th ${th}>UTM Easting (X)</th><th ${th}>UTM Northing (Y)</th></tr></thead>
      <tbody>${pts.map(p => `<tr><td ${td}>P${p.index}</td><td ${td}>${p.x} m E</td><td ${td}>${p.y} m N</td></tr>`).join('')}</tbody></table>
    </div></div>`;
}

function showDetails(index) {
  const r = globalPermitData[index];
  if (!r) return;
  const comp = checkZoningCompliance(r), v = vertices(r);
  const issues = comp.issuesList.length
    ? comp.issuesList.map(i => `<li style="color:#c0392b;margin:4px 0;">⚠️ ${i}</li>`).join('')
    : `<li style="color:#16a34a;font-weight:bold;list-style:none;">✓ Passed all zoning rules for ${comp.zoneUsed}</li>`;
  const source = r.map_commune
    ? `<div class="details-item"><span>Arrondissement source</span>🗺️ Map (parcel location): ${r.map_commune}${r.map_quartier ? ' — ' + r.map_quartier : ''}</div>`
    : `<div class="details-item"><span>Arrondissement source</span>📝 Typed value (no parcel geometry match)</div>`;
  const rulesUsed = r.pos
    ? `<div class="details-item"><span>Rules applied (POS)</span>🏛️ ${r.pos_zone}<br>${r.pos_limits}<br><em>${na(r.pos.status)}</em></div>`
    : `<div class="details-item"><span>Rules applied</span>📋 Arrondissement table for ${comp.zoneUsed} (no POS zone found for this parcel)</div>`;

  $('modal-title').innerText = `Building Permit Details: ${na(r.numero_permis)}`;
  $('modal-body').innerHTML =
    section('📊 Zoning Compliance Diagnosis', `
      <div class="details-item"><span>Status (${comp.zoneUsed})</span><div style="margin-top:4px;">${comp.badgeHTML}</div></div>
      <div class="details-item"><span>Regulatory Evaluation</span><ul style="padding-left:16px;font-size:13px;">${issues}</ul></div>
      ${source}
      ${rulesUsed}`, true) +
    section('📐 All Spatial Vertices (EPSG:32632 / UTM Zone 32N)',
      vertexTable(v.parcel, 'Parcel Boundary Vertices') + vertexTable(v.building, 'Building Footprint Vertices'), true) +
    SECTIONS.map(([title, open, fields]) => section(title, fields.map(([l, k, u]) => detailItem(l, r[k], u)).join(''), open)).join('');
  $('detail-modal').style.display = 'flex';
}
function closeModal() { $('detail-modal').style.display = 'none'; }
on('detail-modal', 'click', (e) => { if (e.target === $('detail-modal')) closeModal(); });

// ---------- 10. Search & tabs ----------
const SEARCH_FIELDS = ['name', 'proprietaire_nom', 'numero_permis', 'titre_foncier', 'num_tit_foncier_mere', 'title_rec_no', 'arrondissement', 'map_commune', 'map_quartier', 'nui', 'plot_no', 'cu_number'];
const matches = (r, q) => SEARCH_FIELDS.some(f => r[f] && String(r[f]).toLowerCase().includes(q));

function setTab(tracker) {
  $('permitSearchBox').style.display = tracker ? 'none' : 'block';
  $('trackerSearchBox').style.display = tracker ? 'block' : 'none';
  const paint = (el, active, bg) => { el.style.background = active ? bg : '#e2e8f0'; el.style.color = active ? '#fff' : '#333'; };
  paint($('togglePermitBtn'), !tracker, '#0f172a');
  paint($('toggleTrackerBtn'), tracker, '#2563eb');
}
on('togglePermitBtn', 'click', () => setTab(false));
on('toggleTrackerBtn', 'click', () => setTab(true));

on('search-input', 'input', (e) => {
  const q = e.target.value.toLowerCase().trim();
  const filtered = q ? globalPermitData.filter(r => matches(r, q)) : globalPermitData;
  renderTableAndMap(filtered);
  if (q && filtered.length === 1) focusOnPermit(filtered[0].__key);
});

// ---------- 11. Live GPS navigation ----------
const navBoard = $('nav-board'), navChip = $('nav-chip'), nbq = (s) => navBoard.querySelector(s);
let routing = null, watchId = null, me = null, halo = null, stepMarker = null, route = null, routeCoords = null;
let following = true, offTrack = false, boardHidden = false, lastRouted = null, lastGeo = null, nav = {};

[navBoard, navChip].forEach(el => { L.DomEvent.disableClickPropagation(el); L.DomEvent.disableScrollPropagation(el); });
if (innerWidth > 640) nbq('#nb-dir').open = true;

function setBoard(visible) { boardHidden = !visible; navBoard.style.display = visible && nav.title ? 'block' : 'none'; }
nbq('.nav-x').onclick = () => setBoard(false);
$('chip-show').onclick = () => setBoard(boardHidden);
$('chip-stop').onclick = () => stopTracking();
map.on('dragstart', () => { following = false; renderLoc(); });   // user moved the map: stop auto-follow

// Board: current location line
function renderLoc() {
  nbq('#nb-loc').innerHTML = `<div class="place">📍 ${nav.place || (nav.lat ? 'Locating address…' : 'Locating your live position…')}</div>
    ${nav.lat ? `<div class="sub">${nav.lat.toFixed(6)}, ${nav.lng.toFixed(6)} | UTM ${nav.utm} (±${nav.acc} m)${following ? '' : ' <a href="#" id="recenter">⌖ recenter</a>'}</div>` : ''}`;
  const rc = nbq('#recenter');
  if (rc) rc.onclick = (e) => { e.preventDefault(); following = true; me && map.panTo(me.getLatLng()); renderLoc(); };
}

// Board: distance / time summary
function renderSum() {
  const km = nav.dist >= 1000 ? (nav.dist / 1000).toFixed(1) + ' km' : Math.round(nav.dist || 0) + ' m';
  nbq('#nb-sum').innerHTML = `<div class="big">${nav.dist != null ? `${km} · ${Math.max(1, Math.round(nav.time / 60))} min` : 'Calculating route from your position…'}</div>
    <div class="sub">🎯 ${nav.title || ''}</div>
    ${nav.off ? '<div class="sub" style="color:#dc2626;font-weight:700">⚠️ Off route — recalculating…</div>' : ''}`;
}

// Board: turn-by-turn steps
const ICONS = { depart: 'A', arrive: '🎯', continue: '↑', 'bear-right': '↗️', 'turn-right': '↱', 'sharp-right': '↘️',
  'u-turn': '↩️', 'sharp-left': '↙️', 'turn-left': '↰', 'bear-left': '↖️', 'enter-roundabout': '⟳' };
function renderSteps(rt) {
  route = rt;
  try {
    const f = new L.Routing.Formatter();
    nbq('#nb-steps').innerHTML = rt.instructions.map((ins, i) => {
      let icon = '↑';
      try { icon = ICONS[f.getIconName(ins, i)] || '↑'; } catch (e) {}
      return `<div class="st" data-i="${i}"><em>${icon}</em><span>${f.formatInstruction(ins, i)}</span><b>${f.formatDistance(ins.distance)}</b></div>`;
    }).join('');
  } catch (e) { nbq('#nb-steps').innerHTML = ''; }
}

// Clicking a step shows where it happens on the map (click again to hide)
nbq('#nb-steps').addEventListener('click', (e) => {
  const row = e.target.closest('.st');
  if (!row || !route) return;
  const wasOn = row.classList.contains('on');
  navBoard.querySelectorAll('.st.on').forEach(x => x.classList.remove('on'));
  if (stepMarker) { trackingLayerGroup.removeLayer(stepMarker); stepMarker = null; }
  const c = !wasOn && route.coordinates[route.instructions[row.dataset.i].index];
  if (!c) return;
  row.classList.add('on');
  stepMarker = L.marker(c, { icon: L.divIcon({ className: '', html: '<div class="step-dot"></div>', iconSize: [22, 22], iconAnchor: [11, 11] }), zIndexOffset: 900 })
    .bindPopup(`<b>${row.querySelector('em').textContent} ${row.querySelector('span').textContent}</b><br>${row.querySelector('b').textContent}`);
  trackingLayerGroup.addLayer(stepMarker);
  following = false; renderLoc();
  map.setView(c, Math.max(map.getZoom(), 17));
  map.panBy([0, navBoard.offsetHeight / 2]);
  stepMarker.openPopup();
});

// Street address of the user (only re-asked after moving 100 m)
async function reverseGeocode(lat, lng) {
  if (lastGeo && L.latLng(lastGeo).distanceTo([lat, lng]) < 100) return;
  lastGeo = [lat, lng];
  try {
    const j = await (await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=18&lat=${lat}&lon=${lng}`)).json();
    nav.place = (j.display_name || '').split(',').slice(0, 3).join(', ');
    renderLoc();
  } catch (e) {}
}

// Shortest distance (m) from point p to the route polyline
function distToRoute(p, coords) {
  const k = Math.cos(p.lat * Math.PI / 180), M = 111320, xy = (c) => [(c.lng - p.lng) * k * M, (c.lat - p.lat) * M];
  let best = Infinity;
  for (let i = 1; i < coords.length; i++) {
    const [ax, ay] = xy(coords[i - 1]), [bx, by] = xy(coords[i]), dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
    best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
  }
  return best;
}

function stopTracking() {
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  watchId = me = halo = lastRouted = lastGeo = stepMarker = route = routeCoords = null;
  trackingLayerGroup.clearLayers();
  if (routing) { try { map.removeControl(routing); } catch (e) {} routing = null; }
  nav = {}; boardHidden = offTrack = false;
  navBoard.style.display = navChip.style.display = 'none';
  $('track-stop-btn').style.display = 'none';
}

// First GPS fix: create the "you are here" marker and the route to the target
function startRoute(here, acc) {
  me = L.marker(here, { icon: L.divIcon({ className: '', html: '<div class="me-dot"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }), zIndexOffset: 1000 }).bindPopup('');
  halo = L.circle(here, { radius: acc, color: '#2563eb', weight: 1, fillOpacity: .1 });
  trackingLayerGroup.addLayer(halo).addLayer(me);
  if (following) map.setView(here, 17);

  lastRouted = here;
  routing = L.Routing.control({
    waypoints: [here, nav.target],
    routeWhileDragging: false, addWaypoints: false, draggableWaypoints: false,
    lineOptions: { styles: [{ color: '#2563eb', weight: 6, opacity: .85 }] },
    createMarker: (i, wp) => i === 0 ? null : L.marker(wp.latLng)
  }).addTo(map);
  routing.on('routesfound', (e) => {
    const r = e.routes[0];
    Object.assign(nav, { dist: r.summary.totalDistance, time: r.summary.totalTime });
    routeCoords = r.coordinates;
    renderSum(); renderSteps(r);
  });
}

// Every later GPS fix: move marker, detect off-route, re-route after 15 m
function updatePosition(here, acc) {
  me.setLatLng(here);
  halo.setLatLng(here).setRadius(acc);
  if (following) map.panTo(here);
  if (routeCoords) {
    const off = distToRoute(here, routeCoords);
    if (off > 40 && !offTrack) { offTrack = nav.off = true; renderSum(); setBoard(true); }
    else if (off < 25 && offTrack) { offTrack = nav.off = false; renderSum(); }
  }
  if (lastRouted.distanceTo(here) > 15) { lastRouted = here; routing.spliceWaypoints(0, 1, here); }
}

function onPosition(pos) {
  try {
    const { latitude: lat, longitude: lng, accuracy } = pos.coords;
    const here = L.latLng(lat, lng), acc = Math.round(accuracy || 0);
    Object.assign(nav, { lat, lng, acc, utm: fmtUTM(lng, lat) });
    me ? updatePosition(here, acc) : startRoute(here, acc);
    me.setPopupContent(`<b>📍 You are here</b><br>${lat.toFixed(6)}, ${lng.toFixed(6)}<br>UTM ${nav.utm}`);
    renderLoc();
    reverseGeocode(lat, lng);
  } catch (err) { console.error('Tracking watch error:', err); }
}

function onGpsError(err) {
  if (me) return console.warn('Watch position warning:', err.message);   // already tracking: just warn
  stopTracking();
  alert(err.code === 1
    ? 'Location permission denied. Please allow location access for this site in your browser settings.'
    : 'Could not get your GPS position. Make sure your device location / GPS is turned ON.');
}

function runTracker() {
  const query = $('track-search-input').value.trim().toLowerCase();
  if (!query) return alert('Please enter a permit or property number to navigate to!');
  stopTracking();
  following = true;

  const record = globalPermitData.find(r => matches(r, query));
  if (!record) return alert('No matching permit or house found!');
  if (!navigator.geolocation) return alert('Geolocation is not supported by your browser');
  if (!window.isSecureContext) return alert('Live GPS only works on an HTTPS page. Open the https:// link of this site on your phone.');

  const g = layersMap[record.__key || String(record.permis_id || record.numero_permis)];
  if (!g) return alert('This record has no geometry to navigate to.');
  if (!geojsonGroup.hasLayer(g)) { geojsonGroup.addLayer(g); applyMode(); }

  nav = {
    title: `${record.numero_permis || ''} ${record.proprietaire_nom ? '— ' + record.proprietaire_nom : ''}`.trim() || 'Destination',
    target: g.bnds.getCenter()
  };
  nbq('#nb-steps').innerHTML = '';
  navChip.style.display = 'flex';
  $('track-stop-btn').style.display = 'inline-block';
  renderLoc(); renderSum(); setBoard(true);

  // One continuous GPS watch: the first fix starts the route, later fixes update it
  watchId = navigator.geolocation.watchPosition(onPosition, onGpsError, { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 });
}

on('track-search-input', 'keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); runTracker(); } });
on('track-go-btn', 'click', runTracker);
on('track-stop-btn', 'click', stopTracking);

// ---------- 12. Drawer (register panel) & UI ----------
// The permit register is hidden in a panel: a bottom sheet on phones, a side panel on computers.
const drawer = $('drawer');
const isMobile = () => innerWidth <= 768;
function updateCount(n) {
  document.querySelectorAll('.permit-count').forEach(el => { el.textContent = n; el.style.display = n ? '' : 'none'; });
}
function setDrawer(open) {
  if (!drawer) return;
  if (open) setAnalysis(false);
  drawer.classList.toggle('open', open);
  document.body.classList.toggle('drawer-open', open);
  document.querySelectorAll('[data-drawer-toggle]').forEach(b => b.classList.toggle('on', open));
  setTimeout(() => map.invalidateSize(), 320);
}
const toggleDrawer = () => setDrawer(!drawer.classList.contains('open'));
// On a phone, selecting a permit closes the sheet so the map is visible
function peekMap() { if (isMobile()) setDrawer(false); }
document.querySelectorAll('[data-drawer-toggle]').forEach(b => b.addEventListener('click', toggleDrawer));
on('drawer-close', 'click', () => setDrawer(false));

// Legend card
on('legend-toggle', 'click', () => $('legend-card').classList.toggle('open'));

// Bottom navigation (phones) and toolbar shortcuts
const setNav = (id) => document.querySelectorAll('.bottom-nav button').forEach(b => b.classList.toggle('on', b.id === id));
on('nav-map', 'click', () => { setDrawer(false); setNav('nav-map'); });
on('nav-search', 'click', () => { setDrawer(false); setTab(false); setNav('nav-search'); $('search-input').focus(); });
on('nav-gps', 'click', () => { setDrawer(false); setTab(true); setNav('nav-gps'); $('track-search-input').focus(); });
on('fab-gps', 'click', () => { setTab(true); $('track-search-input').focus(); });
on('fab-home', 'click', () => map.setView([3.848, 11.502], 12));

// Escape closes the details window, then the register
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if ($('detail-modal').style.display === 'flex') closeModal(); else { setDrawer(false); setAnalysis(false); }
});

// ---------- 13. Analysis: permits by district and by year ----------
// The district of a permit is the one where its parcel lies on the map (map_commune),
// so the counts do not depend on the district typed in the file.
// District outlines: server route /api/arrondissements (table "Yaounde" in Supabase),
// or, as a fallback, data/arrondissements.geojson next to index.html.
const SEQ = ['#cce3fd', '#84b9f3', '#338ced', '#1b64be', '#0e3d7e'];   // one hue, light -> dark (magnitude)
const ZERO = '#efefef';                                               // district with no permit
let districtsGeo = null, districtsTried = false, selDistrict = null, anYear = 'all', anMonth = 'all', anMetric = 'count', anDateBasis = 'issue';
const MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
const MONTHS_FULL = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const analysisPanel = $('analysis');
const analysisOpen = () => !!(analysisPanel && analysisPanel.classList.contains('open'));
const districtLayer = L.geoJSON(null);
layersCtl.addOverlay(districtLayer, 'Analyse : permis par arrondissement');

// Date of a permit used by the analysis: issue date ("Délivrance") or date of entry in the database ("Saisie"),
// the other date being used when the first one is empty. Returns { y, m } with m from 1 to 12.
function parseDay(v) {
  if (!v) return null;
  const s = String(v);
  // Full timestamps ("2025-03-31T23:00:00.000Z") are read in local time, so a DATE sent by the
  // server is not moved to the previous day (and month, or year) by the time zone
  if (s.includes('T')) { const d = new Date(s); if (!isNaN(d)) return { y: d.getFullYear(), m: d.getMonth() + 1 }; }
  const m = s.match(/((?:19|20)\d{2})-(\d{1,2})/);
  if (m) return { y: +m[1], m: +m[2] };
  const y = s.match(/(19|20)\d{2}/);
  return y ? { y: +y[0], m: null } : null;
}
function permitDate(r) {
  const order = anDateBasis === 'input'
    ? [r.input_database_date, r.issue_date, r.commission_date]
    : [r.issue_date, r.input_database_date, r.commission_date];
  for (const f of order) { const d = parseDay(f); if (d) return d; }
  return null;
}
const permitYear = (r) => { const d = permitDate(r); return d ? d.y : null; };

// District number of a GeoJSON feature, whatever the name of its attribute
function districtNumber(p) {
  for (const k of ['arrondissement', 'ARRONDISSEMENT', 'commune', 'COMMUNE', 'nom', 'NOM', 'name', 'NAME', 'ADM3_FR', 'NAME_3']) {
    if (p[k] !== undefined && p[k] !== null) { const n = detectArrondissement({ arrondissement: p[k] }); if (n) return n; }
  }
  for (const v of Object.values(p)) if (typeof v === 'string' && /yaound|yde/i.test(v)) { const n = detectArrondissement({ arrondissement: v }); if (n) return n; }
  return null;
}

// Area in km² (shoelace formula on UTM 32N coordinates)
function ringArea(ring) {
  const pts = ring.map(p => (isUTM(p[0], p[1]) ? p : toUTM(p[0], p[1])));
  let a = 0;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += (pts[j][0] + pts[i][0]) * (pts[j][1] - pts[i][1]);
  return Math.abs(a / 2);
}
function areaKm2(g) {
  const polys = !g ? [] : g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
  return polys.reduce((s, poly) => s + ringArea(poly[0]) - poly.slice(1).reduce((h, r) => h + ringArea(r), 0), 0) / 1e6;
}

async function loadDistricts() {
  if (districtsGeo || districtsTried) return districtsGeo;
  districtsTried = true;
  let gj = window.ARRONDISSEMENTS || null;
  for (const url of [`${API_BASE}/api/arrondissements`, 'data/arrondissements.geojson']) {
    if (gj) break;
    try { const res = await fetch(url); if (res.ok) gj = await res.json(); } catch (e) {}
  }
  if (gj && gj.features) {
    gj.features.forEach(f => {
      f.properties = f.properties || {};
      f.properties.__n = districtNumber(f.properties);
      f.properties.__km2 = Number(f.properties.area_km2) || areaKm2(f.geometry);   // area from PostGIS when sent
      f.geometry = toWGS84Geom(f.geometry);
    });
    districtsGeo = gj;
  }
  return districtsGeo;
}

// Counts per district (for the selected year and month), per year and per month (for the selected district)
function permitStats() {
  const byD = {}, byY = {}, byM = {};
  let total = 0, located = 0;
  globalPermitData.forEach(r => {
    const d = permitDate(r), y = d ? d.y : null, mo = d ? d.m : null, n = detectArrondissement(r);
    const inYear = anYear === 'all' || String(y) === anYear;
    const inMonth = anMonth === 'all' || String(mo) === anMonth;
    if (inYear && inMonth) {
      total++;
      if (n) { located++; byD[n] = (byD[n] || 0) + 1; }
    }
    if (!selDistrict || n === selDistrict) {
      const k = y || 'n.d.'; byY[k] = (byY[k] || 0) + 1;
      if (anYear !== 'all' && inYear) { const km = mo || 'n.d.'; byM[km] = (byM[km] || 0) + 1; }
    }
  });
  return { byD, byY, byM, total, located };
}
// Words for the selected period, e.g. "en mars 2025" or "en 2025"
const periodText = () => anYear === 'all' ? '' : anMonth === 'all' ? ` en ${anYear}` : ` en ${MONTHS_FULL[anMonth - 1]} ${anYear}`;

const kmOf = (n) => { const f = districtsGeo && districtsGeo.features.find(x => x.properties.__n === n); return f ? f.properties.__km2 : 0; };
const metricOf = (stats, n) => { const c = stats.byD[n] || 0; return anMetric === 'density' ? (kmOf(n) ? c / kmOf(n) : 0) : c; };
const fmt = (v) => anMetric === 'density' ? v.toFixed(2) : String(Math.round(v));

// Up to five classes from 0 to the maximum; a district with no permit stays grey.
// Counts use whole-number classes (1, 2, 3… or 1–2, 3–4…); densities use equal intervals.
function classes(max) {
  if (anMetric === 'count') {
    const step = Math.max(1, Math.ceil(max / 5)), k = Math.max(1, Math.ceil(max / step));
    const colour = (i) => SEQ[k === 1 ? 4 : Math.round(i * 4 / (k - 1))];
    const label = (i) => { const a = i * step + 1, b = Math.min(max, (i + 1) * step); return a === b ? `${a}` : `${a} – ${b}`; };
    return { k, of: (v) => (v <= 0 ? -1 : Math.min(k - 1, Math.floor((v - 1) / step))), colour, label };
  }
  const step = max / 5;
  return { k: 5, of: (v) => (v <= 0 || !max ? -1 : Math.min(4, Math.floor(v / step - 1e-9))), colour: (i) => SEQ[i],
    label: (i) => `${(i * step).toFixed(2)} – ${((i + 1) * step).toFixed(2)}` };
}

function renderDistrictMap(stats) {
  districtLayer.clearLayers();
  if (!districtsGeo) return;
  const vals = districtsGeo.features.map(f => metricOf(stats, f.properties.__n));
  const max = Math.max(0, ...vals), cl = classes(max);
  districtLayer.options.style = (f) => {
    const c = cl.of(metricOf(stats, f.properties.__n)), sel = f.properties.__n && f.properties.__n === selDistrict;
    return { fillColor: c < 0 ? ZERO : cl.colour(c), fillOpacity: .8, color: sel ? '#0f172a' : '#ffffff', weight: sel ? 3.5 : 1.5 };
  };
  districtLayer.options.onEachFeature = (f, l) => {
    const n = f.properties.__n, c = stats.byD[n] || 0, km = f.properties.__km2;
    l.bindTooltip(`<b>Yaoundé ${n || '?'}</b><br>${c} permis${km ? ` · ${(c / km).toFixed(2)}/km²` : ''}`,
      { permanent: true, direction: 'center', className: 'dist-label' });
    l.on('click', () => { selDistrict = selDistrict === n ? null : n; refreshAnalysis(); });
  };
  districtLayer.addData(districtsGeo);

  // Map legend (class limits)
  const unit = anMetric === 'density' ? 'permis / km²' : 'permis';
  setHTML('an-legend', max ? Array.from({ length: cl.k }, (_, i) =>
    `<div class="lg"><span class="sw" style="background:${cl.colour(i)}"></span>${cl.label(i)} ${unit}</div>`).join('') +
    `<div class="lg"><span class="sw" style="background:${ZERO};border:1px solid #cbd5e1"></span>Aucun permis</div>` : '<p class="muted">Aucune valeur à cartographier.</p>');
}

// Permits per year, or per month once a year is chosen.
// One series, so one colour and no legend box (the title names it).
function renderYearChart(stats) {
  const where = selDistrict ? ` — Yaoundé ${selDistrict}` : ' — toute la ville';
  const monthly = anYear !== 'all';
  let keys, data, label, sel;
  if (monthly) {
    keys = Array.from({ length: 12 }, (_, i) => i + 1);
    if (stats.byM['n.d.']) keys.push('n.d.');
    data = stats.byM; label = (k) => (k === 'n.d.' ? 'n.d.' : MONTHS[k - 1]); sel = anMonth;
    setHTML('an-chart-title', `Permis par mois — ${anYear}${where} <button id="an-back" class="linkbtn" type="button">← toutes les années</button>`);
  } else {
    const years = Object.keys(stats.byY).filter(k => k !== 'n.d.').map(Number).sort((a, b) => a - b);
    keys = years.length ? Array.from({ length: years[years.length - 1] - years[0] + 1 }, (_, i) => years[0] + i) : [];
    if (stats.byY['n.d.']) keys.push('n.d.');
    data = stats.byY; label = (k) => k; sel = 'all';
    setHTML('an-chart-title', `Permis par année${where}`);
  }
  const max = Math.max(1, ...keys.map(k => data[k] || 0));
  setHTML('an-chart', keys.length ? `<div class="bars${monthly ? ' months' : ''}">${keys.map(k => {
    const v = data[k] || 0, on = sel !== 'all' && String(k) === sel;
    const name = monthly && k !== 'n.d.' ? `${MONTHS_FULL[k - 1]} ${anYear}` : k;
    return `<button class="bar${on ? ' on' : ''}${sel !== 'all' && !on ? ' dim' : ''}" data-k="${k}" title="${name} : ${v} permis">
      <span class="col" style="height:${(v / max) * 100}%"></span><span class="tip">${v}</span><span class="yr">${label(k)}</span></button>`;
  }).join('')}</div>` : '<p class="muted">Aucune date dans les permis.</p>');
  document.querySelectorAll('#an-chart .bar').forEach(b => b.onclick = () => {
    const k = b.dataset.k;
    if (k === 'n.d.') return;
    if (monthly) anMonth = anMonth === k ? 'all' : k;          // click a month: filter on that month
    else { anYear = k; anMonth = 'all'; }                        // click a year: open its 12 months
    refreshAnalysis();
  });
  on('an-back', 'click', () => { anYear = 'all'; anMonth = 'all'; refreshAnalysis(); });
}

// Year selector, key figures and ranking table
function renderAnalysisText(stats) {
  const yrs = [...new Set(globalPermitData.map(permitYear).filter(Boolean))].sort();
  const sel = $('an-year');
  sel.innerHTML = `<option value="all">Toutes les années</option>` + yrs.map(y => `<option value="${y}">${y}</option>`).join('');
  sel.value = yrs.map(String).includes(anYear) ? anYear : (anYear = 'all');
  // Month selector: only when a year is chosen
  const ms = $('an-month');
  if (anYear === 'all') anMonth = 'all';
  ms.style.display = anYear === 'all' ? 'none' : '';
  ms.innerHTML = `<option value="all">Tous les mois</option>` + MONTHS_FULL.map((m, i) => `<option value="${i + 1}">${m[0].toUpperCase() + m.slice(1)}</option>`).join('');
  ms.value = anMonth;

  const rows = Object.keys(stats.byD).map(n => ({ n, c: stats.byD[n], km: kmOf(n) }))
    .sort((a, b) => metricOf(stats, b.n) - metricOf(stats, a.n));
  const top = rows[0];
  // Record year, or record month of the chosen year
  const src = anYear === 'all' ? stats.byY : stats.byM;
  const peak = Object.entries(src).filter(([k]) => k !== 'n.d.').sort((a, b) => b[1] - a[1])[0];
  const peakName = !peak ? '—' : anYear === 'all' ? peak[0] : MONTHS_FULL[peak[0] - 1];
  setHTML('an-kpis', `
    <div class="kpi"><b>${stats.total}</b><span>permis${periodText()}</span></div>
    <div class="kpi"><b>${top ? 'Yaoundé ' + top.n : '—'}</b><span>arrondissement le plus actif</span></div>
    <div class="kpi"><b>${peakName}</b><span>${anYear === 'all' ? 'année record' : 'mois record ' + anYear}${peak ? ` (${peak[1]})` : ''}</span></div>
    <div class="kpi"><b>${stats.total ? Math.round(100 * stats.located / stats.total) : 0}%</b><span>permis localisés</span></div>`);
  setHTML('an-table', `<thead><tr><th>Arrondissement</th><th>Permis</th><th>%</th><th>/km²</th></tr></thead><tbody>` +
    (rows.length ? rows.map(r => `<tr data-n="${r.n}" class="${r.n === selDistrict ? 'on' : ''}"><td>Yaoundé ${r.n}</td><td>${r.c}</td>
      <td>${Math.round(100 * r.c / Math.max(1, stats.located))}</td><td>${r.km ? (r.c / r.km).toFixed(2) : '—'}</td></tr>`).join('')
      : '<tr><td colspan="4" class="muted">Aucun permis localisé.</td></tr>') + '</tbody>');
  document.querySelectorAll('#an-table tbody tr[data-n]').forEach(tr => tr.onclick = () => {
    selDistrict = selDistrict === tr.dataset.n ? null : tr.dataset.n; refreshAnalysis();
  });
}

async function refreshAnalysis() {
  await loadDistricts();
  const stats = permitStats();
  renderAnalysisText(stats);
  renderYearChart(stats);
  renderDistrictMap(stats);
  $('an-missing').style.display = districtsGeo ? 'none' : 'block';
}

function setAnalysis(open) {
  if (!analysisPanel) return;
  if (open) setDrawer(false);
  analysisPanel.classList.toggle('open', open);
  document.body.classList.toggle('analysis-open', open);
  document.querySelectorAll('[data-analysis-toggle]').forEach(b => b.classList.toggle('on', open));
  if (open) {
    districtLayer.addTo(map);
    refreshAnalysis().then(() => { if (districtsGeo && districtLayer.getLayers().length) map.fitBounds(districtLayer.getBounds(), { padding: [20, 20] }); });
  } else map.removeLayer(districtLayer);
  setTimeout(() => map.invalidateSize(), 320);
}
document.querySelectorAll('[data-analysis-toggle]').forEach(b => b.addEventListener('click', () => setAnalysis(!analysisOpen())));
on('analysis-close', 'click', () => setAnalysis(false));
on('an-year', 'change', (e) => { anYear = e.target.value; anMonth = 'all'; refreshAnalysis(); });
on('an-month', 'change', (e) => { anMonth = e.target.value; refreshAnalysis(); });
document.querySelectorAll('#an-date button').forEach(b => b.onclick = () => {
  anDateBasis = b.dataset.d;
  document.querySelectorAll('#an-date button').forEach(x => x.classList.toggle('on', x === b));
  refreshAnalysis();
});
document.querySelectorAll('#an-metric button').forEach(b => b.onclick = () => {
  anMetric = b.dataset.m;
  document.querySelectorAll('#an-metric button').forEach(x => x.classList.toggle('on', x === b));
  refreshAnalysis();
});
on('an-reset', 'click', () => { selDistrict = null; anYear = 'all'; anMonth = 'all'; refreshAnalysis(); });

// District boundaries as a normal map layer (always available, independent of the analysis)
const districtBoundsLayer = L.geoJSON(null, {
  style: { color: '#7c2d12', weight: 2.5, opacity: .9, fill: false, dashArray: '8 5' },
  onEachFeature: (f, l) => {
    const p = f.properties || {};
    l.bindPopup(infoPopup(`<h4 style="margin:0 0 5px;color:#7c2d12;">${p.nom || 'Yaoundé ' + (p.__n || '?')}</h4>`,
      [['Superficie', p.__km2 ? ` ${p.__km2.toFixed(2)} km²` : ' N/A']]));
    l.bindTooltip(p.nom || `Yaoundé ${p.__n || '?'}`, { permanent: true, direction: 'center', className: 'dist-name' });
  }
});
layersCtl.addOverlay(districtBoundsLayer, 'Arrondissements (Yaoundé)');
districtBoundsLayer.addTo(map);
loadDistricts().then(gj => { if (gj) districtBoundsLayer.addData(gj); });

// ---------- 14. Start ----------
setTab(false);
loadBuildingPermit();
