// ================= MBANI WebGIS - app.js =================
//  1. Helpers            2. Projections          3. Zoning rules
//  4. Geometry           5. Map, basemaps & overlays
//  6. Permit layers      7. Data loading         8. Table & map rendering
//  9. Details modal     10. Search & tabs       11. Live GPS navigation
// 12. Drawer (register panel) & UI   13. Analysis (permits by district & year)   14. Print / PDF   15. Start
//  1b. Session & login (citizen / staff)   9c. Mayor's decision   13b. Year comparison & satellite   16. Administration

// ---------- 1. Helpers ----------
const $ = (id) => document.getElementById(id);
const on = (id, ev, fn) => { const el = $(id); if (el) el.addEventListener(ev, fn); };
const setHTML = (id, html) => { const el = $(id); if (el) el.innerHTML = html; };
const na = (x) => (x === undefined || x === null || x === '' ? 'N/A' : x);

// ---------- 1a. Which server? (flexible) ----------
// The page looks for an UP-TO-DATE server by itself, in this order:
//   1. an address forced with ?api=https://… in the page link (remembered in this browser; ?api=auto forgets it)
//   2. the server that sent this page (when index.html is served by server.js itself)
//   3. the server on this computer / this network (port 5000)
//   4. the online server on Render
// "Up to date" = it answers /api/version with version 27 or more. An old server is used only if no
// up-to-date server answers, with a warning.
const MIN_SERVER_VERSION = 27;
const RENDER_URL = 'https://mbani.onrender.com';
let API_BASE = (() => {                                   // first guess, replaced by pickServer() at start
  const h = location.hostname;
  if (h === 'localhost' || h === '127.0.0.1' || location.protocol === 'file:') return 'http://localhost:5000';
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return `http://${h}:5000`;
  return RENDER_URL;
})();
let SERVER_INFO = { base: API_BASE, version: null, old: false };
function serverCandidates() {
  const out = [], add = (u) => { u = String(u || '').trim().replace(/\/+$/, ''); if (/^https?:\/\//.test(u) && !out.includes(u)) out.push(u); };
  const forced = new URLSearchParams(location.search).get('api');
  try {
    if (forced === 'auto') localStorage.removeItem('mbani_api');
    else if (forced) localStorage.setItem('mbani_api', forced);
    add(forced && forced !== 'auto' ? forced : localStorage.getItem('mbani_api'));
  } catch (e) { if (forced && forced !== 'auto') add(forced); }
  if (/^https?:$/.test(location.protocol)) add(location.origin);
  const h = location.hostname;
  if (location.protocol === 'file:' || h === 'localhost' || h === '127.0.0.1') add('http://localhost:5000');
  else if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) add(`http://${h}:5000`);
  add(RENDER_URL);
  return out;
}
async function probeServer(base, ms) {
  const ctrl = new AbortController(), t = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(`${base}/api/version`, { signal: ctrl.signal, cache: 'no-store' });
    if (r.ok) { const j = await r.json().catch(() => ({})); return { up: true, version: +j.version || 0, info: j }; }
    // no /api/version: an old server.js (it still answers other routes)
    const r2 = await fetch(`${base}/api/arrondissements`, { signal: ctrl.signal, cache: 'no-store' }).catch(() => null);
    return { up: !!(r2 && r2.ok), version: 0 };
  } catch (e) { return { up: false, version: 0 }; }
  finally { clearTimeout(t); }
}
async function pickServer() {
  const list = serverCandidates();
  let fallback = null;
  for (const base of list) {
    const remote = base === RENDER_URL;
    if (remote) setDataStatus('⏳ Connexion au serveur en ligne… (Render peut mettre jusqu\'à une minute à se réveiller)');
    const p = await probeServer(base, remote ? 70000 : 3000);
    if (p.up && p.version >= MIN_SERVER_VERSION) {
      API_BASE = base; SERVER_INFO = { base, version: p.version, old: false, info: p.info, skipped: fallback && fallback.base };
      if (fallback) console.warn(`MBANI: ${fallback.base} runs an old server.js; using ${base} instead.`);
      return SERVER_INFO;
    }
    if (p.up && !fallback) fallback = { base, version: p.version };
  }
  if (fallback) { API_BASE = fallback.base; SERVER_INFO = { base: fallback.base, version: fallback.version, old: true }; }
  else SERVER_INFO = { base: API_BASE, version: null, old: false, none: true };
  return SERVER_INFO;
}

// ---------- 1b. Session: who is connected ----------
// The server gives a signed token after login. It is kept only for this browser tab (sessionStorage),
// so closing the tab signs out. Every request to our API carries it automatically.
//   admin / agent (staff): every permit · citoyen: only his own file(s)
const AUTH = (() => { try { return JSON.parse(sessionStorage.getItem('mbani_auth')) || {}; } catch (e) { return {}; } })();
const isStaffUser = () => AUTH.role === 'admin' || AUTH.role === 'agent';
const isAdmin = () => AUTH.role === 'admin';
const ROLE_LABEL = { admin: 'Administrateur', agent: 'Agent', citoyen: 'Mon dossier' };
const _fetch = window.fetch.bind(window);
window.fetch = (url, opts = {}) => {
  const ours = typeof url === 'string' && url.startsWith(API_BASE + '/api/');
  if (ours && AUTH.token) opts = { ...opts, headers: { ...(opts.headers || {}), Authorization: 'Bearer ' + AUTH.token } };
  return _fetch(url, opts).then(res => {
    if (ours && res.status === 401 && AUTH.token && !url.includes('/api/auth/')) sessionExpired();
    return res;
  });
};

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
// Cameroon lies on two UTM zones: 32N (west of 12°E, Yaoundé) and 33N (east of 12°E). Plans may use either.
proj4.defs('EPSG:32633', '+proj=utm +zone=33 +datum=WGS84 +units=m +no_defs');
const toWGS33 = (x, y) => proj4('EPSG:32633', 'EPSG:4326', [x, y]);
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

// Graphic scale in two divisions (black / white), e.g. 0 — 2.5 — 5 km
const metresPerPixel = () => 40075016.686 * Math.cos(map.getCenter().lat * Math.PI / 180) / Math.pow(2, map.getZoom() + 8);
const ScaleBar = L.Control.extend({
  options: { position: 'bottomright', maxWidth: 120 },
  onAdd(m) {
    this._div = L.DomUtil.create('div', 'scale-bar');
    m.on('zoomend moveend resize', this._update, this);
    this._update();
    return this._div;
  },
  _update() {
    const maxW = document.body.classList.contains('printing') ? 180 : this.options.maxWidth;
    const mpp = metresPerPixel(), maxHalf = mpp * maxW / 2;
    const p = Math.pow(10, Math.floor(Math.log10(maxHalf)));
    const half = [5, 2.5, 2, 1].map(k => k * p).find(v => v <= maxHalf) || p;   // length of one division
    const w = Math.round(half / mpp);                                            // in pixels
    const km = half * 2 >= 1000, f = (v) => (km ? +(v / 1000).toFixed(2) : Math.round(v)).toLocaleString('fr-FR');
    this._div.innerHTML =
      `<div class="sb-labels" style="width:${2 * w}px"><span style="left:0">0</span><span style="left:${w}px">${f(half)}</span>` +
      `<span style="left:${2 * w}px">${f(2 * half)}&nbsp;${km ? 'km' : 'm'}</span></div>` +
      `<div class="sb-bar"><i style="width:${w}px"></i><i style="width:${w}px"></i></div>`;
  }
});
new ScaleBar().addTo(map);

// Scale ratio (e.g. 1:25 000), true on screen at 96 dpi and on the printed page at 100 %
function niceScale(d) { const p = Math.pow(10, Math.floor(Math.log10(d)) - 1); return Math.round(d / p) * p; }
const ScaleRatio = L.Control.extend({
  options: { position: 'bottomright' },
  onAdd(m) {
    this._div = L.DomUtil.create('div', 'scale-ratio');
    m.on('zoomend moveend resize', this._update, this);
    this._update();
    return this._div;
  },
  _update() {
    this._div.textContent = 'Échelle 1:' + niceScale(metresPerPixel() * 96 / 0.0254).toLocaleString('fr-FR');
  }
});
new ScaleRatio().addTo(map);

// North arrow (top-right corner); its width in pixels can be changed (screen default 46 px)
const NORTH_SIZES = { S: 36, M: 56, L: 80, XL: 110 };
const NORTH_SCREEN = 34;                                   // small on screen, the print size comes from the dialog
const NorthArrow = L.Control.extend({
  options: { position: 'topright' },
  onAdd() {
    this._div = L.DomUtil.create('div', 'north-arrow');
    this._div.title = 'Nord';
    this.setSize(NORTH_SCREEN);
    return this._div;
  },
  setSize(w) {
    const h = Math.round(w * 1.3);
    this._div.innerHTML = `<svg viewBox="0 0 40 52" width="${w}" height="${h}"><polygon points="20,4 30,40 20,33 10,40" fill="#0f172a"/><polygon points="20,4 20,33 10,40" fill="#fff" stroke="#0f172a" stroke-width="1.2"/><text x="20" y="51" text-anchor="middle" font-size="11" font-weight="700" fill="#0f172a">N</text></svg>`;
  }
});
const northArrow = new NorthArrow().addTo(map);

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
let activeBase = { name: 'Google Satellite', layer: baseLayers['Google Satellite'] };
map.on('baselayerchange', (e) => { activeBase = { name: e.name, layer: e.layer }; });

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

// Right side: only the north arrow and the layers button stay visible; every other tool is in the ⋮ menu
const ToolRail = L.Control.extend({
  options: { position: 'topright' },
  onAdd() {
    const el = document.querySelector('.fabs');
    L.DomEvent.disableClickPropagation(el);
    L.DomEvent.disableScrollPropagation(el);
    return el;
  }
});
new ToolRail().addTo(map);
(function toolsMenu() {
  const el = document.querySelector('.fabs'), btn = $('tools-toggle');
  const close = () => { el.classList.remove('open'); btn.setAttribute('aria-expanded', 'false'); };
  btn.addEventListener('click', () => { const o = el.classList.toggle('open'); btn.setAttribute('aria-expanded', String(o)); });
  el.querySelectorAll('.tools-menu button').forEach(b => b.addEventListener('click', () => { if (!b.hasAttribute('data-keep')) close(); }));
  document.addEventListener('click', (e) => { if (!el.contains(e.target)) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  $('fab-zin').addEventListener('click', () => map.zoomIn());
  $('fab-zout').addEventListener('click', () => map.zoomOut());
})();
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
  setHTML('coord-display', `<b>UTM 32N</b> X ${Math.round(x).toLocaleString('fr-FR')} E · Y ${Math.round(y).toLocaleString('fr-FR')} N`);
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
    // administrator / agent: the whole register with personal data · everybody else: the PUBLIC list
    // (names shown, but no NUI / CNI / phone / land title); typing the owner's NUI in Détails unlocks his lines
    let res = await fetch(`${API_BASE}/api/${isStaffUser() ? 'building-permit' : 'public/permits'}`, { signal: ctrl.signal });
    // Old server.js (before v25) has no public list: use its register so the map still works,
    // and say that the server must be updated (the personal details stay locked in the page).
    let oldServer = false;
    if (res.status === 404 && !isStaffUser()) {
      oldServer = true;
      res = await fetch(`${API_BASE}/api/building-permit`, { signal: ctrl.signal });
    }
    if (!res.ok) throw new Error(res.status === 404 ? 'HTTP 404 — le serveur n\'est pas à jour : remplacez server.js et redémarrez / redéployez'
      : res.status === 401 ? 'HTTP 401 — server.js et app.js ne sont pas de la même version' : `HTTP ${res.status}`);
    globalPermitData = await res.json();
    if (oldServer) {
      globalPermitData.forEach(r => { r._public = true; });
      console.warn('MBANI: server.js is older than app.js (no /api/public/permits). Update server.js and redeploy.');
    }
    if (AUTH.role === 'citoyen') await mergeOwnRows();
    setDataStatus('🗺️ Matching each parcel to its arrondissement on the map…');
    await enrichWithSpatialArrondissement(globalPermitData);
    renderTableAndMap(globalPermitData);
    if (oldServer) setDataStatus(`⚠️ ${globalPermitData.length} permis chargés, mais le serveur n'est pas à jour (ancien server.js) : remplacez-le et redéployez.`, 'error');
    else setDataStatus(isStaffUser() ? `✅ ${globalPermitData.length} record(s) loaded.`
      : `✅ ${globalPermitData.length} permis de construire.`, 'ok');
    if (analysisOpen()) refreshAnalysis();
    if (!oldServer) setTimeout(() => setDataStatus(''), 4000);
    refreshOverlays();
  } catch (err) {
    console.error('Error fetching data:', err);
    tableMessage('Failed to load data from the server.', 'red');
    setDataStatus('❌ Could not reach the server (' + err.message + '). If it is the Render server, wait a minute and refresh.', 'error');
  } finally { clearTimeout(timer); }
}

// The owner's own lines in full (after he typed his NUI / CNI / land title), merged into the public list.
// The same objects are updated, so the map layers and the table keep pointing to them.
async function mergeOwnRows() {
  try {
    const res = await fetch(`${API_BASE}/api/citoyen/permits`);
    if (!res.ok) return;
    const full = await res.json();
    full.forEach(f => {
      const r = globalPermitData.find(x => x.permis_id === f.permis_id);
      if (r) { Object.assign(r, f); delete r._public; } else globalPermitData.push(f);
    });
  } catch (e) {}
}

// ---------- 8. Table & map rendering ----------
// Arrondissement Filter Function (uses the map arrondissement through detectArrondissement)
function applyArrondissementFilter() {
  const selectedZone = $('arrondissementFilter').value;
  const filteredData = globalPermitData.filter(r => {
    if (selectedZone === 'all') return true;
    const detected = detectArrondissement(r);
    return selectedZone === 'Default' ? !detected : detected === selectedZone;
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
  if (b) { b.classList.toggle('active', showingAll); b.innerHTML = showingAll ? '<span>❌</span>Effacer les entités' : '<span>🌐</span>Afficher toutes les entités'; }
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
    <strong>Permit:</strong> ${na(r.numero_permis)}<br><strong>Propriétaire:</strong> ${esc(holderOf(r))}${DOCS.counts[r.permis_id] ? ` · 📎 ${DOCS.counts[r.permis_id]}` : ''}<br>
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
    row.dataset.idx = idx;
    row.innerHTML = `
      <td><strong>${na(r.numero_permis)}</strong></td>
      <td>${esc(holderOf(r))}${docBadge(r)}</td>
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
  ['👤 2. Demandeur / mandataire (seulement s\'il est différent du propriétaire)', false, [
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

// Fields that are personal (hidden in the public list until the owner's NUI is typed)
const PERSONAL_KEYS = new Set(['proprietaire_nui', 'proprietaire_telephone', 'proprietaire_email', 'proprietaire_adresse', 'proprietaire_sexe',
  'proprietaire_cni', 'proprietaire_nationalite', 'terrain_proprietaire_nui', 'terrain_proprietaire_telephone',
  'nui', 'telephone', 'email', 'adresse', 'sexe', 'cni', 'titre_foncier', 'num_tit_foncier_mere', 'num_tit_foncier_mère', 'co_owners', 'prop_cert_no', 'prop_cert_date', 'qualite_demandeur', 'title_rec_no']);
const lockedItem = (label) => `<div class="details-item"><span>${label}</span>🔒 protégé</div>`;
function lockPanelHTML(index) {
  return `<div class="lock-box">
    <p><b>🔒 Informations personnelles protégées.</b> Le NUI, la CNI, le téléphone, l'adresse et le titre foncier du propriétaire,
      ainsi que les documents scannés, s'affichent seulement avec le NUI du propriétaire (ou pour l'administrateur).</p>
    <div class="lock-row">
      <label>NUI du propriétaire <small>(ou N° de CNI / N° du titre foncier)</small><input id="unlock-id" autocomplete="off" spellcheck="false"
        onkeydown="if (event.key === 'Enter') unlockPermit(${index})"></label>
      <button class="doc-btn doc-btn-main" type="button" onclick="unlockPermit(${index})">🔓 Voir les informations</button>
    </div>
    <div id="unlock-msg" class="doc-status"></div>
    <p class="doc-muted">Chaque essai est enregistré. 8 essais faux bloquent la vérification pendant 15 minutes.</p>
  </div>`;
}
async function unlockPermit(index) {
  const r = globalPermitData[index], id = ($('unlock-id').value || '').trim(), msg = $('unlock-msg');
  if (id.length < 5) { msg.innerHTML = '<span style="color:#b91c1c;">❌ Saisissez le NUI (ou la CNI / le titre foncier) du propriétaire.</span>'; return; }
  msg.innerHTML = '⏳ Vérification…';
  try {
    const res = await _fetch(`${API_BASE}/api/auth/citoyen`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ numero_permis: r.numero_permis, identifiant: id }) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(res.status === 401 ? 'Ce NUI ne correspond pas au propriétaire de ce permis.' : (j.error || 'erreur ' + res.status));
    Object.assign(AUTH, { token: j.token, role: 'citoyen', name: j.name });
    try { sessionStorage.setItem('mbani_auth', JSON.stringify(AUTH)); } catch (e) {}
    applyRole();
    await mergeOwnRows();
    renderPermitRowsBadges();
    loadDocCounts().then(renderPermitRowsBadges); loadDossiers();
    showDetails(index);
  } catch (e) { msg.innerHTML = `<span style="color:#b91c1c;">❌ ${esc(e.message)}</span>`; }
}

function showDetails(index) {
  const r = globalPermitData[index];
  if (!r) return;
  const locked = !!r._public;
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
    (r.permis_id ? section('⚖️ Décision du Maire', `<div style="grid-column:span 2;">${decisionPanelHTML(r)}</div>`, true) : '') +
    (r.code_personnel ? section('🔑 Code personnel du propriétaire (accès en ligne à son dossier)', `
      <div class="details-item" style="grid-column:span 2;"><span>Code à remettre à ${esc(holderOf(r))}</span>
        <b style="font-size:20px;letter-spacing:2px;font-family:monospace;">${esc(r.code_personnel)}</b>
        <div class="doc-muted" style="margin-top:4px;">Avec ce code (ou son N° de permis + NUI / CNI / titre foncier), le propriétaire voit seulement ses propres dossiers. Ne le communiquez qu'au propriétaire.</div></div>`, false) : '') +
    (locked ? section('🔒 Informations personnelles et documents', `<div style="grid-column:span 2;">${lockPanelHTML(index)}</div>`, true)
      : section('📎 Documents scannés du permis (archive)', `<div id="doc-box" style="grid-column:span 2;">${docPanelHTML(permitTarget(r))}</div>`, true)) +
    SECTIONS.filter(([title]) => !title.startsWith('👤') || applicantDiffers(r))
      .map(([title, open, fields]) => section(title, fields.map(([l, k, u]) => locked && PERSONAL_KEYS.has(k) ? lockedItem(l) : detailItem(l, r[k], u)).join(''), open)).join('');
  $('detail-modal').style.display = 'flex';
  closeDossiers();
  if (!locked) loadDocuments(permitTarget(r)); else setTimeout(() => $('unlock-id') && $('unlock-id').focus(), 50);
}
function closeModal() { $('detail-modal').style.display = 'none'; }
on('detail-modal', 'click', (e) => { if (e.target === $('detail-modal')) closeModal(); });


// ---------- 9b. Archive of scanned documents ----------
// Every permit can keep its scanned papers (signed permit, arrêté, plans, CU, land title, CNI…).
// Files are stored in the database (table document_scan) through the server.
const DOCS = { counts: {}, types: ['Permis de construire signé', 'Arrêté', 'Plans du projet', "Certificat d'urbanisme", 'Titre foncier', 'CNI du propriétaire', 'Quittance / reçu', 'Rapport de visite', 'Autre'],
  maxBytes: 3 * 1024 * 1024, keyRequired: false, current: null };
const ss = { get: (k) => { try { return sessionStorage.getItem(k) || ''; } catch (e) { return ''; } }, set: (k, v) => { try { sessionStorage.setItem(k, v); } catch (e) {} } };
const fmtSize = (n) => n > 1048576 ? (n / 1048576).toFixed(1) + ' Mo' : Math.max(1, Math.round(n / 1024)) + ' Ko';
// links and thumbnails cannot send a header, so the token goes in the address (valid a few hours only)
const docUrl = (d, dl) => `${API_BASE}/api/documents/${d.doc_id}?t=${encodeURIComponent(AUTH.token || '')}${dl ? '&download=1' : ''}`;
const docBadge = (r) => DOCS.counts[r.permis_id] ? ` <span class="doc-badge" title="${DOCS.counts[r.permis_id]} document(s) scanné(s)">📎 ${DOCS.counts[r.permis_id]}</span>` : '';
// The applicant section is shown only when the applicant is someone other than the propriétaire
const applicantDiffers = (r) => !!r.name && String(r.name).trim().toLowerCase() !== String(holderOf(r)).trim().toLowerCase();

async function loadDocConfig() {
  try {
    const c = await (await fetch(`${API_BASE}/api/documents/config`)).json();
    if (Array.isArray(c.types)) DOCS.types = c.types;
    if (c.maxBytes) DOCS.maxBytes = c.maxBytes;
  } catch (e) {}
}
async function loadDocCounts() {
  try { const r = await fetch(`${API_BASE}/api/documents/counts`); if (r.ok) DOCS.counts = await r.json(); } catch (e) {}
}

// Documents belong to a permit or to a file of the register: target = { base, permisId?, label, name }
const permitTarget = (r) => r.permis_id ? { base: `/api/permits/${r.permis_id}`, permisId: r.permis_id, label: `du permis ${r.numero_permis || ''}`, name: holderOf(r) } : null;
const dossierTarget = (d) => ({ base: `/api/dossiers/${d.dossier_id}`, dossierId: d.dossier_id, label: `du dossier ${d.numero_dossier || ''}`, name: d.proprietaire_nom });
function docPanelHTML(t, canAdd = isStaffUser()) {
  if (!t) return '<p style="color:#64748b;">Ce permis n\'a pas d\'identifiant dans la base : impossible d\'y attacher des documents.</p>';
  const list = '<div id="doc-list" class="doc-list"><p class="doc-muted">Chargement des documents…</p></div>';
  if (!canAdd) return list;                        // citizens only look at their documents
  return `
    ${list}
    <div class="doc-form">
      <div class="doc-form-title">Ajouter un document scanné au dossier de <b>${esc(t.name || '')}</b></div>
      <div class="doc-row">
        <label>Type de document<select id="doc-type">${DOCS.types.map(t => `<option>${esc(t)}</option>`).join('')}</select></label>
        <label>Agent (nom)<input id="doc-author" maxlength="100" placeholder="ex. MBANI S." value="${esc(ss.get('mbani_agent') || AUTH.name || '')}"></label>
      </div>
      <label class="doc-wide">Commentaire (facultatif)<input id="doc-comment" maxlength="300" placeholder="ex. arrêté signé par le Maire, page 1/2"></label>
      <div class="doc-actions">
        <label class="doc-btn doc-btn-main">📷 Scanner avec la caméra<input id="doc-camera" type="file" accept="image/*" capture="environment" hidden></label>
        <label class="doc-btn">📁 Choisir un fichier (PDF / image)<input id="doc-file" type="file" accept="application/pdf,image/jpeg,image/png,image/webp,image/tiff" multiple hidden></label>
        <span id="doc-drop" class="doc-drop">ou glisser-déposer ici</span>
      </div>
      <label class="doc-check"><input id="doc-color" type="checkbox"> Garder la couleur (plus lourd ; utile pour les plans en couleur)</label>
      <div class="doc-muted" style="font-size:11px;">Les photos sont allégées automatiquement (≈ 150–300 Ko par page). PDF : ${fmtSize(DOCS.maxBytes)} maximum — scannez en 150 dpi, noir et blanc.</div>
      <div id="doc-status" class="doc-status"></div>
    </div>`;
}

async function loadDocuments(t) {
  DOCS.current = t;
  if (!t) return;
  ['doc-camera', 'doc-file'].forEach(id => on(id, 'change', (e) => { uploadFiles([...e.target.files]); e.target.value = ''; }));
  const drop = $('doc-box');
  if (drop) {
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('drag'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
    drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('drag'); uploadFiles([...e.dataTransfer.files]); });
  }
  await refreshDocList();
}

async function refreshDocList() {
  const t = DOCS.current, box = $('doc-list');
  if (!t || !box) return;
  try {
    const res = await fetch(`${API_BASE}${t.base}/documents`);
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.status);
    const { documents = [] } = await res.json();
    if (t.permisId) DOCS.counts[t.permisId] = documents.length;
    if (!documents.length) { box.innerHTML = `<p class="doc-muted">${isStaffUser() ? 'Aucun document scanné pour ce dossier. Ajoutez le permis signé, l\'arrêté, les plans…' : 'Aucun document numérisé n\'est encore disponible pour ce dossier.'}</p>`; return; }
    box.innerHTML = documents.map(d => {
      const img = d.mime_type.startsWith('image/') && d.mime_type !== 'image/tiff';
      return `<div class="doc-card">
        <a href="${docUrl(d)}" target="_blank" rel="noopener" class="doc-thumb" title="Ouvrir">${img ? `<img src="${docUrl(d)}" loading="lazy" alt="">` : `<span>${d.mime_type === 'application/pdf' ? 'PDF' : 'DOC'}</span>`}</a>
        <div class="doc-info"><b>${esc(d.type_document)}</b><small>${esc(d.nom_fichier)} · ${fmtSize(d.taille_octets)}</small>
          <small>${new Date(d.date_scan).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}${d.auteur ? ' · ' + esc(d.auteur) : ''}</small>
          ${d.commentaire ? `<small><em>${esc(d.commentaire)}</em></small>` : ''}
          <span class="doc-links"><a href="${docUrl(d)}" target="_blank" rel="noopener">👁️ Voir</a> <a href="${docUrl(d, true)}">⬇️ Télécharger</a>
          ${isAdmin() ? `<a href="#" onclick="deleteDocument(${d.doc_id}); return false;" style="color:#b91c1c;" title="Supprimer (administrateur)">🗑️</a>` : ''}</span></div></div>`;
    }).join('');
  } catch (e) {
    box.innerHTML = `<p class="doc-muted" style="color:#b91c1c;">Archive indisponible (${esc(e.message)}). Vérifiez que le serveur est à jour (v24).</p>`;
  }
}

// Scans are made light before they are sent, so the database does not fill up:
// - longest side reduced to 1600 px (still readable when zoomed, like a 150 dpi A4 scan)
// - black & white by default: grey levels with the paper pushed to pure white, which compresses very well
// - JPEG quality lowered step by step until the page is under DOCS.target (300 Ko)
// A typical A4 page then weighs 150–300 Ko instead of 3–5 Mo straight from the phone.
DOCS.target = 300 * 1024;
const loadImg = (file) => new Promise((ok, ko) => { const img = new Image(), url = URL.createObjectURL(file);
  img.onload = () => { URL.revokeObjectURL(url); ok(img); }; img.onerror = () => { URL.revokeObjectURL(url); ko(new Error('image illisible')); }; img.src = url; });
const toJpeg = (c, q) => new Promise(res => c.toBlob(res, 'image/jpeg', q));
async function compressImage(file, color) {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return file;        // PDF / TIFF are sent as they are
  const img = await loadImg(file);
  let side = 1600, last = null;
  for (let pass = 0; pass < 3; pass++, side = Math.round(side * 0.8)) {
    const k = Math.min(1, side / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(img, 0, 0, c.width, c.height);
    if (!color) {                                                     // grey levels + white paper + darker ink
      const d = g.getImageData(0, 0, c.width, c.height), p = d.data;
      for (let i = 0; i < p.length; i += 4) {
        let v = 0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2];
        v = Math.max(0, Math.min(255, (v - 40) * 255 / 170));        // levels 40–210 -> 0–255
        p[i] = p[i + 1] = p[i + 2] = v;
      }
      g.putImageData(d, 0, 0);
    }
    for (const q of [0.7, 0.6, 0.5, 0.42]) {
      const b = await toJpeg(c, q);
      if (b) last = b;
      if (b && b.size <= DOCS.target) return new File([b], file.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' });
    }
  }
  // very detailed page: keep the lightest version obtained
  return last && last.size < file.size ? new File([last], file.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' }) : file;
}
const toBase64 = (file) => new Promise((ok, ko) => { const fr = new FileReader(); fr.onload = () => ok(String(fr.result).split(',')[1]); fr.onerror = ko; fr.readAsDataURL(file); });

async function uploadFiles(files) {
  const t = DOCS.current, st = $('doc-status');
  if (!t || !files.length) return;
  const author = ($('doc-author') || {}).value || '';
  ss.set('mbani_agent', author);
  let ok = 0, saved = 0, sent = 0;
  for (const [i, f0] of files.entries()) {
    st.innerHTML = `⏳ Envoi ${i + 1}/${files.length} : ${esc(f0.name)}…`;
    try {
      const f = await compressImage(f0, ($('doc-color') || {}).checked);
      if (f.size > DOCS.maxBytes) throw new Error(`trop lourd (${fmtSize(f.size)}, maximum ${fmtSize(DOCS.maxBytes)}). Pour un PDF, scannez en 150 dpi, noir et blanc.`);
      saved += Math.max(0, f0.size - f.size); sent += f.size;
      const res = await fetch(`${API_BASE}${t.base}/documents`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type_document: $('doc-type').value, nom_fichier: f.name, mime_type: f.type || 'application/octet-stream',
          data_base64: await toBase64(f), commentaire: $('doc-comment').value.trim() || null, auteur: author.trim() || null })
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || 'erreur ' + res.status);
      ok++;
    } catch (e) { st.innerHTML = `<span style="color:#b91c1c;">❌ ${esc(f0.name)} : ${esc(e.message)}</span>`; await refreshDocList(); return; }
  }
  st.innerHTML = `<span style="color:#15803d;">✅ ${ok} document(s) archivé(s) ${esc(t.label)} — ${fmtSize(sent)} enregistrés${saved > 50 * 1024 ? ` (${fmtSize(saved)} économisés par la compression)` : ''}.</span>`;
  $('doc-comment').value = '';
  await refreshDocList();
  renderPermitRowsBadges();
  if (t.dossierId) { const d = DOS.list.find(x => x.dossier_id === t.dossierId); if (d) d.nb_docs = (d.nb_docs || 0) + ok; }
}
async function deleteDocument(docId) {
  if (!confirmDelete(docId)) return;
  const res = await fetch(`${API_BASE}/api/documents/${docId}`, { method: 'DELETE' });
  const j = await res.json().catch(() => ({}));
  $('doc-status').innerHTML = res.ok ? '🗑️ Document supprimé.' : `<span style="color:#b91c1c;">❌ ${esc(j.error || res.status)}</span>`;
  await refreshDocList(); renderPermitRowsBadges();
}
// Two clicks to delete (no browser dialog): the first click arms the button for 4 s
const confirmDelete = (id) => { if (DOCS.armed === id) { DOCS.armed = null; return true; } DOCS.armed = id; $('doc-status').innerHTML = '⚠️ Cliquez encore sur 🗑️ pour confirmer la suppression.'; setTimeout(() => { if (DOCS.armed === id) DOCS.armed = null; }, 4000); return false; };
// Refresh the decision and 📎 badges of the register rows without rebuilding the map
function renderPermitRowsBadges() {
  document.querySelectorAll('#permit-table-body tr[data-idx]').forEach(tr => {
    const r = globalPermitData[+tr.dataset.idx]; if (!r) return;
    tr.children[1].innerHTML = esc(holderOf(r)) + docBadge(r);
  });
}


// ---------- 9c. Mayor's decision on each file ----------
// En attente (stand-by), Accordé (accepted) or Refusé (rejected). Shown to everybody (the owner
// sees where his file stands); only an administrator can change it.
const DECISIONS = ['En attente', 'Accordé', 'Refusé'];
const DECISION_STYLE = { 'Accordé': ['#166534', '#dcfce7', '✔'], 'En attente': ['#92400e', '#fef3c7', '⏳'], 'Refusé': ['#991b1b', '#fee2e2', '✖'] };
const decisionOf = (r) => (r._dossier ? r.decision : 'Accordé');   // permits = authorised files
const decisionBadge = (r) => { const d = decisionOf(r), [c, bg, ic] = DECISION_STYLE[d]; return `<span class="dec-badge" style="color:${c};background:${bg}">${ic} ${d}</span>`; };
const isoDay = (v) => { const d = fullDate(v); return d ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` : ''; };
// Full date from a DATE / timestamp sent by the server (read in local time, see parseDay)
function fullDate(v) {
  if (!v) return null;
  const s = String(v), m = s.match(/((?:19|20)\d{2})-(\d{1,2})-(\d{1,2})/);
  const d = s.includes('T') ? new Date(s) : m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
  return d && !isNaN(d) ? d : null;
}
const daysBetween = (a, b) => (a && b ? Math.round((b - a) / 864e5) : null);

// Permit details: the permit was authorised; when it came through the register, its dates and file number
function decisionPanelHTML(r) {
  const d = DOS.list.find(x => x.permis_id === r.permis_id);
  const dep = fullDate(r.date_depot || (d && d.date_depot)), dec = fullDate(r.issue_date || (d && d.date_decision));
  const wait = daysBetween(dep, dec);
  return `<div class="dec-view">
      <div>${decisionBadge({})} <small class="doc-muted">permis délivré</small></div>
      <div><span>Dépôt du dossier</span>${dep ? fmtDay(dep) : 'N/A'}</div>
      <div><span>Date de délivrance</span>${dec ? fmtDay(dec) : 'N/A'}</div>
      <div><span>Délai de traitement</span>${wait !== null && wait >= 0 ? wait + ' jour(s)' : '—'}</div>
      ${d ? `<div class="dec-motif"><span>Dossier d'origine</span>${esc(d.numero_dossier || '')}${isStaffUser() ? ` · <a href="#" onclick="openDossiers(${d.dossier_id}); return false;">ouvrir le dossier</a>` : ''}</div>` : ''}
    </div>`;
}

// ---------- 9d. Register of files received (separate from the authorised permits) ----------
// Every file deposited at the town hall is written here (⏳ En attente). The Mayor's decision:
//   ✖ Refusé  -> the file stays in this register, with its reason
//   ✔ Accordé -> the server writes the permit automatically into the main tables of Supabase
// Staff see the whole register (and a map layer); a citizen sees only his own files.
const DOS = { list: [], loaded: false, f: { statut: 'En attente', annee: 'all', arr: 'all', q: '' }, cur: null, layer: L.layerGroup() };
layersCtl.addOverlay(DOS.layer, 'Dossiers déposés (en attente / refusés)');
const DOS_COLOR = { 'En attente': '#d97706', 'Refusé': '#b91c1c' };
const dosBadge = (d) => decisionBadge({ _dossier: true, decision: d.decision });
// Location of a file: projected coordinates (UTM 32N) first, geographic in brackets
const locText = (lat, lng) => { try { const [x, y] = toUTM(lng, lat); return `📍 UTM 32N : X ${x.toFixed(2)} m E · Y ${y.toFixed(2)} m N <small>(${lat.toFixed(6)}, ${lng.toFixed(6)})</small>`; } catch (e) { return `📍 ${lat.toFixed(6)}, ${lng.toFixed(6)}`; } };
const safeUTM = (lng, lat) => { try { return ' · UTM ' + fmtUTM(lng, lat); } catch (e) { return ''; } };
const waitDays = (d) => daysBetween(fullDate(d.date_depot), d.decision === 'En attente' ? new Date() : fullDate(d.date_decision));

async function loadDossiers() {
  try {
    const res = await fetch(`${API_BASE}/api/${isStaffUser() ? 'dossiers' : 'citoyen/dossiers'}`);
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.status);
    const j = await res.json();
    DOS.list = Array.isArray(j) ? j : (j.dossiers || []);
    DOS.loaded = true;
  } catch (e) { DOS.list = []; DOS.error = e.message; }
  renderDossierLayer(); updateDossierCount();
  if (AUTH.role === 'citoyen') renderMyDossiers();
  if (analysisOpen()) refreshAnalysis();
}
function updateDossierCount() {
  const n = DOS.list.filter(d => d.decision === 'En attente').length;
  document.querySelectorAll('.dos-count').forEach(el => { el.textContent = n; el.style.display = n ? '' : 'none'; });
}
// Map: files with a location, orange = stand-by, red = refused (authorised files are the permits themselves)
function renderDossierLayer() {
  DOS.layer.clearLayers();
  if (!isStaffUser()) return;
  DOS.list.filter(d => d.parcelle_geojson && DOS_COLOR[d.decision]).forEach(d => {
    plotRings(d.parcelle_geojson).forEach(r => L.polygon(r.map(([lng, lat]) => [lat, lng]), { color: DOS_COLOR[d.decision], weight: 2, dashArray: '5 4', fillOpacity: .12, interactive: false }).addTo(DOS.layer));
  });
  DOS.list.filter(d => d.lat && d.lng && DOS_COLOR[d.decision]).forEach(d => {
    L.circleMarker([+d.lat, +d.lng], { radius: 7, color: '#fff', weight: 2, fillColor: DOS_COLOR[d.decision], fillOpacity: .95 })
      .bindPopup(`<div style="font-size:13px;"><b>Dossier ${esc(d.numero_dossier || '')}</b><br>${dosBadge(d)}<br>${esc(d.proprietaire_nom)}<br>
        Déposé le ${fmtDay(fullDate(d.date_depot))}${d.decision === 'En attente' ? ` · ${waitDays(d)} j d'attente` : ''}<br>
        <a href="#" onclick="openDossiers(${d.dossier_id}); return false;">Ouvrir le dossier</a></div>`)
      .addTo(DOS.layer);
  });
  if (DOS.layer.getLayers().length && !map.hasLayer(DOS.layer)) DOS.layer.addTo(map);
}

// ---- window: list ----
function openDossiers(id) {
  closeModal();
  $('dossiers-dialog').classList.add('open');
  if (id === 'new' || id) openDossier(id); else renderDossierList();
}
function closeDossiers() {
  const dlg = $('dossiers-dialog');
  if (!dlg || !dlg.classList.contains('open')) return;
  dlg.classList.remove('open', 'picking'); setHTML('dos-body', ''); DOS.cur = null;
  const b = $('dos-back'); if (b) b.remove();
  DOS.plot.clearLayers();
}
function dossierRows() {
  const f = DOS.f, q = normTxt(f.q);
  return DOS.list.filter(d => (f.statut === 'all' || d.decision === f.statut)
    && (f.annee === 'all' || String((fullDate(d.date_depot) || {}).getFullYear?.()) === f.annee)
    && (f.arr === 'all' || detectArrondissement({ arrondissement: d.arrondissement }) === f.arr)
    && (!q || normTxt([d.numero_dossier, d.proprietaire_nom, d.quartier, d.lieu_dit, d.titre_foncier, d.cni, d.nui, d.numero_permis].join(' ')).includes(q)));
}
function renderDossierList() {
  DOS.cur = null;
  const yrs = [...new Set(DOS.list.map(d => (fullDate(d.date_depot) || {}).getFullYear?.()).filter(Boolean))].sort((a, b) => b - a);
  const cnt = (k) => DOS.list.filter(d => d.decision === k).length;
  const rows = dossierRows(), f = DOS.f;
  setHTML('dos-body', `
    <div class="cv-head"><h3>📥 Registre des dossiers déposés</h3><button class="btn-details" type="button" onclick="closeDossiers()">✕</button></div>
    <p class="doc-muted" style="margin:-4px 0 10px;">Dossiers reçus à l'Hôtel de Ville, séparés des permis accordés. Un dossier accordé passe automatiquement dans la base des permis (Supabase).</p>
    <div class="dos-chips">
      ${[['En attente', '⏳ En attente'], ['Refusé', '✖ Refusés'], ['Accordé', '✔ Accordés'], ['all', 'Tous']].map(([k, l]) =>
        `<button type="button" class="${f.statut === k ? 'on' : ''}" onclick="DOS.f.statut='${k}'; renderDossierList()">${l} <b>${k === 'all' ? DOS.list.length : cnt(k)}</b></button>`).join('')}
    </div>
    <div class="dos-tools">
      <input id="dos-q" type="search" placeholder="N° de dossier, nom, quartier, titre foncier, CNI…" value="${esc(f.q)}">
      <select id="dos-annee"><option value="all">Toutes les années</option>${yrs.map(y => `<option${String(y) === f.annee ? ' selected' : ''}>${y}</option>`).join('')}</select>
      <select id="dos-arr"><option value="all">Tous les arrondissements</option>${[1, 2, 3, 4, 5, 6, 7].map(n => `<option value="${n}"${String(n) === f.arr ? ' selected' : ''}>Yaoundé ${n}</option>`).join('')}</select>
      <button class="doc-btn doc-btn-main" type="button" onclick="openDossier('new')">➕ Nouveau dossier</button>
    </div>
    ${DOS.error && !DOS.loaded ? `<p style="color:#b91c1c;">❌ Registre indisponible : ${esc(DOS.error)}</p>` : ''}
    <div class="table-scroll dos-scroll"><table class="an-table dos-table">
      <thead><tr><th>N° dossier</th><th>Dépôt</th><th>Propriétaire</th><th>Localisation</th><th>Projet</th><th>Statut</th><th>📎</th></tr></thead>
      <tbody>${rows.map(d => `<tr onclick="openDossier(${d.dossier_id})">
        <td><b>${esc(d.numero_dossier || '')}</b></td><td>${fmtDay(fullDate(d.date_depot))}</td><td>${esc(d.proprietaire_nom)}</td>
        <td>${esc(d.arrondissement || '—')}${d.quartier ? '<br><small class="doc-muted">' + esc(d.quartier) + '</small>' : ''}${d.lat ? ' 📍' : ''}</td>
        <td>${esc([d.nature_travaux, d.usage_bati].filter(Boolean).join(' · ') || '—')}</td>
        <td>${dosBadge(d)}<br><small class="doc-muted">${d.decision === 'En attente' ? `depuis ${waitDays(d)} j` : d.decision === 'Accordé' ? 'permis ' + esc(d.numero_permis || '') : fmtDay(fullDate(d.date_decision))}</small></td>
        <td>${d.nb_docs || ''}</td></tr>`).join('') || `<tr><td colspan="7" class="muted">Aucun dossier pour ce choix.</td></tr>`}</tbody>
    </table></div>
    <p class="doc-muted">${rows.length} dossier(s) affiché(s).</p>`);
  const qi = $('dos-q');
  qi.oninput = () => { DOS.f.q = qi.value; const p = qi.selectionStart; renderDossierList(); const n = $('dos-q'); n.focus(); n.setSelectionRange(p, p); };
  $('dos-annee').onchange = (e) => { DOS.f.annee = e.target.value; renderDossierList(); };
  $('dos-arr').onchange = (e) => { DOS.f.arr = e.target.value; renderDossierList(); };
}

// ---- window: one file (form, location, documents, decision) ----
const DOS_FORM = [
  ['Dossier', [['numero_dossier', 'N° de dossier (vide = automatique)'], ['date_depot', 'Date de dépôt', 'date']]],
  ['Propriétaire', [['proprietaire_nom', 'Nom complet *'], ['telephone', 'Téléphone'], ['cni', 'N° CNI'], ['nui', 'NUI'], ['email', 'E-mail'], ['adresse', 'Adresse']]],
  ['Terrain', [['arrondissement', 'Arrondissement', 'arr'], ['quartier', 'Quartier'], ['lieu_dit', 'Lieu-dit'], ['titre_foncier', 'N° titre foncier'], ['superficie_m2', 'Superficie (m²)', 'number']]],
  ['Projet', [['nature_travaux', 'Nature des travaux', 'nature'], ['usage_bati', 'Usage'], ['nombre_niveaux', 'Niveaux (ex. R+2)'], ['cout_estime', 'Coût estimé'], ['architecte', 'Architecte']]]
];
const NATURES = ['Construction neuve', 'Extension', 'Surélévation', 'Réhabilitation', 'Clôture', 'Démolition / reconstruction'];
function fieldHTML([k, label, type], d, ro) {
  const v = d[k] ?? '', dis = ro ? ' disabled' : '';
  if (type === 'arr') return `<label>${label}<select id="df-${k}"${dis}><option value="">—</option>${[1, 2, 3, 4, 5, 6, 7].map(n => `<option${v === 'Yaoundé ' + n ? ' selected' : ''}>Yaoundé ${n}</option>`).join('')}</select></label>`;
  if (type === 'nature') return `<label>${label}<input id="df-${k}" list="df-natures" value="${esc(v)}"${dis}></label>`;
  if (type === 'date') return `<label>${label}<input id="df-${k}" type="date" value="${isoDay(v) || (d.dossier_id ? '' : isoDay(new Date().toISOString()))}"${dis}></label>`;
  return `<label>${label}<input id="df-${k}"${type === 'number' ? ' type="number" min="0" step="any"' : ''} value="${esc(v)}"${dis}></label>`;
}
async function openDossier(id) {
  const isNew = id === 'new';
  let d = isNew ? { decision: 'En attente' } : DOS.list.find(x => x.dossier_id === id);
  if (!d) { renderDossierList(); return; }
  DOS.cur = { ...d };
  const staff = isStaffUser(), ro = !staff || d.decision === 'Accordé';
  setHTML('dos-body', `
    <div class="cv-head">
      ${staff ? '<button class="btn-details" type="button" onclick="renderDossierList()">← Registre</button>' : ''}
      <h3>${isNew ? '➕ Nouveau dossier' : `Dossier ${esc(d.numero_dossier || '')}`} ${isNew ? '' : dosBadge(d)}</h3>
      <button class="btn-details" type="button" onclick="closeDossiers()">✕</button></div>
    ${isNew ? '' : `<div class="dec-view">
      <div><span>Dépôt</span>${fmtDay(fullDate(d.date_depot))}</div>
      <div><span>${d.decision === 'En attente' ? 'En attente depuis' : 'Délai de décision'}</span>${waitDays(d) ?? '—'} jour(s)</div>
      <div><span>Décision</span>${d.date_decision ? fmtDay(fullDate(d.date_decision)) : '—'}</div>
      ${d.decision === 'Accordé' ? `<div><span>Permis de construire</span><b>${esc(d.numero_permis || '')}</b>${staff ? ` · <a href="#" onclick="showPermitFromDossier(${d.permis_id}); return false;">voir le permis</a>` : ''}</div>` : ''}
      ${d.motif_decision ? `<div class="dec-motif"><span>${d.decision === 'Refusé' ? 'Motif du refus' : 'Observation'}</span>${esc(d.motif_decision)}</div>` : ''}
    </div>`}
    <div class="dos-form">
      ${DOS_FORM.map(([g, fs]) => `<fieldset><legend>${g}</legend>${fs.map(f => fieldHTML(f, d, ro)).join('')}</fieldset>`).join('')}
      <fieldset class="dos-geo"><legend>Localisation</legend>
        <div class="dos-loc"><span id="df-loc">${d.lat ? locText(+d.lat, +d.lng) : 'Pas encore placé sur la carte'}</span>
        ${ro ? '' : `<button class="btn-details" type="button" onclick="pickDossierPoint()">🗺️ Cliquer sur la carte</button>
          <button class="btn-details" type="button" onclick="gpsDossierPoint()">📡 Ma position GPS</button>`}
        ${d.lat ? `<button class="btn-details" type="button" onclick="zoomDossier()">🔎 Voir sur la carte</button>` : ''}</div>
        <div class="dos-bornes">
          <label>Coordonnées des bornes de la parcelle (une borne par ligne)
            <textarea id="df-coords" rows="6" spellcheck="false"${ro ? ' disabled' : ''} placeholder="X  Y en mètres (UTM 32N, ou 33N : converti automatiquement), une borne par ligne, ex. :&#10;776100.7  425449.9&#10;776125.3  425452.1&#10;776122.8  425430.6&#10;776098.4  425428.0&#10;&#10;ou latitude, longitude : 3.845485, 11.486030&#10;Plusieurs polygones : une ligne vide entre eux (le WKT de QGIS est accepté)">${esc(plotToText(d.parcelle_geojson))}</textarea></label>
          ${ro ? (d.parcelle_geojson ? '<button class="btn-details" type="button" onclick="traceDossierPlot(true, true)">📐 Voir la parcelle et son analyse</button>' : '')
               : '<button class="btn-details dos-trace" type="button" onclick="traceDossierPlot(true)">📐 Tracer la parcelle et analyser le site</button>'}
        </div>
        <div id="df-site" class="dos-site">${d.zone_code ? `<b>Zone enregistrée :</b> ${esc(d.zone_code)} – ${esc(d.zone_vocation || '')}` : ''}</div>
      </fieldset>
      ${staff ? `<label class="dos-wide">Observations internes<input id="df-observations" maxlength="500" value="${esc(d.observations || '')}"${ro ? ' disabled' : ''}></label>` : ''}
      <datalist id="df-natures">${NATURES.map(n => `<option>${n}</option>`).join('')}</datalist>
    </div>
    ${ro ? '' : `<div class="dos-actions"><button class="doc-btn doc-btn-main" type="button" onclick="saveDossier()">💾 ${isNew ? 'Enregistrer le dossier' : 'Enregistrer les modifications'}</button><span id="dos-status" class="doc-status"></span></div>`}
    ${!isNew && isAdmin() && d.decision !== 'Accordé' ? `
      <h4 class="sat-h">⚖️ Décision du Maire</h4>
      <div class="dos-decide">
        <div class="dec-form">
          <label>Date de la décision<input id="dd-date" type="date" value="${isoDay(new Date().toISOString())}"></label>
          <label class="dec-wide">Motif du refus / observation<input id="dd-motif" maxlength="500" value="${esc(d.decision === 'Refusé' ? d.motif_decision || '' : '')}" placeholder="ex. parcelle en zone inondable (pente < 5°)"></label>
        </div>
        <div class="dos-actions">
          ${d.decision !== 'En attente' ? '<button class="doc-btn" type="button" onclick="decideDossier(\'En attente\')">⏳ Remettre en attente</button>' : ''}
          <button class="doc-btn dos-refuse" type="button" onclick="decideDossier('Refusé')">✖ Refuser</button>
          <button class="doc-btn dos-accept" type="button" onclick="$('dd-accord').style.display=''">✔ Accorder le permis…</button>
        </div>
        <div id="dd-accord" class="dec-form dos-accord" style="display:none">
          <label>N° du permis de construire *<input id="dd-num" placeholder="ex. 245/PC/CUY/Y4/2026"></label>
          <label>N° de l'arrêté<input id="dd-arrete"></label>
          <button class="doc-btn doc-btn-main" type="button" onclick="accordDossier()">✔ Accorder et enregistrer dans Supabase</button>
          <p class="doc-muted dec-wide">Le propriétaire et le permis sont créés dans la base des permis (Supabase), puis copiés dans la base locale. Les documents scannés suivent le permis. Dessinez ensuite la parcelle dans QGIS.</p>
        </div>
        <div id="dd-status" class="doc-status"></div>
      </div>` : ''}
    ${isNew ? '' : `<h4 class="sat-h">📎 Documents scannés du dossier</h4><div id="doc-box">${docPanelHTML(dossierTarget(d), staff && d.decision !== 'Accordé')}</div>`}`);
  if (!isNew) loadDocuments(dossierTarget(d));
}
function readDossierForm() {
  const o = {};
  DOS_FORM.forEach(([, fs]) => fs.forEach(([k]) => { const el = $('df-' + k); if (el) o[k] = el.value.trim(); }));
  if ($('df-observations')) o.observations = $('df-observations').value.trim();
  o.lat = DOS.cur.lat ?? null; o.lng = DOS.cur.lng ?? null;
  if (DOS.cur.plotChanged) {
    o.parcelle = DOS.cur.parcelle || null;
    o.zone_code = DOS.cur.zone_code || null; o.zone_vocation = DOS.cur.zone_vocation || null;
  }
  return o;
}
async function saveDossier() {
  const st = $('dos-status'), body = readDossierForm(), isNew = !DOS.cur.dossier_id;
  if (!body.proprietaire_nom) { st.innerHTML = '<span style="color:#b91c1c;">❌ Le nom du propriétaire est obligatoire.</span>'; return; }
  // bornes typed (or changed) but not traced yet: trace and analyse them now, without leaving the form
  const txt = $('df-coords') ? $('df-coords').value.trim() : '';
  if (txt !== (DOS.cur.tracedText ?? plotToText(DOS.cur.parcelle_geojson))) {
    if (!txt) Object.assign(DOS.cur, { parcelle: null, zone_code: null, zone_vocation: null, plotChanged: true, tracedText: '' });
    else if (!(await traceDossierPlot(false))) { st.innerHTML = '<span style="color:#b91c1c;">❌ Corrigez les coordonnées des bornes (voir ci-dessus).</span>'; return; }
    Object.assign(body, readDossierForm());
  }
  st.innerHTML = '⏳ Enregistrement…';
  try {
    const d = await apiJSON(`/api/dossiers${isNew ? '' : '/' + DOS.cur.dossier_id}`, { method: isNew ? 'POST' : 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const i = DOS.list.findIndex(x => x.dossier_id === d.dossier_id);
    if (i >= 0) DOS.list[i] = d; else DOS.list.unshift(d);
    renderDossierLayer(); updateDossierCount();
    await openDossier(d.dossier_id);
    setHTML('dos-status', `<span style="color:#15803d;">✅ Dossier ${esc(d.numero_dossier || '')} enregistré${isNew ? ' — vous pouvez maintenant ajouter les documents scannés' : ''}.</span>`);
  } catch (e) { st.innerHTML = `<span style="color:#b91c1c;">❌ ${esc(e.message)}</span>`; }
}
async function decideDossier(decision) {
  const st = $('dd-status'), motif = $('dd-motif').value.trim();
  if (decision === 'Refusé' && !motif) { st.innerHTML = '<span style="color:#b91c1c;">❌ Indiquez le motif du refus.</span>'; $('dd-motif').focus(); return; }
  st.innerHTML = '⏳ Enregistrement…';
  try {
    const d = await apiJSON(`/api/dossiers/${DOS.cur.dossier_id}/decision`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision, motif: motif || null, date_decision: $('dd-date').value || null }) });
    DOS.list[DOS.list.findIndex(x => x.dossier_id === d.dossier_id)] = d;
    renderDossierLayer(); updateDossierCount(); if (analysisOpen()) refreshAnalysis();
    await openDossier(d.dossier_id);
    setHTML('dd-status', `<span style="color:#15803d;">✅ Dossier ${decision === 'Refusé' ? 'refusé' : 'remis en attente'}.</span>`);
  } catch (e) { st.innerHTML = `<span style="color:#b91c1c;">❌ ${esc(e.message)}</span>`; }
}
async function accordDossier() {
  const st = $('dd-status'), num = $('dd-num').value.trim();
  if (!num) { st.innerHTML = '<span style="color:#b91c1c;">❌ Le N° du permis est obligatoire.</span>'; $('dd-num').focus(); return; }
  st.innerHTML = '⏳ Création du permis dans Supabase…';
  try {
    const j = await apiJSON(`/api/dossiers/${DOS.cur.dossier_id}/accorder`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ numero_permis: num, arrete_number: $('dd-arrete').value.trim() || null, date_decision: $('dd-date').value || null, observation: $('dd-motif').value.trim() || null }) });
    DOS.list[DOS.list.findIndex(x => x.dossier_id === j.dossier.dossier_id)] = j.dossier;
    renderDossierLayer(); updateDossierCount();
    await openDossier(j.dossier.dossier_id);
    setHTML('dd-status', '');
    $('dos-body').insertAdjacentHTML('afterbegin', `<div class="dos-ok">✅ Permis <b>${esc(num)}</b> accordé et enregistré dans Supabase${j.saved_local ? ' et dans la base locale' : ''}. Il apparaît maintenant dans le registre des permis.</div>`);
    loadBuildingPermit();                                  // the new permit joins the register
  } catch (e) { st.innerHTML = `<span style="color:#b91c1c;">❌ ${esc(e.message)}</span>`; }
}
function showPermitFromDossier(permisId) {
  const i = globalPermitData.findIndex(r => r.permis_id === permisId);
  if (i >= 0) showDetails(i);
}
// Location of the file: one click on the map, or the GPS of the phone on the site
function setDossierPoint(lat, lng) {
  Object.assign(DOS.cur, { lat, lng });
  setHTML('df-loc', `${locText(lat, lng)} <em>(cliquez sur Enregistrer)</em>`);
}
function pickDossierPoint() {
  const dlg = $('dossiers-dialog');
  dlg.classList.add('picking');
  document.body.classList.add('picking-point');
  setDataStatus('📍 Cliquez sur la carte à l\'emplacement de la parcelle (Échap pour annuler).');
  const done = (e) => {
    document.removeEventListener('keydown', esc1);
    dlg.classList.remove('picking'); document.body.classList.remove('picking-point'); setDataStatus('');
    if (e && e.latlng) setDossierPoint(e.latlng.lat, e.latlng.lng);
  };
  const esc1 = (k) => { if (k.key === 'Escape') { map.off('click', done); done(null); } };
  document.addEventListener('keydown', esc1);
  map.once('click', done);
}
function gpsDossierPoint() {
  if (!navigator.geolocation) return setHTML('df-loc', 'GPS non disponible sur cet appareil.');
  setHTML('df-loc', '⏳ Recherche de la position GPS…');
  navigator.geolocation.getCurrentPosition(p => setDossierPoint(p.coords.latitude, p.coords.longitude),
    () => setHTML('df-loc', '❌ Position GPS refusée ou introuvable (le GPS ne fonctionne que sur la page https://).'), { enableHighAccuracy: true, timeout: 15000 });
}
function zoomDossier() {
  const d = DOS.cur; if (!d || !d.lat) return;
  closeDossiers(); map.setView([+d.lat, +d.lng], 18);
  if (!map.hasLayer(DOS.layer)) DOS.layer.addTo(map);
}

// ---- Plot of the file from the corner coordinates (bornes) of the survey plan ----
// One corner per line: "X Y" in UTM 32N (e.g. 776100.7 425449.9) or "lat, lng" (e.g. 3.845485, 11.486030).
// A point number in front ("B1 776100.7 425449.9") is ignored; decimal commas are accepted.
// Several polygons: leave an empty line between them, or repeat the first corner to close a polygon
// (the next corners start a new one). WKT copied from QGIS (POLYGON / MULTIPOLYGON ((( ... ))) ) is accepted too.
// the plots are in the Communauté urbaine de Yaoundé (wide box): this also detects "Y X" typed instead of "X Y"
const inCameroon = (lat, lng) => lat > 3.3 && lat < 4.4 && lng > 11 && lng < 12;
function readBorne(text) {
  const n = (text.match(/-?\d+(?:[.,]\d+)?/g) || []).map(v => +v.replace(',', '.'));
  if (n.length < 2) return null;
  const [a, b] = n.slice(-2);
  if (isUTM(a, b)) {
    // projected metres: UTM 32N first (X Y, then Y X), then UTM 33N, converted to 32N for display
    for (const [x, y] of [[a, b], [b, a]]) { const [lng, lat] = toWGS(x, y); if (inCameroon(lat, lng)) return { ll: [lng, lat], xy: [x, y], sys: '32N' }; }
    for (const [x, y] of [[a, b], [b, a]]) { const [lng, lat] = toWGS33(x, y); if (inCameroon(lat, lng)) return { ll: [lng, lat], xy: toUTM(lng, lat), sys: '33N' }; }
    return null;
  }
  const ll = inCameroon(a, b) ? [b, a] : inCameroon(b, a) ? [a, b] : null;
  return ll && { ll, xy: toUTM(ll[0], ll[1]), sys: 'lat/lng' };
}
function parseBornes(txt) {
  const s = String(txt || '');
  const chunks = /[()]/.test(s)
    ? s.replace(/[A-Za-z]+/g, ' ').replace(/\)\s*,\s*\(/g, '|').replace(/[()]/g, ' ').split('|').map(c => c.split(/,(?=\s*-?\d+(?:\.\d+)?\s+-?\d)|\r?\n/))
    : s.split(/\r?\n\s*\r?\n/).map(c => c.split(/\r?\n/));
  const rings = [], bad = [];
  let cur = [];
  const close = () => { if (cur.length) rings.push(cur); cur = []; };
  chunks.forEach(chunk => {
    chunk.forEach(line => {
      if (!line.trim()) return;
      const p = readBorne(line);
      if (!p) return bad.push(line.trim().replace(/,$/, ''));
      // the first corner of the polygon repeated: the polygon is closed
      if (cur.length >= 3 && Math.abs(cur[0].ll[0] - p.ll[0]) < 1e-9 && Math.abs(cur[0].ll[1] - p.ll[1]) < 1e-9) return close();
      cur.push(p);
    });
    close();
  });
  return { rings, bad };
}
// Stored plot (GeoJSON Polygon / MultiPolygon) -> rings of [lng, lat] (outer rings, without the closing corner)
function plotRings(gj) {
  try {
    const g = typeof gj === 'string' ? JSON.parse(gj) : gj;
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
    return polys.map(p => p[0].slice(0, -1)).filter(r => r.length >= 3);
  } catch (e) { return []; }
}
const ringsWithXY = (rings) => rings.map(r => r.map(ll => ({ ll, xy: toUTM(ll[0], ll[1]) })));
function plotToText(gj) {
  return gj ? ringsWithXY(plotRings(gj)).map(r => r.map(p => `${p.xy[0].toFixed(4)}  ${p.xy[1].toFixed(4)}`).join('\n')).join('\n\n') : '';
}
const arrLabel = (s) => { const m = String(s || '').match(/[1-7]/); return m ? 'Yaoundé ' + m[0] : null; };
const fmtXY = (v) => (+v).toFixed(4);                // coordinates written as on the survey plan
const fmtM = (v) => (+v).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 4 }).replace(/ | /g, ' ');

// Projected coordinates of the corners (WGS 84 / UTM 32N), per polygon, with the centre of the plot
function utmTableHTML(rings) {
  let k = 0;
  const all = rings.flat(), cx = all.reduce((t, p) => t + p.xy[0], 0) / all.length, cy = all.reduce((t, p) => t + p.xy[1], 0) / all.length;
  return `<details class="site-xy" open><summary>📍 Coordonnées projetées · UTM 32N (EPSG:32632)</summary>
    <table><thead><tr><th>Borne</th><th>X (m E)</th><th>Y (m N)</th></tr></thead><tbody>
    ${rings.map((r, i) => `${rings.length > 1 ? `<tr class="xy-poly"><td colspan="3">Polygone ${i + 1} · ${fmtM(ringArea(r.map(p => p.ll)))} m²</td></tr>` : ''}
      ${r.map(p => `<tr><td>B${++k}</td><td>${fmtXY(p.xy[0])}</td><td>${fmtXY(p.xy[1])}</td></tr>`).join('')}`).join('')}
    </tbody></table>
    <div class="xy-centre">Centre : X ${fmtXY(cx)} m E · Y ${fmtXY(cy)} m N</div></details>`;
}

// Result of the site analysis (same diagnostic as the parcels of the permits)
function siteHTML(a, area, rings) {
  const z = a.zone, f = (v) => (v === null || v === undefined || v === '' ? 'N/A' : esc(v)), n = rings.flat().length;
  return `<div class="site-status" style="background:${a.status_color}">${esc(a.constructibility_status)}</div>
    <div><b>🏛️ Arrondissement :</b> ${f(arrLabel(a.arrondissement) || a.arrondissement)}</div>
    <div><b>🏡 Quartier :</b> ${f(a.quartier)}${a.commune ? ` <small>(${esc(a.commune)})</small>` : ''}</div>
    <div><b>🗺️ Zone ${z ? esc(z.source) : ''} :</b> ${z ? `${f(z.code)} – ${f(z.vocation)}${z.part !== null && z.part < 99.5 ? ` <small>(${z.part} % de la parcelle)</small>` : ''}` : 'aucune'}</div>
    ${z ? `<div><b>📏 Règles :</b> CES ${f(z.ces)} · COS ${f(z.cos)} · H max ${f(z.hauteur_max)} m</div>` : ''}
    ${a.zones.filter(x => x.source === (z && z.source)).length > 1 ? `<div class="site-warn">⚠️ La parcelle est à cheval sur plusieurs zones : ${a.zones.filter(x => x.source === z.source).map(x => `${esc(x.code)} – ${esc(x.vocation || '')} (${x.part ?? '?'} %)`).join(' · ')}</div>` : ''}
    <div><b>📐 Superficie calculée :</b> ${fmtM(area)} m² · ${n} bornes${rings.length > 1 ? ` · ${rings.length} polygones` : ''}</div>
    ${utmTableHTML(rings)}`;
}

DOS.plot = L.featureGroup();
function drawDossierPlot(rings, popup) {
  DOS.plot.clearLayers();
  let k = 0;
  rings.forEach(r => {
    const ll = r.map(p => [p.ll[1], p.ll[0]]);
    L.polygon(ll, { color: '#f59e0b', weight: 3, fillColor: '#fde047', fillOpacity: .25 }).bindPopup(popup, { maxWidth: 340 }).addTo(DOS.plot);
    r.forEach((p, i) => { const name = 'B' + (++k);
      L.circleMarker(ll[i], { radius: 5, color: '#fff', weight: 2, fillColor: '#b45309', fillOpacity: 1 })
        .bindTooltip(name, { permanent: true, direction: 'top', className: 'borne-tip', offset: [0, -4] })
        .bindPopup(`<b>Borne ${name}</b><br>X : ${fmtXY(p.xy[0])} m E<br>Y : ${fmtXY(p.xy[1])} m N<br><small>UTM 32N (EPSG:32632)</small>`)
        .addTo(DOS.plot); });
  });
  if (!map.hasLayer(DOS.plot)) DOS.plot.addTo(map);
}
// Hide the file window and fly to the plot; a button brings the form back
function goToDossierPlot() {
  const dlg = $('dossiers-dialog');
  dlg.classList.add('picking');
  let back = $('dos-back');
  if (!back) {
    back = document.createElement('button');
    back.id = 'dos-back'; back.type = 'button'; back.textContent = '↩ Retour au dossier';
    back.onclick = backToDossier;
    document.body.appendChild(back);
  }
  map.fitBounds(DOS.plot.getBounds(), { padding: [60, 60], maxZoom: 19 });
  setTimeout(() => { const pg = DOS.plot.getLayers().find(l => l instanceof L.Polygon); if (pg) pg.openPopup(); }, 450);
}
function backToDossier() {
  const b = $('dos-back'); if (b) b.remove();
  map.closePopup();
  $('dossiers-dialog').classList.remove('picking');
}
function setPlotPopup(html) {
  const pop = `<div class="site-pop"><b>Parcelle du dossier ${esc(DOS.cur.numero_dossier || '(nouveau)')}</b>${html.replace(/<div class="doc-muted">.*?<\/div>/, '')}
    <a href="#" onclick="backToDossier(); return false;">↩ Retour au dossier</a></div>`;
  DOS.plot.getLayers().filter(l => l instanceof L.Polygon).forEach(pg => pg.setPopupContent(pop));
}

// Reads the bornes, draws the plot, fills the location fields and analyses the site.
// go = also fly to the site on the map; view = read-only (stored plot). Returns true when the bornes are valid.
async function traceDossierPlot(go, view) {
  const box = $('df-site'), bad = (m) => { box.innerHTML = `<span style="color:#b91c1c;">❌ ${m}</span>`; return false; };
  const { rings, bad: lines } = view ? { rings: ringsWithXY(plotRings(DOS.cur.parcelle_geojson)), bad: [] } : parseBornes($('df-coords').value);
  if (lines.length) return bad(`Coordonnée(s) illisible(s) ou hors de Yaoundé : ${lines.slice(0, 4).map(l => `« ${esc(l)} »`).join(', ')}. Écrivez « X Y » (UTM 32N ou 33N, en mètres) ou « latitude, longitude ».`);
  if (!rings.length) return bad('Entrez au moins 3 bornes (une par ligne) pour former la parcelle.');
  const small = rings.findIndex(r => r.length < 3);
  if (small >= 0) return bad(`Le polygone ${small + 1} n'a que ${rings[small].length} borne(s) : il en faut au moins 3.`);
  const areas = rings.map(r => ringArea(r.map(p => p.ll)));
  if (areas.some(x => x < 1)) return bad('Les bornes ne forment pas une surface (points confondus ou alignés).');
  const area = areas.reduce((t, x) => t + x, 0), all = rings.flat();
  const lat = all.reduce((t, p) => t + p.ll[1], 0) / all.length, lng = all.reduce((t, p) => t + p.ll[0], 0) / all.length;
  const coords = rings.map(r => r.map(p => p.ll));
  if (!view) {
    Object.assign(DOS.cur, { parcelle: coords, plotChanged: true, tracedText: $('df-coords').value.trim() });
    setDossierPoint(lat, lng);
    const sup = $('df-superficie_m2');
    if (sup && !sup.value) sup.value = area.toFixed(2);
  }
  drawDossierPlot(rings, '⏳ Analyse du site…');
  if (go) goToDossierPlot();
  box.innerHTML = '⏳ Analyse du site (arrondissement, quartier, zone)…';
  let html;
  if (!isStaffUser()) {                                  // applicant: the plot and the zone recorded by the town hall
    box.innerHTML = html = `${DOS.cur.zone_code ? `<div><b>🗺️ Zone :</b> ${esc(DOS.cur.zone_code)} – ${esc(DOS.cur.zone_vocation || '')}</div>` : ''}<div><b>📐 Superficie :</b> ${fmtM(area)} m² · ${all.length} bornes</div>${utmTableHTML(rings)}`;
    setPlotPopup(html);
    return true;
  }
  try {
    const a = await apiJSON('/api/analyse/site', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ parcelle: coords }) });
    html = siteHTML(a, area, rings);
    const notes = [];
    if (!view) {
      Object.assign(DOS.cur, { zone_code: a.zone ? String(a.zone.code ?? '').slice(0, 30) : null, zone_vocation: a.zone ? String(a.zone.vocation ?? '').slice(0, 150) : null });
      const arr = arrLabel(a.arrondissement), selA = $('df-arrondissement'), selQ = $('df-quartier');
      if (arr && selA && selA.value !== arr) { if (selA.value) notes.push(`arrondissement corrigé : ${selA.value} → ${arr}`); selA.value = arr; }
      if (a.quartier && selQ && !selQ.value) selQ.value = a.quartier;
      if (notes.length) html += `<div class="site-warn">✏️ ${esc(notes.join(' · '))}</div>`;
      html += '<div class="doc-muted">Arrondissement, quartier et superficie remplis. Cliquez sur 💾 Enregistrer.</div>';
    }
  } catch (e) {
    html = `<span style="color:#b91c1c;">❌ Analyse impossible : ${esc(e.message)}</span><div>📐 Superficie calculée : ${fmtM(area)} m² · ${all.length} bornes</div>${utmTableHTML(rings)}`;
  }
  const sys = [...new Set(all.map(p => p.sys).filter(x => x && x !== '32N'))];
  if (sys.length) html = `<div class="site-warn">🔄 Bornes saisies en ${sys.map(x => x === '33N' ? 'UTM 33N' : 'latitude/longitude').join(' et ')} : converties automatiquement en UTM 32N (tableau ci-dessous).</div>` + html;
  box.innerHTML = html;
  setPlotPopup(html);
  return true;
}

// Citizen: his files in the register (stand-by, refused, accepted), in the register panel
function renderMyDossiers() {
  const box = $('my-dossiers'); if (!box) return;
  box.innerHTML = DOS.list.length ? `<h3 class="sat-h" style="margin:0 0 6px;">Mes dossiers déposés</h3>` + DOS.list.map(d => `
    <div class="my-dos" onclick="openDossiers(${d.dossier_id})">
      <div><b>${esc(d.numero_dossier || '')}</b> ${dosBadge(d)}</div>
      <small>Déposé le ${fmtDay(fullDate(d.date_depot))}${d.decision === 'En attente' ? ` · en attente depuis ${waitDays(d)} jour(s)` : d.date_decision ? ` · décision du ${fmtDay(fullDate(d.date_decision))}` : ''}</small>
      ${d.decision === 'Refusé' && d.motif_decision ? `<small>Motif : ${esc(d.motif_decision)}</small>` : ''}
      ${d.decision === 'Accordé' ? `<small>Permis N° ${esc(d.numero_permis || '')}</small>` : ''}
    </div>`).join('') : '';
}
document.querySelectorAll('[data-dossiers]').forEach(b => b.addEventListener('click', () => openDossiers()));
on('dossiers-dialog', 'click', (e) => { if (e.target === $('dossiers-dialog')) closeDossiers(); });

// ---------- 10. Search & tabs ----------
const SEARCH_FIELDS = ['decision_maire', 'proprietaire_nom', 'proprietaire', 'proprietaire_cni', 'proprietaire_nui', 'name', 'numero_permis', 'titre_foncier', 'num_tit_foncier_mere', 'title_rec_no', 'arrondissement', 'map_commune', 'map_quartier', 'nui', 'plot_no', 'cu_number'];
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
  document.querySelectorAll('.permit-count:not(.dos-count)').forEach(el => { el.textContent = n; el.style.display = n ? '' : 'none'; });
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
  if ($('welcome').classList.contains('open')) return;
  if ($('login').classList.contains('open')) return closeLogin();
  if (viewerOpen()) return openChartView(false);
  if ($('list-dialog').classList.contains('open')) return $('list-dialog').classList.remove('open');
  if ($('dossiers-dialog').classList.contains('open') && !$('dossiers-dialog').classList.contains('picking')) return closeDossiers();
  if ($('detail-modal').style.display === 'flex') closeModal(); else { setDrawer(false); setAnalysis(false); }
});

// ---------- 13. Analysis: permits by district and by year ----------
// The district of a permit is the one where its parcel lies on the map (map_commune),
// so the counts do not depend on the district typed in the file.
// District outlines: server route /api/arrondissements (table "Yaounde" in Supabase),
// or, as a fallback, data/arrondissements.geojson next to index.html.
const SEQ = ['#cce3fd', '#84b9f3', '#338ced', '#1b64be', '#0e3d7e'];   // one hue, light -> dark (magnitude)
const ZERO = '#efefef';                                               // district with no permit
let districtsGeo = null, districtsTried = false, selDistrict = null, anYear = 'all', anMonth = 'all', anMetric = 'count', anDateBasis = 'issue', anDecision = 'Accordé';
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
  const order = anDateBasis === 'input' ? [r.input_database_date, r.issue_date, r.commission_date]
    : anDateBasis === 'depot' ? [r.date_depot, r.input_database_date, r.issue_date]       // date the file entered the town hall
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
// Records analysed: the authorised permits + the files of the register still in stand-by or refused
// (an accepted file is counted once, through its permit)
function analysisRecords() {
  return globalPermitData.filter(r => r.permis_id).concat(DOS.list.filter(d => d.decision !== 'Accordé').map(d => ({
    _dossier: true, decision: d.decision, date_depot: d.date_depot, input_database_date: d.date_depot, issue_date: null,
    date_decision: d.date_decision, arrondissement: d.arrondissement, quartier: d.quartier })));
}
const recWord = () => (anDecision === 'Accordé' ? 'permis' : 'dossiers');
function permitStats() {
  const byD = {}, byY = {}, byM = {};
  let total = 0, located = 0;
  analysisRecords().forEach(r => {
    if (anDecision !== 'all' && decisionOf(r) !== anDecision) return;   // permits (accepted) / stand-by / refused files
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
const metricOf = (stats, n) => {
  if (anMetric === 'coverage') return coverage(SAT.byArr[n]);                  // % of satellite buildings with an accepted permit
  const c = stats.byD[n] || 0; return anMetric === 'density' ? (kmOf(n) ? c / kmOf(n) : 0) : c;
};
const fmt = (v) => anMetric === 'density' ? v.toFixed(2) : anMetric === 'coverage' ? pct(v) : String(Math.round(v));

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
    label: (i) => anMetric === 'coverage' ? `${(i * step).toFixed(1)} – ${((i + 1) * step).toFixed(1)}` : `${(i * step).toFixed(2)} – ${((i + 1) * step).toFixed(2)}` };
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
    l.bindTooltip(anMetric === 'coverage'
      ? `<b>Yaoundé ${n || '?'}</b><br>${pct(coverage(SAT.byArr[n]))} du bâti couvert`
      : `<b>Yaoundé ${n || '?'}</b><br>${c} permis${km ? ` · ${(c / km).toFixed(2)}/km²` : ''}`,
      { permanent: true, direction: 'center', className: 'dist-label' });
    l.on('click', () => { selDistrict = selDistrict === n ? null : n; refreshAnalysis(); });
  };
  districtLayer.addData(districtsGeo);

  // Map legend (class limits)
  const unit = anMetric === 'density' ? 'permis / km²' : anMetric === 'coverage' ? '% du bâti couvert par un permis' : 'permis';
  setHTML('an-legend', max ? Array.from({ length: cl.k }, (_, i) =>
    `<div class="lg"><span class="sw" style="background:${cl.colour(i)}"></span>${cl.label(i)} ${unit}</div>`).join('') +
    `<div class="lg"><span class="sw" style="background:${ZERO};border:1px solid #cbd5e1"></span>${anMetric === 'coverage' ? 'Pas de donnée satellite / 0 %' : 'Aucun permis'}</div>` : '<p class="muted">Aucune valeur à cartographier.</p>');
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
  const barsHTML = keys.length ? `<div class="bars${monthly ? ' months' : ''}">${keys.map(k => {
    const v = data[k] || 0, on = sel !== 'all' && String(k) === sel;
    const name = monthly && k !== 'n.d.' ? `${MONTHS_FULL[k - 1]} ${anYear}` : k;
    return `<button class="bar${on ? ' on' : ''}${sel !== 'all' && !on ? ' dim' : ''}${v ? '' : ' zero'}" data-k="${k}" title="${name} : ${v} permis">
      <span class="col" style="height:${(v / max) * 100}%"></span><span class="tip">${v}</span><span class="yr">${label(k)}</span></button>`;
  }).join('')}</div>` : '<p class="muted">Aucune date dans les permis.</p>';
  setHTML('an-chart', barsHTML);
  if (viewerOpen()) setHTML('cv-bars', barsHTML);
  document.querySelectorAll('#an-chart .bar, #cv-bars .bar').forEach(b => b.onclick = () => {
    const k = b.dataset.k;
    if (k === 'n.d.') return;
    if (monthly) anMonth = anMonth === k ? 'all' : k;          // click a month: filter on that month
    else { anYear = k; anMonth = 'all'; }                        // click a year: open its 12 months
    refreshAnalysis();
  });
  on('an-back', 'click', () => { anYear = 'all'; anMonth = 'all'; refreshAnalysis(); });
  if (viewerOpen()) {
    setHTML('cv-title', $('an-chart-title').childNodes[0].textContent.trim() + (monthly ? ' <button id="cv-back" class="linkbtn" type="button">← toutes les années</button>' : ''));
    on('cv-back', 'click', () => { anYear = 'all'; anMonth = 'all'; refreshAnalysis(); });
  }
}

// ---- Evolution: rise or fall of the permits, per year or per month of the chosen year ----
// One series in one hue (line + points), one axis starting at 0; variations shown with ▲ / ▼ and words.
const LINE = '#1b64be';
let chartType = 'bars';                                    // 'bars' or 'line', chosen by the user
try { chartType = localStorage.getItem('mbani-chart') === 'line' ? 'line' : 'bars'; } catch (e) {}
const viewerOpen = () => $('chart-view') && $('chart-view').classList.contains('open');
function trendSeries(stats) {
  if (anYear === 'all') {
    const years = Object.keys(stats.byY).filter(k => k !== 'n.d.').map(Number).sort((x, y) => x - y);
    if (!years.length) return { pts: [], unit: 'année' };
    const ks = Array.from({ length: years[years.length - 1] - years[0] + 1 }, (_, i) => years[0] + i);
    return { pts: ks.map(k => ({ k, label: String(k), name: String(k), v: stats.byY[k] || 0 })), unit: 'année' };
  }
  // months of the chosen year; for the current year, only the months already passed
  const now = new Date(), last = +anYear === now.getFullYear() ? now.getMonth() + 1 : 12;
  const cur = +anYear === now.getFullYear();
  return { pts: Array.from({ length: last }, (_, i) => ({ k: i + 1, label: MONTHS[i],
    name: `${MONTHS_FULL[i]} ${anYear}${cur && i + 1 === last ? ' (mois en cours)' : ''}`, v: stats.byM[i + 1] || 0 })), unit: 'mois' };
}
function chgHTML(d, base) {
  const cls = d > 0 ? 'up' : d < 0 ? 'down' : 'flat', ic = d > 0 ? '▲' : d < 0 ? '▼' : '▬';
  const pct = base > 0 ? ` (${d > 0 ? '+' : ''}${Math.round(100 * d / base)} %)` : d > 0 ? ' (nouveau)' : '';
  return `<span class="chg ${cls}">${ic} ${d > 0 ? '+' : ''}${d}${pct}</span>`;
}
function slopeOf(pts) {                                    // least-squares slope, permits per period
  const n = pts.length; if (n < 2) return 0;
  const mx = (n - 1) / 2, my = pts.reduce((s, p) => s + p.v, 0) / n;
  let num = 0, den = 0;
  pts.forEach((p, i) => { num += (i - mx) * (p.v - my); den += (i - mx) ** 2; });
  return num / den;
}
function trendSVG(pts, W = 360, H = 170) {
  const L0 = 30, R0 = 12, T0 = 18, B0 = 24, pw = W - L0 - R0, ph = H - T0 - B0;
  const vmax = Math.max(1, ...pts.map(p => p.v));
  const step = vmax <= 4 ? 1 : vmax <= 10 ? 2 : Math.ceil(vmax / 4 / 5) * 5;
  const top = Math.ceil(vmax / step) * step;
  const x = (i) => L0 + (pts.length === 1 ? pw / 2 : (i * pw) / (pts.length - 1));
  const y = (v) => T0 + ph - (v / top) * ph;
  let g = '';
  for (let v = 0; v <= top; v += step)
    g += `<line x1="${L0}" x2="${W - R0}" y1="${y(v)}" y2="${y(v)}" stroke="${v ? '#e2e8f0' : '#94a3b8'}" stroke-width="1"/>` +
         `<text x="${L0 - 6}" y="${y(v) + 4}" text-anchor="end" font-size="10" fill="#64748b">${v}</text>`;
  const every = Math.ceil(pts.length / 12);
  pts.forEach((p, i) => { if (i % every === 0 || i === pts.length - 1) g += `<text x="${x(i)}" y="${H - 6}" text-anchor="middle" font-size="10" fill="#64748b">${p.label}</text>`; });
  const path = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join('');
  const iMax = pts.reduce((b, p, i) => (p.v > pts[b].v ? i : b), 0), iLast = pts.length - 1;
  const dots = pts.map((p, i) => `<circle cx="${x(i)}" cy="${y(p.v)}" r="4.5" fill="${LINE}" stroke="#fff" stroke-width="2"/>`).join('');
  const lab = [...new Set([iMax, iLast])].map(i => `<text x="${x(i)}" y="${y(pts[i].v) - 9}" text-anchor="middle" font-size="11" font-weight="700" fill="#0f172a">${pts[i].v}</text>`).join('');
  const hit = pts.map((p, i) => `<rect class="hit" data-i="${i}" x="${x(i) - Math.max(10, pw / pts.length / 2)}" y="${T0}" width="${Math.max(20, pw / pts.length)}" height="${ph}" fill="transparent"/>`).join('');
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Évolution du nombre de permis">${g}` +
    (pts.length > 1 ? `<path d="${path}" fill="none" stroke="${LINE}" stroke-width="2" stroke-linejoin="round"/>` : '') +
    `${dots}${lab}${hit}</svg><div class="tt"></div>`;
}
function renderTrend(stats) {
  const where = selDistrict ? ` — Yaoundé ${selDistrict}` : ' — toute la ville';
  const { pts, unit } = trendSeries(stats);
  if (!pts.length) { ['an-trend-sum', 'an-trend', 'an-trend-table', 'cv-sum', 'cv-line', 'cv-table'].forEach(id => setHTML(id, '')); return; }
  // Summary: last period against the one before, then the general direction
  const n = pts.length, last = pts[n - 1], prev = pts[n - 2];
  let sum = '';
  if (n < 2) sum = `<div class="tline">Une seule ${unit} de données (${last.name} : <b>${last.v}</b> permis). La hausse ou la baisse apparaîtra dès qu'une deuxième ${unit} sera enregistrée.</div>`;
  else {
    const s = slopeOf(pts), mean = pts.reduce((t, p) => t + p.v, 0) / n;
    const dir = Math.abs(s) < Math.max(0.05 * mean, 0.05) ? ['flat', '▬ Stable'] : s > 0 ? ['up', '▲ En hausse'] : ['down', '▼ En baisse'];
    const sTxt = dir[0] === 'flat' ? 'pas de variation nette' : `${s > 0 ? '+' : ''}${s.toLocaleString('fr-FR', { maximumFractionDigits: 1 })} permis par ${unit} en moyenne`;
    sum = `<div class="tline"><span class="chg ${dir[0]}">${dir[1]}</span> sur ${pts[0].name} – ${last.name} : ${sTxt}.</div>` +
          `<div class="tline">${last.name} : <b>${last.v}</b> permis, ${chgHTML(last.v - prev.v, prev.v)} par rapport à ${prev.name}.</div>`;
  }
  setHTML('an-trend-sum', sum);
  setHTML('an-trend', trendSVG(pts));
  bindTrendHover($('an-trend'), pts, 360);
  if (viewerOpen()) {
    setHTML('cv-sum', sum);
    // wide chart in the viewer, sized to its window so the text keeps a normal size
    const w = Math.max(480, Math.min(940, $('cv-line').clientWidth || $('chart-view').querySelector('.cv-card').clientWidth - 44));
    setHTML('cv-line', trendSVG(pts, w, Math.round(w * 0.42)));
    bindTrendHover($('cv-line'), pts, w);
  }
  renderTrendTable(pts, unit);
}
// Hover: value and change of each point
function bindTrendHover(box, pts, W) {
  const tt = box.querySelector('.tt'), svg = box.querySelector('svg');
  if (!svg) return;
  box.querySelectorAll('.hit').forEach(r => {
    r.addEventListener('mouseenter', () => {
      const i = +r.dataset.i, p = pts[i], c = svg.querySelectorAll('circle')[i];
      const bb = svg.getBoundingClientRect(), k = bb.width / W;
      tt.innerHTML = `<b>${p.name}</b> : ${p.v} permis${i ? ' · ' + chgHTML(p.v - pts[i - 1].v, pts[i - 1].v).replace(/class="chg (\w+)"/, 'class="chg $1" style="color:#fff"') : ''}`;
      tt.style.left = (c.cx.baseVal.value * k) + 'px'; tt.style.top = (c.cy.baseVal.value * k) + 'px'; tt.style.display = 'block';
    });
    r.addEventListener('mouseleave', () => { tt.style.display = 'none'; });
  });
}
// Table of the changes, most recent first (the table view of the chart)
function renderTrendTable(pts, unit) {
  const html = `<thead><tr><th>${unit === 'année' ? 'Année' : 'Mois'}</th><th>Permis</th><th>Variation</th></tr></thead><tbody>` +
    pts.map((p, i) => ({ p, i })).reverse().map(({ p, i }) =>
      `<tr><td>${p.name}</td><td>${p.v}</td><td>${i ? chgHTML(p.v - pts[i - 1].v, pts[i - 1].v) : '<span class="muted">—</span>'}</td></tr>`).join('') + '</tbody>';
  setHTML('an-trend-table', html);
  if (viewerOpen()) setHTML('cv-table', html);
}
// The variations (summary ▲/▼ and table of changes) are optional: hidden by default
let showVar = false;
try { showVar = localStorage.getItem('mbani-var') === '1'; } catch (e) {}
function applyVar() {
  ['an-trend-sum', 'an-trend-table', 'cv-sum', 'cv-table'].forEach(id => { if ($(id)) $(id).style.display = showVar ? '' : 'none'; });
  document.querySelectorAll('.var-toggle').forEach(b => b.classList.toggle('on', showVar));
}
document.querySelectorAll('.var-toggle').forEach(b => b.addEventListener('click', () => {
  showVar = !showVar;
  try { localStorage.setItem('mbani-var', showVar ? '1' : '0'); } catch (e) {}
  applyVar();
}));
// Bars or line, in the panel and in the large viewer
function applyChartType() {
  applyVar();
  const bars = chartType === 'bars';
  ['an-chart', 'cv-bars'].forEach(id => { if ($(id)) $(id).style.display = bars ? '' : 'none'; });
  ['an-trend', 'cv-line'].forEach(id => { if ($(id)) $(id).style.display = bars ? 'none' : ''; });
  document.querySelectorAll('.chart-type button').forEach(b => b.classList.toggle('on', b.dataset.t === chartType));
}
function setChartType(t) {
  chartType = t;
  try { localStorage.setItem('mbani-chart', t); } catch (e) {}
  applyChartType();
  if (viewerOpen()) refreshAnalysis();                     // the line is drawn at the size of the viewer once visible
}
document.querySelectorAll('.chart-type button').forEach(b => b.addEventListener('click', () => setChartType(b.dataset.t)));
function openChartView(open) {
  $('chart-view').classList.toggle('open', open);
  if (open) { applyChartType(); refreshAnalysis(); }
}
on('an-chart-big', 'click', () => openChartView(true));
on('cv-close', 'click', () => openChartView(false));
on('chart-view', 'click', (e) => { if (e.target === $('chart-view')) openChartView(false); });

// Year selector, key figures and ranking table
function renderAnalysisText(stats) {
  const yrs = [...new Set(analysisRecords().map(permitYear).filter(Boolean))].sort();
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
    <div class="kpi"><b>${stats.total}</b><span>${recWord()}${anDecision === 'En attente' ? ' en attente' : anDecision === 'Refusé' ? ' refusés' : ''}${periodText()}</span></div>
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
  renderTrend(stats);
  applyChartType();
  renderCompare();
  renderSatellite();
  renderDistrictMap(stats);
  $('an-missing').style.display = districtsGeo ? 'none' : 'block';
  if (!SAT.data) loadSatellite().then(() => { if (analysisOpen()) { renderSatellite(); if (anMetric === 'coverage') renderDistrictMap(permitStats()); } });
}
document.querySelectorAll('#an-decision button').forEach(b => b.onclick = () => {
  anDecision = b.dataset.v;
  document.querySelectorAll('#an-decision button').forEach(x => x.classList.toggle('on', x === b));
  refreshAnalysis();
});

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
const BOUNDS_STYLE = { color: '#7c2d12', weight: 2.5, opacity: .9, fill: false, dashArray: '8 5' };
const districtBoundsLayer = L.geoJSON(null, {
  style: BOUNDS_STYLE,
  onEachFeature: (f, l) => {
    const p = f.properties || {};
    l.bindPopup(infoPopup(`<h4 style="margin:0 0 5px;color:#7c2d12;">${p.nom || 'Yaoundé ' + (p.__n || '?')}</h4>`,
      [['Superficie', p.__km2 ? ` ${p.__km2.toFixed(2)} km²` : ' N/A']]));
    l.bindTooltip(p.nom || `Yaoundé ${p.__n || '?'}`, { permanent: true, direction: 'center', className: 'dist-name' });
  }
});
layersCtl.addOverlay(districtBoundsLayer, 'Arrondissements (Yaoundé)');
districtBoundsLayer.addTo(map);
// loaded once the server is chosen (see Start)
const loadDistrictBounds = () => loadDistricts().then(gj => { if (gj) districtBoundsLayer.addData(gj); });


// ---------- 13b. Files of the year against last year, and buildings seen on satellite images ----------
// Files of a year = files DEPOSITED that year (date_depot, else date of entry). For each: accepted,
// stand-by, rejected, acceptance rate and mean time to decision. In the current year, last year is
// cut at the same day, so both periods have the same length.
function compareYears() {
  const now = new Date(), Y = anYear !== 'all' ? +anYear : now.getFullYear();
  const cur = Y === now.getFullYear() && anMonth === 'all';
  const cut = (d) => cur ? (d.getMonth() < now.getMonth() || (d.getMonth() === now.getMonth() && d.getDate() <= now.getDate())) : true;
  const blank = () => ({ dep: 0, 'Accordé': 0, 'En attente': 0, 'Refusé': 0, delays: [] });
  const out = { [Y]: blank(), [Y - 1]: blank() };
  analysisRecords().forEach(r => {
    if (selDistrict && detectArrondissement(r) !== selDistrict) return;
    const d = fullDate(r.date_depot) || fullDate(r.input_database_date) || fullDate(r.issue_date);
    if (!d || !out[d.getFullYear()]) return;
    if (anMonth !== 'all' && d.getMonth() + 1 !== +anMonth) return;
    if (!cut(d)) return;
    const o = out[d.getFullYear()], dec = decisionOf(r);
    o.dep++; o[dec]++;
    const dd = daysBetween(d, fullDate(r._dossier ? r.date_decision : r.issue_date));
    if (dec !== 'En attente' && dd !== null && dd >= 0) o.delays.push(dd);
  });
  return { Y, cur, out };
}
function renderCompare() {
  const { Y, cur, out } = compareYears(), a = out[Y - 1], b = out[Y];
  const rate = (o) => (o['Accordé'] + o['Refusé'] ? Math.round(100 * o['Accordé'] / (o['Accordé'] + o['Refusé'])) : null);
  const mean = (o) => (o.delays.length ? Math.round(o.delays.reduce((s, x) => s + x, 0) / o.delays.length) : null);
  const per = anMonth !== 'all' ? `${MONTHS_FULL[anMonth - 1]} ` : '';
  const where = selDistrict ? `Yaoundé ${selDistrict}` : 'toute la ville';
  setHTML('an-compare-title', `📥 Dossiers déposés : ${per}${Y} comparé à ${per}${Y - 1} — ${where}`);
  // counts: arrows without green / red (more refusals is not "good news")
  const row = (label, k, style) => `<tr><td>${style ? `<span class="dec-dot" style="background:${style}"></span>` : ''}${label}</td><td>${a[k]}</td><td><b>${b[k]}</b></td><td>${chgHTML(b[k] - a[k], a[k]).replace(/chg (up|down)/, 'chg flat')}</td></tr>`;
  const ra = rate(a), rb = rate(b), ma = mean(a), mb = mean(b);
  setHTML('an-compare', `<thead><tr><th></th><th>${per}${Y - 1}</th><th>${per}${Y}</th><th>Variation</th></tr></thead><tbody>
    ${row('Dossiers déposés', 'dep')}
    ${row('✔ Accordés', 'Accordé', DECISION_STYLE['Accordé'][0])}
    ${row('⏳ En attente', 'En attente', DECISION_STYLE['En attente'][0])}
    ${row('✖ Refusés', 'Refusé', DECISION_STYLE['Refusé'][0])}
    <tr><td>Taux d'accord</td><td>${ra === null ? '—' : ra + ' %'}</td><td><b>${rb === null ? '—' : rb + ' %'}</b></td><td>${ra !== null && rb !== null ? `<span class="chg ${rb > ra ? 'up' : rb < ra ? 'down' : 'flat'}">${rb - ra > 0 ? '+' : ''}${rb - ra} pts</span>` : ''}</td></tr>
    <tr><td>Délai moyen de décision</td><td>${ma === null ? '—' : ma + ' j'}</td><td><b>${mb === null ? '—' : mb + ' j'}</b></td><td>${ma !== null && mb !== null ? `<span class="chg ${mb < ma ? 'up' : mb > ma ? 'down' : 'flat'}">${mb - ma > 0 ? '+' : ''}${mb - ma} j</span>` : ''}</td></tr>
  </tbody>`);
  setHTML('an-compare-note', cur ? `Année en cours : les deux années sont comparées du 1er janvier au ${now2()} (même durée).` : '');
}
const now2 = () => new Date().toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' });

// Buildings detected on satellite images (table batiment_satellite on the server), compared with the permits
const SAT = { data: null, loading: null, byArr: {}, quartiers: [], byYear: {}, total: 0 };
async function loadSatellite(refresh) {
  if (SAT.data && !refresh) return SAT.data;
  if (SAT.loading && !refresh) return SAT.loading;
  SAT.loading = fetch(`${API_BASE}/api/analyse/bati-satellite${refresh ? '?refresh=1' : ''}`).then(r => r.json()).catch(e => ({ available: false, message: e.message }))
    .then(d => {
      SAT.data = d; SAT.byArr = {}; SAT.byYear = {}; SAT.total = 0;
      const q = {};
      (d.rows || []).forEach(x => {
        const n = detectArrondissement({ arrondissement: x.arrondissement });
        if (!n) return;
        const A = SAT.byArr[n] = SAT.byArr[n] || { b: 0, p: 0 };
        A.b += x.batiments; A.p += x.avec_permis; SAT.total += x.batiments;
        const k = n + '|' + x.quartier, Q = q[k] = q[k] || { n, name: x.quartier, b: 0, p: 0 };
        Q.b += x.batiments; Q.p += x.avec_permis;
        if (x.annee) SAT.byYear[x.annee] = (SAT.byYear[x.annee] || 0) + x.batiments;
      });
      SAT.quartiers = Object.values(q);
      return d;
    });
  return SAT.loading;
}
const coverage = (o) => (o && o.b ? 100 * o.p / o.b : 0);
const pct = (v) => v.toLocaleString('fr-FR', { maximumFractionDigits: 1 }) + ' %';
function renderSatellite() {
  const d = SAT.data, box = $('an-sat');
  if (!box) return;
  $('an-metric-cov').disabled = !(d && d.available);
  if (!d) { box.innerHTML = '<p class="doc-muted">⏳ Chargement des bâtiments détectés par satellite…</p>'; return; }
  if (!d.available) {
    box.innerHTML = `<div class="an-missing"><b>Bâtiments satellite non disponibles.</b> ${esc(d.message || '')}<br>
      Importez une couche de bâtiments issue d'images satellite (par ex. Google Open Buildings, un point par bâtiment) dans la table
      <code>batiment_satellite</code> de Supabase : voir le fichier LISEZ-MOI.</div>`;
    return;
  }
  // authorised permits per district, and files of the register still in stand-by (per district / quartier)
  const reg = {}, wait = {}, waitQ = {};
  globalPermitData.forEach(r => { const n = detectArrondissement(r); if (n && r.permis_id) reg[n] = (reg[n] || 0) + 1; });
  DOS.list.filter(x => x.decision === 'En attente').forEach(x => {
    const n = detectArrondissement({ arrondissement: x.arrondissement }); if (!n) return;
    wait[n] = (wait[n] || 0) + 1; if (x.quartier) { const k = n + '|' + normTxt(x.quartier); waitQ[k] = (waitQ[k] || 0) + 1; }
  });
  const ns = Object.keys(SAT.byArr).sort();
  const T = ns.reduce((t, n) => ({ b: t.b + SAT.byArr[n].b, p: t.p + SAT.byArr[n].p }), { b: 0, p: 0 });
  const line = (label, o, w, attrs = '') => `<tr ${attrs}><td>${label}</td><td>${o.b.toLocaleString('fr-FR')}</td><td>${o.p.toLocaleString('fr-FR')}</td>
    <td><b>${(o.b - o.p).toLocaleString('fr-FR')}</b></td><td>${pct(coverage(o))}</td><td>${w || ''}</td></tr>`;
  const head = (first) => `<thead><tr><th>${first}</th><th title="Bâtiments détectés sur les images satellite">Bâtiments</th>
    <th title="Bâtiments situés sur une parcelle ayant un permis accordé">Avec permis</th>
    <th title="Bâtiments hors de toute parcelle ayant un permis">Sans permis</th><th title="Part des bâtiments couverts par un permis accordé">Couv.</th>
    <th title="Dossiers déposés encore en attente de décision (registre des dossiers)">Dossiers en attente</th></tr></thead>`;
  const qs = SAT.quartiers.filter(q => !selDistrict || q.n === selDistrict)
    .filter(q => !SAT.qFilter || normTxt(q.name).includes(normTxt(SAT.qFilter)))
    .sort((x, y) => (y.b - y.p) - (x.b - x.p));
  const years = Object.keys(SAT.byYear).sort();
  const regYear = {};
  globalPermitData.forEach(r => { if (decisionOf(r) !== 'Accordé') return; const dd = fullDate(r.date_decision) || fullDate(r.issue_date); if (dd) regYear[dd.getFullYear()] = (regYear[dd.getFullYear()] || 0) + 1; });
  box.innerHTML = `
    <div class="kpis">
      <div class="kpi"><b>${T.b.toLocaleString('fr-FR')}</b><span>bâtiments détectés (satellite)</span></div>
      <div class="kpi"><b>${pct(coverage(T))}</b><span>couverts par un permis accordé</span></div>
      <div class="kpi"><b>${(T.b - T.p).toLocaleString('fr-FR')}</b><span>sans permis apparent</span></div>
      <div class="kpi"><b>${Object.values(reg).reduce((t, x) => t + x, 0)} · ${Object.values(wait).reduce((t, x) => t + x, 0)}</b><span>permis accordés · dossiers en attente</span></div>
    </div>
    <div class="table-scroll"><table class="an-table sat-table">${head('Arrondissement')}<tbody>
      ${ns.map(n => line(`Yaoundé ${n}`, SAT.byArr[n], wait[n] || 0, `data-n="${n}" class="${n === selDistrict ? 'on' : ''}"`)).join('')}
      ${line('<b>Total</b>', T, Object.values(wait).reduce((s, x) => s + x, 0), 'class="tot"')}
    </tbody></table></div>
    <h4 class="sat-h">Par quartier ${selDistrict ? `— Yaoundé ${selDistrict}` : '(toute la ville)'} <small class="doc-muted">classés par nombre de bâtiments sans permis</small></h4>
    <input id="an-sat-q" class="sat-search" type="search" placeholder="Filtrer un quartier…" value="${esc(SAT.qFilter || '')}">
    <div class="table-scroll" style="max-height:260px;"><table class="an-table sat-table">${head('Quartier')}<tbody>
      ${qs.map(q => line(`${esc(q.name)}${selDistrict ? '' : ` <small class="doc-muted">Y${q.n}</small>`}`, q, waitQ[q.n + '|' + normTxt(q.name)] || 0)).join('') || '<tr><td colspan="6" class="muted">Aucun quartier.</td></tr>'}
    </tbody></table></div>
    ${years.length ? `<h4 class="sat-h">Nouveaux bâtiments détectés par année et permis accordés</h4>
      <table class="an-table sat-table"><thead><tr><th>Année</th><th>Nouveaux bâtiments (satellite)</th><th>Permis accordés</th><th>Bâtiments par permis</th></tr></thead><tbody>
      ${years.map(y => `<tr><td>${y}</td><td>${SAT.byYear[y].toLocaleString('fr-FR')}</td><td>${regYear[y] || 0}</td><td>${regYear[y] ? (SAT.byYear[y] / regYear[y]).toFixed(1) : '—'}</td></tr>`).join('')}</tbody></table>` : ''}
    <p class="muted">Source : couche de bâtiments extraite d'images satellite (seuil de confiance ${d.confiance}) · calcul du ${new Date(d.computed_at).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}.
      « Sans permis » = bâtiment hors de toute parcelle ayant un permis accordé ; à vérifier sur le terrain (bâti ancien, parcelles non saisies).</p>`;
  box.querySelectorAll('tr[data-n]').forEach(tr => tr.onclick = () => { selDistrict = selDistrict === tr.dataset.n ? null : tr.dataset.n; refreshAnalysis(); });
  const qi = $('an-sat-q');
  if (qi) qi.oninput = () => { SAT.qFilter = qi.value; const pos = qi.selectionStart; renderSatellite(); const n = $('an-sat-q'); n.focus(); n.setSelectionRange(pos, pos); };
}

// ---------- 14. Print / PDF (A4 or A3: the whole city, one district or one quartier) ----------
// The 🖨️ buttons open a small options window (title, show only Yaoundé, basemap). The page is then
// laid out at the size of an A4 sheet, the tiles are loaded and the browser print window opens:
// choose "Save as PDF" (Enregistrer au format PDF).
const PRINT_VIEW = { center: null, zoom: null, removed: [], mask: null, filled: false, titles: { analysis: '', map: '' } };
const printMode = () => (analysisOpen() ? 'analysis' : 'map');
const today = () => new Date().toLocaleDateString('fr-FR', { day: '2-digit', month: 'long', year: 'numeric' });
map.createPane('maskPane').style.zIndex = 450;            // above the basemap, zones and parcels; below labels
map.getPane('maskPane').style.pointerEvents = 'none';

function tilesLoaded(ms = 3000) {
  return new Promise(res => {
    const l = activeBase.layer, t = setTimeout(res, ms);
    if (!l || !map.hasLayer(l) || !l.isLoading || !l.isLoading()) { clearTimeout(t); return setTimeout(res, 400); }
    l.once('load', () => { clearTimeout(t); setTimeout(res, 300); });
  });
}

// Outer boundary of Yaoundé (the 7 districts merged by the server), or the districts themselves as a fallback
let outlineGeo = null;
async function loadOutline() {
  if (outlineGeo) return outlineGeo;
  try { const r = await fetch(`${API_BASE}/api/yaounde-outline`); if (r.ok) outlineGeo = await r.json(); } catch (e) {}
  if (!outlineGeo || !(outlineGeo.features || outlineGeo.coordinates)) outlineGeo = await loadDistricts();
  return outlineGeo;
}
// Outer rings of every polygon, as Leaflet [lat, lng] lists
function outerRings(gj) {
  const rings = [];
  (gj && gj.features ? gj.features.map(f => f.geometry) : [gj]).forEach(g => {
    if (g && g.type === 'Feature') g = g.geometry;
    if (!g) return;
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
    polys.forEach(p => rings.push(p[0].map(([x, y]) => { const [lng, lat] = isUTM(x, y) ? toWGS(x, y) : [x, y]; return [lat, lng]; })));
  });
  return rings;
}
// White mask over everything outside Yaoundé, with a dark outline of the city
async function addMask(geo) {
  const rings = outerRings(geo || await loadOutline());
  if (!rings.length) return null;
  const world = [[-89, -179.9], [-89, 179.9], [89, 179.9], [89, -179.9]];
  return L.layerGroup([
    L.polygon([world, ...rings], { pane: 'maskPane', stroke: false, fillColor: '#ffffff', fillOpacity: 1, interactive: false }),
    L.polygon(rings, { pane: 'maskPane', fill: false, color: '#0f172a', weight: 2.2, interactive: false })
  ]).addTo(map);
}

// ---- Zone to print: the whole city, one district or one quartier ----
// Districts come from the district layer already loaded; quartiers from /api/quartiers/bbox
// (one request over the whole city, the first time the quartier option is chosen).
let quartiersAll = null;                                    // label -> GeoJSON feature
const normTxt = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
async function loadAllQuartiers() {
  if (quartiersAll) return quartiersAll;
  await loadDistricts();
  const b = districtBoundsLayer.getLayers().length ? districtBoundsLayer.getBounds().pad(0.05)
    : L.latLngBounds([3.70, 11.38], [4.00, 11.62]);
  const res = await fetch(`${API_BASE}/api/quartiers/bbox?minLng=${b.getWest()}&minLat=${b.getSouth()}&maxLng=${b.getEast()}&maxLat=${b.getNorth()}`);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const gj = await res.json();
  quartiersAll = {};
  (gj.features || []).forEach(f => {
    const p = f.properties || {};
    if (!p.name || p.name === 'Unknown Quartier') return;
    const dn = detectArrondissement({ arrondissement: p.commune });
    const label = dn ? `${p.name} (Yaoundé ${dn})` : p.commune && p.commune !== 'N/A' ? `${p.name} (${p.commune})` : p.name;
    f.geometry = toWGS84Geom(f.geometry);
    if (quartiersAll[label]) {                              // same name twice: keep both shapes together
      const prev = quartiersAll[label];
      prev.features ? prev.features.push(f) : (quartiersAll[label] = { type: 'FeatureCollection', features: [prev, f], properties: p });
    } else quartiersAll[label] = f;
  });
  return quartiersAll;
}
// The zone chosen in the print window: null for the whole city, otherwise { kind, label, n, geo }
function printZone() {
  const kind = $('pd-zone').value;
  if (kind === 'district') {
    const n = $('pd-district').value;
    const feats = districtsGeo ? districtsGeo.features.filter(f => f.properties.__n === n) : [];
    return { kind, n, label: `Yaoundé ${n}`, geo: feats.length ? { type: 'FeatureCollection', features: feats } : null };
  }
  if (kind === 'quartier') {
    const typed = normTxt($('pd-quartier').value);
    if (!typed || !quartiersAll) return { kind, label: $('pd-quartier').value.trim(), geo: null };
    const key = Object.keys(quartiersAll).find(k => normTxt(k) === typed)
      || Object.keys(quartiersAll).find(k => normTxt(k).startsWith(typed));
    if (!key) return { kind, label: $('pd-quartier').value.trim(), geo: null };
    const f = quartiersAll[key], p = f.properties || {};
    const n = detectArrondissement({ arrondissement: p.commune });
    return { kind, label: key, name: p.name, n, geo: f.features ? { type: 'FeatureCollection', features: f.features } : f };
  }
  return null;
}
// Permits of the zone (by the district / quartier of their parcel on the map)
function permitsInZone(z) {
  if (!z) return globalPermitData.length;
  if (z.kind === 'district') return globalPermitData.filter(r => detectArrondissement(r) === z.n).length;
  return globalPermitData.filter(r => normTxt(r.map_quartier) === normTxt(z.name)).length;
}
const zoneWords = (z) => !z ? 'de Yaoundé' : z.kind === 'district' ? `de ${z.label}` : `du quartier ${z.label}`;
const defaultPrintTitle = (z = (($('pd-zone') && $('pd-zone').value !== 'city') ? printZone() : null)) => analysisOpen()
  ? (z ? `Permis de construire ${zoneWords(z)}` : 'Répartition des permis de construire par arrondissement — Yaoundé')
  : `Permis de construire ${zoneWords(z)} — parcelles et bâtiments autorisés`;

function fillPrintPage(keepBase) {
  const analysing = analysisOpen();
  const metric = (anMetric === 'density' ? 'densité (permis / km²)' : anMetric === 'coverage' ? 'couverture du bâti satellite par les permis (%)' : 'nombre de permis')
    + (anDecision !== 'all' ? ` · dossiers : ${{ 'Accordé': 'accordés', 'En attente': 'en attente', 'Refusé': 'refusés' }[anDecision]}` : '');
  const dateBasis = anDateBasis === 'input' ? 'date de saisie' : anDateBasis === 'depot' ? 'date de dépôt' : 'date de délivrance';
  setHTML('print-title', PRINT_VIEW.titles[printMode()] || defaultPrintTitle(PRINT_VIEW.zone || null));
  setHTML('print-sub', analysing
    ? `Période : ${anYear === 'all' ? 'toutes les années' : periodText().trim()} · Indicateur : ${metric} · Selon la ${dateBasis}${selDistrict ? ` · Arrondissement sélectionné : Yaoundé ${selDistrict}` : ''}`
    : `${permitsInZone(PRINT_VIEW.zone)} permis enregistré(s) dans MBANI WebGIS${PRINT_VIEW.zone ? ' — ' + PRINT_VIEW.zone.label : ''}`);
  // Right column: the analysis when the panel is open, otherwise the map legend
  const side = $('print-side');
  if (analysing) {
    side.innerHTML = `
      <div class="pcol"><section><h4>Légende</h4><div class="p-legend">${$('an-legend').innerHTML}</div>
        <div class="lg"><span class="sw" style="border:2.5px dashed #7c2d12"></span>Limite d'arrondissement</div></section></div>
      <div class="pcol"><section><h4>Chiffres clés</h4><div class="kpis">${$('an-kpis').innerHTML}</div></section>
        <section><h4>${$('an-chart-title').childNodes[0].textContent.trim()}</h4>${showVar ? `<div class="trend-sum">${$('an-trend-sum').innerHTML}</div>` : ''}
          ${chartType === 'bars' ? `<div class="p-chart">${$('an-chart').innerHTML}</div>` : `<div class="trend">${$('an-trend').innerHTML.replace(/<div class="tt"[^>]*>.*?<\/div>/, '')}</div>`}</section></div>
      <div class="pcol"><section><h4>Classement des arrondissements</h4><table class="an-table">${$('an-table').innerHTML}</table></section></div>`;
  } else {
    // one column per legend group (Permis, Zonage POS, Limites)
    side.innerHTML = $('legend-card').innerHTML.trim().split(/(?=<h4>)/).map(g => `<div class="pcol"><section>${g}</section></div>`).join('');
  }
  $('print-foot').textContent = PRINT_VIEW.sourceEdited ? $('pd-source').value.trim() : defaultSourceText(keepBase);
}
// Default text of the sources box (editable in the print window)
function defaultSourceText(keepBase) {
  const base = keepBase
    ? `fond de carte : ${activeBase.name} (© ${/google/i.test(activeBase.name) ? 'Google' : /esri/i.test(activeBase.name) ? 'Esri' : 'contributeurs OpenStreetMap'})`
    : 'sans fond de carte';
  return `Sources : base de données MBANI WebGIS (PostgreSQL / PostGIS – Supabase) ; limites des arrondissements (table « Yaounde ») ; ${base}.\n` +
    `Système de coordonnées : WGS 84 / UTM zone 32N (EPSG:32632) · Réalisation : MBANI Silas · ${today()}`;
}

// Printable area at 96 px per inch, inside 10 mm margins: A4 = 277 x 190 mm, A3 = 400 x 277 mm (landscape)
const PAPER_MM = { A4: [277, 190], A3: [400, 277] };
const PX_PER_MM = 96 / 25.4;
const PRINT_ELS = ['map', 'print-head', 'print-side', 'print-foot', 'print-frame'];
const place = (id, r) => Object.assign($(id).style, { left: r.x + 'px', top: r.y + 'px', width: r.w + 'px', height: r.h === 'auto' ? 'auto' : r.h + 'px' });

// Positions on the page. The map and its title share one framed box: the title band sits at the top
// of the box, directly above the map; the UTM coordinates (if chosen) run in a band around the map.
// The browser margins are set to 0 (so Chrome prints no date, title or file path) and the 10 mm
// margin is built into the page here (offset O).
const O = Math.round(10 * PX_PER_MM);
const placeO = (id, r) => place(id, { ...r, x: r.x + O, y: r.y + O });
function layoutPage(paper, orient, layout, coords, titleIn) {
  const [lw, lh] = PAPER_MM[paper];
  const [wmm, hmm] = orient === 'portrait' ? [lh, lw] : [lw, lh];
  const W = Math.floor(wmm * PX_PER_MM), H = Math.floor(hmm * PX_PER_MM);
  const a3 = paper === 'A3', F = coords ? (a3 ? 30 : 24) : 0;
  const headH = a3 ? 78 : 60, gap = 10;
  const side = $('print-side'), foot = $('print-foot');
  side.className = ''; side.style.maxHeight = '';
  // Title above the frame (T = height it takes at the top of the page) or inside the frame
  const T = titleIn ? 0 : headH + 6;
  $('print-head').className = titleIn ? '' : 'outside';
  // Sources box: full width at the bottom, as high as its text
  placeO('print-foot', { x: 0, y: 0, w: W, h: 'auto' });
  const footH = foot.offsetHeight;
  foot.style.top = (O + H - footH) + 'px';
  let box;                                                         // the framed box: title + map
  if (layout === 'full') {
    box = { x: 0, y: T, w: W, h: H - T - footH - gap };
  } else if (orient === 'landscape') {
    const sw = a3 ? 400 : 300;
    box = { x: 0, y: T, w: W - sw - 12, h: H - T - footH - gap };
    placeO('print-side', { x: W - sw, y: T, w: sw, h: box.h });
  } else {                                                          // portrait: legend and analysis under the box,
    side.className = 'wide';                                        // only as high as they need
    placeO('print-side', { x: 0, y: 0, w: W, h: 'auto' });
    const sh = Math.min(side.offsetHeight, Math.round(H * 0.4));
    box = { x: 0, y: T, w: W, h: H - T - footH - gap - sh - 12 };
    placeO('print-side', { x: 0, y: T + box.h + 12, w: W, h: sh });
  }
  const inH = titleIn ? headH : 0;                                  // title band inside the frame
  const m = { x: box.x + F, y: box.y + inH + F, w: box.w - 2 * F, h: box.h - inH - 2 * F };
  placeO('print-frame', box);
  if (titleIn) placeO('print-head', { x: box.x, y: box.y, w: box.w, h: headH });
  else placeO('print-head', { x: 0, y: 0, w: W, h: headH });       // across the page, above the frame
  placeO('map', m);
  if (layout === 'full') {                                          // legend box in the bottom-left corner of the map
    side.className = 'overlay';
    placeO('print-side', { x: m.x + 12, y: 0, w: a3 ? 380 : 290, h: 'auto' });
    side.style.maxHeight = Math.round(m.h * 0.62) + 'px';
    side.style.top = (O + m.y + m.h - 12 - side.offsetHeight) + 'px';
  }
  return { W, H, F, headH: inH, m: { ...m, x: m.x + O, y: m.y + O } };
}

// Tick marks and UTM labels (metres, zone 32N) in the band around the map.
// Exactly 4 round values per axis, evenly spaced and centred: the largest round step
// (…, 20 000, 10 000, 5 000, 2 500, 2 000, 1 000 m…) that still gives 4 values inside the frame.
function fourTicks(min, max) {
  // 4 round values spread over the whole side of the frame (largest step that still fits 4 ticks)
  const span = max - min, margin = span * 0.05;                     // keep labels away from the corners
  const lo = min + margin, hi = max - margin;
  const mult = [8, 7.5, 6, 5, 4, 3, 2.5, 2, 1.5, 1];
  for (let p = Math.pow(10, Math.ceil(Math.log10(span))); p >= 1; p /= 10) {
    for (const m of mult) {
      const st = m * p;
      if (st * 3 > hi - lo) continue;
      const first = Math.ceil(lo / st) * st;
      if (first + 3 * st > hi) continue;
      // centre the 4 ticks if the step leaves room on both sides
      const room = hi - (first + 3 * st), shift = Math.floor(room / 2 / st) * st;
      return [0, 1, 2, 3].map(i => first + shift + i * st);
    }
  }
  return [0, 1, 2, 3].map(i => lo + (hi - lo) * i / 3);
}
function drawFrame(F, top) {
  const fr = $('print-frame');
  fr.innerHTML = '';
  if (!F) return;
  // positions inside the frame: the map starts F px from the left and (title band + F) px from the top
  const size = map.getSize(), b = map.getBounds();
  const sw = toUTM(b.getWest(), b.getSouth()), ne = toUTM(b.getEast(), b.getNorth());
  const midE = (sw[0] + ne[0]) / 2, midN = (sw[1] + ne[1]) / 2;
  const fmtM = (v) => Math.round(v).toLocaleString('fr-FR');
  const add = (cls, css, text = '') => { const d = document.createElement('div'); d.className = cls; Object.assign(d.style, css); d.textContent = text; fr.appendChild(d); return d; };
  const tick = 7;
  // Eastings (labels on top and bottom)
  for (const e of fourTicks(sw[0], ne[0])) {
    const [lng, lat] = toWGS(e, midN), x = map.latLngToContainerPoint([lat, lng]).x;
    const X = F + x;
    add('ft', { left: (X - 0.5) + 'px', top: (top + F - tick) + 'px', width: '1px', height: tick + 'px' });
    add('ft', { left: (X - 0.5) + 'px', top: (top + F + size.y) + 'px', width: '1px', height: tick + 'px' });
    add('fl', { left: X + 'px', top: (top + 3) + 'px', transform: 'translateX(-50%)' }, fmtM(e) + ' E');
    add('fl', { left: X + 'px', bottom: '3px', transform: 'translateX(-50%)' }, fmtM(e) + ' E');
  }
  // Northings (labels on the left and right, written vertically)
  for (const n of fourTicks(sw[1], ne[1])) {
    const [lng, lat] = toWGS(midE, n), y = map.latLngToContainerPoint([lat, lng]).y;
    const Y = top + F + y;
    add('ft', { left: (F - tick) + 'px', top: (Y - 0.5) + 'px', width: tick + 'px', height: '1px' });
    add('ft', { left: (F + size.x) + 'px', top: (Y - 0.5) + 'px', width: tick + 'px', height: '1px' });
    add('fl v', { left: '3px', top: Y + 'px', transform: 'translateY(-50%) rotate(180deg)' }, fmtM(n) + ' N');
    add('fl v', { right: '3px', top: Y + 'px', transform: 'translateY(-50%) rotate(180deg)' }, fmtM(n) + ' N');
  }
}

async function printMap() {
  if (document.body.classList.contains('printing')) return;
  // Zone to print (checked before anything changes on the page)
  if ($('pd-zone').value === 'quartier') { try { await loadAllQuartiers(); } catch (e) {} }
  if ($('pd-zone').value === 'district') await loadDistricts();
  const zone = printZone();
  if (zone && !zone.geo) {
    setHTML('pd-zone-msg', zone.kind === 'quartier'
      ? '⚠️ Quartier introuvable : choisissez un nom dans la liste.' : '⚠️ Limites de l\'arrondissement non disponibles.');
    return;
  }
  PRINT_VIEW.zone = zone;
  const onlyYaounde = $('pd-mask').checked, keepBase = $('pd-base').checked;
  const paper = $('pd-paper').value, orient = $('pd-orient').value, layout = $('pd-layout').value, framed = $('pd-frame').checked;
  const arrow = NORTH_SIZES[$('pd-north').value] || NORTH_SIZES.M;
  const titleIn = $('pd-titlepos').value === 'in';
  const sizeFactor = parseFloat($('pd-size').value) || 1;
  northArrow.setSize(paper === 'A3' ? Math.round(arrow * 1.3) : arrow);
  PRINT_VIEW.mapCss = $('map').style.cssText;
  // Page size for the browser print window
  let ps = $('print-page-style');
  if (!ps) { ps = document.createElement('style'); ps.id = 'print-page-style'; document.head.appendChild(ps); }
  ps.textContent = `@page { size: ${paper} ${orient}; margin: 0; }`;   // no browser header / footer
  const typed = $('pd-title').value.trim();
  PRINT_VIEW.titles[printMode()] = typed === defaultPrintTitle(zone) ? '' : typed;
  $('print-dialog').classList.remove('open');
  PRINT_VIEW.center = map.getCenter(); PRINT_VIEW.zoom = map.getZoom();
  const analysing = analysisOpen();
  if (analysing) await refreshAnalysis();

  PRINT_VIEW.removed = [];
  if (!keepBase && activeBase.layer && map.hasLayer(activeBase.layer)) { map.removeLayer(activeBase.layer); PRINT_VIEW.removed.push(activeBase.layer); }
  // Without basemap and without analysis colours, Yaoundé is drawn as a light grey shape
  PRINT_VIEW.filled = !keepBase && !analysing && districtBoundsLayer.getLayers().length > 0;
  if (PRINT_VIEW.filled) { districtBoundsLayer.setStyle({ ...BOUNDS_STYLE, fill: true, fillColor: '#f1f5f9', fillOpacity: 1 }); districtBoundsLayer.bringToBack(); }
  PRINT_VIEW.mask = onlyYaounde ? await addMask(zone && zone.geo) : null;
  // A chosen zone: its outline (when there is no mask), its name for a quartier,
  // and the labels of the other districts hidden
  PRINT_VIEW.extra = []; PRINT_VIEW.hiddenTips = [];
  if (zone) {
    if (!PRINT_VIEW.mask) PRINT_VIEW.extra.push(L.geoJSON(zone.geo, { pane: 'maskPane', style: { fill: false, color: '#0f172a', weight: 3 }, interactive: false }).addTo(map));
    [districtBoundsLayer, districtLayer].forEach(g => g.eachLayer(l => {
      const keep = zone.kind === 'district' && l.feature && l.feature.properties.__n === zone.n;
      if (!keep && l.getTooltip && l.getTooltip() && l.isTooltipOpen()) { l.closeTooltip(); PRINT_VIEW.hiddenTips.push(l); }
    }));
  }

  map.attributionControl.setPrefix(false);
  fillPrintPage(keepBase);
  if (zone && zone.kind === 'quartier') setHTML('print-title', PRINT_VIEW.titles[printMode()] || defaultPrintTitle(zone));
  document.body.classList.add('printing');
  if (analysing) document.body.classList.add('printing-analysis');
  if (!keepBase) document.body.classList.add('printing-nobase');
  if (paper === 'A3') document.body.classList.add('p-a3');
  if (framed) document.body.classList.add('print-framed');   // coordinates on the frame
  const page = layoutPage(paper, orient, layout, framed, titleIn);
  map.invalidateSize();
  // Frame the page on Yaoundé (more room around it when the title and legend sit on the map)
  const shape = zone ? L.geoJSON(zone.geo)
    : PRINT_VIEW.mask ? L.featureGroup(PRINT_VIEW.mask.getLayers().slice(1))
    : analysing && districtLayer.getLayers().length ? districtLayer
    : districtBoundsLayer.getLayers().length ? districtBoundsLayer : null;
  // Fractional zoom while printing, so Yaoundé fills the frame exactly (the screen map only uses whole zoom steps),
  // then the size chosen in the print window (100 % = fitted to the frame)
  PRINT_VIEW.zoomSnap = map.options.zoomSnap;
  map.options.zoomSnap = 0;
  const pad = layout === 'full' ? [Math.round(page.m.w * 0.05), Math.round(page.m.h * 0.06)] : [10, 10];
  if (shape) {
    map.fitBounds(shape.getBounds(), { padding: pad, animate: false });
    if (sizeFactor !== 1) map.setZoom(map.getZoom() + Math.log2(sizeFactor), { animate: false });
  } else map.setView(PRINT_VIEW.center, PRINT_VIEW.zoom, { animate: false });
  if (zone && zone.kind === 'quartier') {                    // name of the quartier in the middle of it
    const t = L.tooltip({ permanent: true, direction: 'center', className: 'dist-name' })
      .setLatLng(L.geoJSON(zone.geo).getBounds().getCenter()).setContent(zone.name || zone.label);
    map.openTooltip(t); PRINT_VIEW.extra.push(t);
  }
  if (layout === 'full') { const sd = $('print-side'); sd.style.top = (page.m.y + page.m.h - 12 - sd.offsetHeight) + 'px'; }
  // the map moved: put the legend box back in its corner (the coordinates frame uses the map size)
  drawFrame(framed ? page.F : 0, page.headH);
  if (keepBase) await tilesLoaded(); else await new Promise(r => setTimeout(r, 400));
  window.print();
}
function endPrint() {
  if (!document.body.classList.contains('printing')) return;
  document.body.classList.remove('printing', 'printing-analysis', 'printing-nobase', 'p-a3', 'print-framed');
  // Back to the screen layout
  PRINT_ELS.forEach(id => { if (id !== 'map') $(id).removeAttribute('style'); });
  $('map').style.cssText = PRINT_VIEW.mapCss || '';
  $('print-head').className = ''; $('print-side').className = ''; $('print-frame').innerHTML = '';
  northArrow.setSize(NORTH_SCREEN);
  if (PRINT_VIEW.zoomSnap !== undefined) map.options.zoomSnap = PRINT_VIEW.zoomSnap;
  map.attributionControl.setPrefix('<a href="https://leafletjs.com" title="A JavaScript library for interactive maps">Leaflet</a>');
  if (PRINT_VIEW.mask) { map.removeLayer(PRINT_VIEW.mask); PRINT_VIEW.mask = null; }
  (PRINT_VIEW.extra || []).forEach(x => map.removeLayer(x)); PRINT_VIEW.extra = [];
  (PRINT_VIEW.hiddenTips || []).forEach(l => { try { l.openTooltip(); } catch (e) {} }); PRINT_VIEW.hiddenTips = [];
  PRINT_VIEW.removed.forEach(l => l.addTo(map)); PRINT_VIEW.removed = [];
  if (PRINT_VIEW.filled) { districtBoundsLayer.setStyle(BOUNDS_STYLE); PRINT_VIEW.filled = false; }
  map.invalidateSize();
  if (PRINT_VIEW.center) map.setView(PRINT_VIEW.center, PRINT_VIEW.zoom);
}
window.addEventListener('afterprint', endPrint);

// Options window opened by every 🖨️ button
function showZoneFields() {
  const k = $('pd-zone').value;
  $('pd-district-f').style.display = k === 'district' ? '' : 'none';
  $('pd-quartier-f').style.display = k === 'quartier' ? '' : 'none';
  setHTML('pd-zone-msg', '');
  if (k === 'quartier' && !quartiersAll) {
    setHTML('pd-zone-msg', '⏳ Chargement de la liste des quartiers…');
    loadAllQuartiers().then(q => {
      $('pd-quartiers').innerHTML = Object.keys(q).sort((x, y) => x.localeCompare(y, 'fr')).map(n => `<option value="${n.replace(/"/g, '&quot;')}">`).join('');
      setHTML('pd-zone-msg', `${Object.keys(q).length} quartiers disponibles : tapez les premières lettres du nom.`);
    }).catch(() => setHTML('pd-zone-msg', '⚠️ Impossible de charger les quartiers (serveur).'));
  }
}
// The automatic title follows the zone, unless the user has typed his own title
let lastAutoTitle = '';
function refreshAutoTitle() {
  const cur = $('pd-title').value.trim();
  if (!cur || cur === lastAutoTitle || cur === defaultPrintTitle(null)) {
    lastAutoTitle = defaultPrintTitle(($('pd-zone').value !== 'city') ? printZone() : null);
    $('pd-title').value = lastAutoTitle;
  }
}
on('pd-zone', 'change', () => { showZoneFields(); refreshAutoTitle(); });
on('pd-district', 'change', refreshAutoTitle);
on('pd-quartier', 'change', refreshAutoTitle);
function openPrintDialog() {
  // From the analysis panel, a selected district is proposed as the zone to print
  if (analysisOpen() && selDistrict) { $('pd-zone').value = 'district'; $('pd-district').value = selDistrict; }
  showZoneFields();
  $('pd-title').value = PRINT_VIEW.titles[printMode()] || defaultPrintTitle();
  lastAutoTitle = $('pd-title').value;
  if (!PRINT_VIEW.sourceEdited) $('pd-source').value = defaultSourceText($('pd-base').checked);
  $('print-dialog').classList.add('open');
}
document.querySelectorAll('[data-print]').forEach(b => b.addEventListener('click', openPrintDialog));
on('pd-go', 'click', printMap);
on('pd-source', 'input', () => { PRINT_VIEW.sourceEdited = true; });
on('pd-base', 'change', () => { if (!PRINT_VIEW.sourceEdited) $('pd-source').value = defaultSourceText($('pd-base').checked); });
on('pd-reset-source', 'click', () => { PRINT_VIEW.sourceEdited = false; $('pd-source').value = defaultSourceText($('pd-base').checked); });
on('pd-cancel', 'click', () => $('print-dialog').classList.remove('open'));
on('pd-reset-title', 'click', () => { PRINT_VIEW.titles[printMode()] = ''; $('pd-title').value = lastAutoTitle = defaultPrintTitle(); });
on('print-close', 'click', endPrint);

// ---------- 14b. List of permit holders (print or Excel) ----------
// One line per permit: number, holder, district and quartier (from the map), works, issue date.
// Filtered by year of issue and by district; printed as an A4 document whose table headers
// repeat on every page, or saved as a CSV file that opens in Excel.
const LIST = { rows: [], titleEdited: false };
function issueDay(r) {                                     // date of issue, else date of entry; { d: Date|null, y }
  for (const v of [r.issue_date, r.input_database_date]) {
    if (!v) continue;
    const s = String(v), m = s.match(/((?:19|20)\d{2})-(\d{1,2})-(\d{1,2})/);
    const d = s.includes('T') ? new Date(s) : m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
    if (d && !isNaN(d)) return { d, y: d.getFullYear(), fromEntry: v !== r.issue_date };
    const y = s.match(/(19|20)\d{2}/); if (y) return { d: null, y: +y[0], fromEntry: v !== r.issue_date };
  }
  return { d: null, y: null };
}
const fmtDay = (d) => d ? d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '—';
const holderOf = (r) => r.proprietaire_nom || r.proprietaire || r.proprietaire_masque || r.terrain_proprietaire_nom || '—';
function listRows() {
  const y = $('ld-year').value, dn = $('ld-district').value, sort = $('ld-sort').value;
  const rows = globalPermitData.map(r => ({ r, day: issueDay(r), n: detectArrondissement(r) }))
    .filter(x => (y === 'all' || String(x.day.y) === y) && (dn === 'all' || x.n === dn));
  const t = (x) => (x.day.d ? x.day.d.getTime() : x.day.y ? new Date(x.day.y, 0, 1).getTime() : 0);
  const cmp = {
    date: (a, b) => t(a) - t(b),
    name: (a, b) => holderOf(a.r).localeCompare(holderOf(b.r), 'fr', { sensitivity: 'base' }),
    district: (a, b) => (+a.n || 9) - (+b.n || 9) || t(a) - t(b),
    number: (a, b) => String(a.r.numero_permis || '').localeCompare(String(b.r.numero_permis || ''), 'fr', { numeric: true })
  }[sort];
  return rows.sort(cmp);
}
const listWhere = () => {
  const y = $('ld-year').value, dn = $('ld-district').value;
  return `${dn === 'all' ? 'Ville de Yaoundé' : 'Yaoundé ' + dn}${y === 'all' ? ' — toutes les années' : ' — année ' + y}`;
};
const defaultListTitle = () => `Liste des propriétaires titulaires de permis de construire — ${listWhere()}`;
function updateListCount() {
  LIST.rows = listRows();
  const n = LIST.rows.length;
  setHTML('ld-count', n ? `${n} permis dans la liste` : 'Aucun permis pour ce choix.');
  if (!LIST.titleEdited) $('ld-title').value = defaultListTitle();
  $('ld-go').disabled = $('ld-csv').disabled = !n;
}
function openListDialog() {
  const yrs = [...new Set(globalPermitData.map(r => issueDay(r).y).filter(Boolean))].sort((a, b) => b - a);
  const keep = $('ld-year').value;
  $('ld-year').innerHTML = '<option value="all">Toutes les années</option>' + yrs.map(y => `<option value="${y}">${y}</option>`).join('');
  // start from the choices of the analysis panel when it is open
  $('ld-year').value = analysisOpen() && anYear !== 'all' ? anYear : (yrs.map(String).includes(keep) ? keep : 'all');
  if (analysisOpen() && selDistrict) $('ld-district').value = selDistrict;
  LIST.titleEdited = false;
  updateListCount();
  $('list-dialog').classList.add('open');
}
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function buildListDocument() {
  const rows = LIST.rows, byYear = $('ld-year').value === 'all' && $('ld-sort').value === 'date';
  const cols = ['N°', 'N° du permis', 'Propriétaire (titulaire)', 'Arrondissement', 'Quartier', 'Nature des travaux / usage', 'Date de délivrance'];
  let body = '', lastY = null;
  rows.forEach((x, i) => {
    const r = x.r;
    if (byYear && x.day.y !== lastY) { lastY = x.day.y; body += `<tr class="yr"><td colspan="7">Année ${x.day.y || 'non datée'} — ${rows.filter(z => z.day.y === x.day.y).length} permis</td></tr>`; }
    body += `<tr><td>${i + 1}</td><td><b>${esc(r.numero_permis || '—')}</b></td><td>${esc(holderOf(r))}</td>` +
      `<td>${x.n ? 'Yaoundé ' + x.n : '—'}</td><td>${esc(r.map_quartier || r.quartier || '—')}</td>` +
      `<td>${esc([r.nature_travaux, r.usage_bati].filter(Boolean).join(' · ') || '—')}</td>` +
      `<td>${fmtDay(x.day.d)}${x.day.fromEntry ? ' *' : ''}</td></tr>`;
  });
  const anyEntry = rows.some(x => x.day.fromEntry);
  $('print-list').innerHTML = `
    <div class="pl-head"><h1>${esc($('ld-title').value.trim() || defaultListTitle())}</h1>
      <p>Hôtel de Ville de Yaoundé — service des permis de construire · MBANI WebGIS</p>
      <p><b>${rows.length}</b> permis · ${listWhere()} · tri : ${$('ld-sort').selectedOptions[0].textContent.toLowerCase()} · édité le ${today()}</p></div>
    <table>
      <colgroup><col style="width:5%"><col style="width:13%"><col style="width:22%"><col style="width:12%"><col style="width:14%"><col style="width:21%"><col style="width:13%"></colgroup>
      <thead><tr class="sp"><td colspan="7"></td></tr><tr>${cols.map(c => `<th>${c}</th>`).join('')}</tr></thead>
      <tfoot><tr class="sp"><td colspan="7"></td></tr></tfoot>
      <tbody>${body}<tr class="pl-end"><td colspan="7"><div class="pl-foot">${anyEntry ? '* Date de saisie dans la base (date de délivrance non renseignée).\n' : ''}Sources : base de données MBANI WebGIS (PostgreSQL / PostGIS – Supabase) ; arrondissement et quartier selon la position de la parcelle sur la carte. Document interne – données personnelles.\nRéalisation : MBANI Silas · ${today()}</div>
    <div class="pl-sign"><div>Le Chef de service<br><br><br>……………………………</div></div></td></tr></tbody>
    </table>`;
}
function printList() {
  if (!LIST.rows.length) return;
  buildListDocument();
  let ps = $('print-page-style');
  if (!ps) { ps = document.createElement('style'); ps.id = 'print-page-style'; document.head.appendChild(ps); }
  ps.textContent = `@page { size: A4 ${$('ld-orient').value}; margin: 0; }`;   // margins are built into the page
  $('list-dialog').classList.remove('open');
  document.body.classList.add('printing-list');
  setTimeout(() => window.print(), 300);
}
function endListPrint() {
  if (!document.body.classList.contains('printing-list')) return;
  document.body.classList.remove('printing-list');
  $('print-list').innerHTML = '';
  map.invalidateSize();
}
window.addEventListener('afterprint', endListPrint);
// Excel: CSV with ";" separators and a BOM, so accents and columns open correctly in a French Excel
function downloadListCSV() {
  const head = ['N°', 'N° du permis', 'Propriétaire (titulaire du permis)', 'CNI du propriétaire', 'Téléphone du propriétaire', 'Arrondissement', 'Quartier', 'Titre foncier', 'Nature des travaux', 'Usage', 'Date de délivrance', 'Statut'];
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = [head.map(q).join(';')].concat(LIST.rows.map((x, i) => {
    const r = x.r;
    return [i + 1, r.numero_permis, holderOf(r), r.proprietaire_cni, r.proprietaire_telephone, x.n ? 'Yaoundé ' + x.n : '', r.map_quartier || r.quartier, r.titre_foncier,
      r.nature_travaux, r.usage_bati, x.day.d ? fmtDay(x.day.d) : (x.day.y || ''), r.statut_permis].map(q).join(';');
  }));
  const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `beneficiaires_permis_${$('ld-district').value === 'all' ? 'yaounde' : 'yaounde' + $('ld-district').value}_${$('ld-year').value === 'all' ? 'toutes_annees' : $('ld-year').value}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
document.querySelectorAll('[data-list]').forEach(b => b.addEventListener('click', openListDialog));
['ld-year', 'ld-district', 'ld-sort'].forEach(id => on(id, 'change', updateListCount));
on('ld-title', 'input', () => { LIST.titleEdited = true; });
on('ld-go', 'click', printList);
on('ld-csv', 'click', downloadListCSV);
on('ld-cancel', 'click', () => $('list-dialog').classList.remove('open'));
on('list-dialog', 'click', (e) => { if (e.target === $('list-dialog')) $('list-dialog').classList.remove('open'); });


// ---------- 16. Login, roles and administration ----------
function applyRole() {
  document.body.classList.remove('role-admin', 'role-agent', 'role-citoyen', 'role-none');
  document.body.classList.add('role-' + (AUTH.role || 'none'));
  setHTML('user-chip-name', AUTH.role ? `${AUTH.role === 'citoyen' ? '👤' : '🛡️'} ${esc(AUTH.name || '')} <em>${ROLE_LABEL[AUTH.role] || ''}</em>` : '');
  const si = $('search-input');
  if (si) si.placeholder = isStaffUser() ? 'N° permis, propriétaire, titre foncier, NUI…' : 'N° de permis, arrondissement, quartier, nature des travaux…';
}
function showLogin(open, msg) {
  $('login').classList.toggle('open', open);
  setHTML('login-msg', msg ? esc(msg) : '');
}
function setLoginTab(t) {
  document.querySelectorAll('#login [data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
  $('login-citoyen').style.display = t === 'citoyen' ? '' : 'none';
  $('login-personnel').style.display = t === 'personnel' ? '' : 'none';
  setHTML('login-msg', '');
}
function setCitizenMode(m) {
  document.querySelectorAll('#lc-mode button').forEach(b => b.classList.toggle('on', b.dataset.m === m));
  $('lc-by-code').style.display = m === 'code' ? '' : 'none';
  $('lc-by-permit').style.display = m === 'permit' ? '' : 'none';
}
async function doLogin(kind, body, btn) {
  btn.disabled = true; setHTML('login-msg', '⏳ Vérification…');
  try {
    const res = await _fetch(`${API_BASE}/api/auth/${kind}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(j.error || 'Connexion impossible (' + res.status + ')');
    Object.assign(AUTH, { token: j.token, role: j.role, name: j.name });
    try { sessionStorage.setItem('mbani_auth', JSON.stringify(AUTH)); } catch (e) {}
    applyRole(); showLogin(false);
    closeModal(); startSession();
  } catch (e) { setHTML('login-msg', `<span style="color:#b91c1c;">❌ ${esc(e.message)}</span>`); }
  finally { btn.disabled = false; }
}
on('lc-form', 'submit', (e) => {
  e.preventDefault();
  const byCode = $('lc-by-code').style.display !== 'none';
  doLogin('citoyen', byCode ? { code: $('lc-code').value } : { numero_permis: $('lc-permis').value, identifiant: $('lc-id').value }, e.submitter || $('lc-go'));
});
on('lp-form', 'submit', (e) => { e.preventDefault(); doLogin('personnel', { identifiant: $('lp-user').value, code: $('lp-code').value }, e.submitter || $('lp-go')); });
document.querySelectorAll('#login [data-tab]').forEach(b => b.addEventListener('click', () => setLoginTab(b.dataset.tab)));
document.querySelectorAll('#lc-mode button').forEach(b => b.addEventListener('click', () => setCitizenMode(b.dataset.m)));
// Welcome screen: the visitor chooses how he opens the platform (asked again after "Quitter")
const MODE_KEY = 'mbani_mode';
const getMode = () => { try { return sessionStorage.getItem(MODE_KEY); } catch (e) { return null; } };
const setOpenMode = (m) => { try { m ? sessionStorage.setItem(MODE_KEY, m) : sessionStorage.removeItem(MODE_KEY); } catch (e) {} };
function showWelcome(open) { $('welcome').classList.toggle('open', open); if (open) setTimeout(() => $('wl-public').focus(), 50); }
on('wl-public', 'click', () => { applicantChosen = true; setOpenMode('public'); showWelcome(false); });
on('wl-admin', 'click', () => { showWelcome(false); setLoginTab('personnel'); showLogin(true); setTimeout(() => $('lp-user').focus(), 50); });
on('login-back', 'click', () => { applicantChosen = true; showLogin(false); setOpenMode('public'); });
function logout() {
  setOpenMode(null);
  try { sessionStorage.removeItem('mbani_auth'); } catch (e) {}
  location.reload();
}
function sessionExpired() {
  if (!AUTH.token) return;
  const wasStaff = isStaffUser();
  AUTH.token = null; AUTH.role = null; AUTH.name = null;
  try { sessionStorage.removeItem('mbani_auth'); } catch (e) {}
  closeModal(); closeDossiers(); setAnalysis(false); applyRole();
  DOS.list = []; renderDossierLayer(); renderMyDossiers();
  if (wasStaff) showLogin(true, 'Votre session a expiré. Reconnectez-vous.');
  else setDataStatus('🔒 Session terminée : les informations personnelles sont de nouveau masquées.', 'ok');
  loadBuildingPermit();                                     // back to the public list
}
document.querySelectorAll('[data-logout]').forEach(b => b.addEventListener('click', logout));
document.querySelectorAll('[data-login]').forEach(b => b.addEventListener('click', () => { setLoginTab('personnel'); showLogin(true); }));
let applicantChosen = false;
const closeLogin = () => { showLogin(false); if (!isStaffUser() && !applicantChosen) showWelcome(true); };
on('login-close', 'click', closeLogin);
on('login', 'click', (e) => { if (e.target === $('login')) closeLogin(); });
function startSession() {
  loadDocConfig();
  loadBuildingPermit();
  if (AUTH.role) { loadDocCounts().then(renderPermitRowsBadges); loadDossiers(); }
}

// Administration window (administrators): staff accounts, journal of access, databases
function openAdmin(tab = 'users') {
  $('admin-dialog').classList.add('open');
  setAdminTab(tab);
}
function setAdminTab(t) {
  document.querySelectorAll('#admin-dialog [data-atab]').forEach(b => b.classList.toggle('on', b.dataset.atab === t));
  document.querySelectorAll('#admin-dialog .atab').forEach(p => p.style.display = p.id === 'atab-' + t ? '' : 'none');
  if (t === 'users') loadUsers();
  if (t === 'journal') loadJournal();
}
async function apiJSON(path, opts) {
  const res = await fetch(API_BASE + path, opts);
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || j.details || 'erreur ' + res.status);
  return j;
}
async function loadUsers() {
  setHTML('au-list', '<p class="doc-muted">Chargement…</p>');
  try {
    const j = await apiJSON('/api/admin/utilisateurs');
    setHTML('au-list', `<table class="an-table adm-table"><thead><tr><th>Identifiant</th><th>Nom</th><th>Rôle</th><th>État</th><th></th></tr></thead><tbody>
      ${j.main ? `<tr><td><b>${esc(j.main)}</b></td><td>Administrateur principal</td><td>admin</td><td>actif</td><td class="doc-muted">défini sur le serveur</td></tr>` : ''}
      ${j.users.map(u => `<tr><td>${esc(u.identifiant)}</td><td>${esc(u.nom)}</td><td>${esc(u.role)}</td><td>${u.actif ? 'actif' : '<span style="color:#b91c1c">désactivé</span>'}</td>
        <td style="white-space:nowrap"><button class="btn-details" type="button" onclick="toggleUser('${esc(u.identifiant)}', ${!u.actif})">${u.actif ? 'Désactiver' : 'Réactiver'}</button>
          <button class="btn-details" type="button" style="color:#b91c1c;border-color:#fecaca" onclick="deleteUser('${esc(u.identifiant)}', this)">🗑️ Supprimer</button></td></tr>`).join('')}
      </tbody></table>`);
  } catch (e) { setHTML('au-list', `<p style="color:#b91c1c;">❌ ${esc(e.message)}</p>`); }
}
// Delete an account: first click asks for confirmation, second click (within 5 s) deletes
async function deleteUser(id, btn) {
  if (!btn.dataset.armed) {
    btn.dataset.armed = '1'; btn.textContent = '⚠️ Confirmer ?';
    setTimeout(() => { if (btn.isConnected) { delete btn.dataset.armed; btn.textContent = '🗑️ Supprimer'; } }, 5000);
    return;
  }
  try {
    await apiJSON(`/api/admin/utilisateurs/${encodeURIComponent(id)}`, { method: 'DELETE' });
    setHTML('au-status', `<span style="color:#15803d;">✅ Compte « ${esc(id)} » supprimé définitivement.</span>`);
    loadUsers();
  } catch (e) { setHTML('au-status', `<span style="color:#b91c1c;">❌ ${esc(e.message)}</span>`); }
}
async function toggleUser(id, actif) {
  try { await apiJSON(`/api/admin/utilisateurs/${encodeURIComponent(id)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ actif }) }); loadUsers(); }
  catch (e) { setHTML('au-status', `<span style="color:#b91c1c;">❌ ${esc(e.message)}</span>`); }
}
on('au-form', 'submit', async (e) => {
  e.preventDefault();
  try {
    await apiJSON('/api/admin/utilisateurs', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifiant: $('au-id').value.trim(), nom: $('au-name').value.trim(), role: $('au-role').value, code: $('au-code').value }) });
    setHTML('au-status', '<span style="color:#15803d;">✅ Compte enregistré. Communiquez le code secret à la personne en main propre.</span>');
    e.target.reset(); loadUsers();
  } catch (err) { setHTML('au-status', `<span style="color:#b91c1c;">❌ ${esc(err.message)}</span>`); }
});
async function loadJournal() {
  setHTML('aj-list', '<p class="doc-muted">Chargement…</p>');
  try {
    const rows = await apiJSON('/api/admin/journal');
    setHTML('aj-list', rows.length ? `<table class="an-table adm-table"><thead><tr><th>Date</th><th>Qui</th><th>Action</th><th>Dossier</th><th>Détail</th></tr></thead><tbody>
      ${rows.map(x => `<tr><td>${new Date(x.date_evt).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })}</td><td>${esc(x.acteur || '')}<br><small class="doc-muted">${esc(x.role || '')}</small></td>
        <td>${esc(x.action)}</td><td>${esc(x.numero_permis || '')}</td><td>${esc(x.details || '')}</td></tr>`).join('')}</tbody></table>` : '<p class="doc-muted">Journal vide.</p>');
  } catch (e) { setHTML('aj-list', `<p style="color:#b91c1c;">❌ ${esc(e.message)}</p>`); }
}
// Database tools (these routes used to be opened in the address bar; they now need the administrator's token)
async function runTool(path, label) {
  setHTML('ad-out', `⏳ ${label}…`);
  try {
    const j = await apiJSON(path);
    let txt;
    if (path.includes('/api/version')) txt = `Serveur utilisé : ${API_BASE}\nVersion : ${j.version}\nAdministrateur configuré : ${j.admin_configured ? 'oui' : 'NON (ADMIN_USER / ADMIN_CODE manquants)'}\nTOKEN_SECRET : ${j.token_secret ? 'oui' : 'NON'}`;
    else if (path.includes('usage')) txt = `${j.files} document(s) scanné(s) · ${fmtSize(+j.bytes)} pour l'archive · base de données : ${fmtSize(+j.db_bytes)} (plan gratuit Supabase : 500 Mo)`;
    else if (path.includes('sync-status')) txt = (j.in_sync ? '✅ Les deux bases sont identiques.\n' : '⚠️ Différences entre la base locale et Supabase :\n') +
      Object.entries(j.status).map(([t, s]) => `${t} : local ${s.local_rows} · cloud ${s.cloud_rows}${s.missing_in_cloud.length ? ` · manquants dans le cloud : ${s.missing_in_cloud.length}` : ''}${s.missing_in_local.length ? ` · manquants en local : ${s.missing_in_local.length}` : ''}`).join('\n');
    else if (path.includes('bati-satellite')) { SAT.data = null; await loadSatellite(true); txt = SAT.data && SAT.data.available ? `✅ Recalculé : ${SAT.total.toLocaleString('fr-FR')} bâtiments analysés.` : '⚠️ ' + ((SAT.data && SAT.data.message) || 'indisponible'); }
    else txt = j.message || JSON.stringify(j, null, 1).slice(0, 1500);
    setHTML('ad-out', esc(txt));
  } catch (e) { setHTML('ad-out', `❌ ${esc(e.message)}`); }
}
document.querySelectorAll('#admin-dialog [data-atab]').forEach(b => b.addEventListener('click', () => setAdminTab(b.dataset.atab)));
document.querySelectorAll('[data-admin]').forEach(b => b.addEventListener('click', () => openAdmin()));
on('ad-close', 'click', () => $('admin-dialog').classList.remove('open'));
on('admin-dialog', 'click', (e) => { if (e.target === $('admin-dialog')) $('admin-dialog').classList.remove('open'); });
document.querySelectorAll('#admin-dialog [data-tool]').forEach(b => b.addEventListener('click', () => runTool(b.dataset.tool, b.textContent.trim())));

// Secret code fields: 👁️ shows / hides the code
document.querySelectorAll('[data-eye]').forEach(b => b.addEventListener('click', () => {
  const inp = $(b.dataset.eye); if (!inp) return;
  const show = inp.type === 'password';
  inp.type = show ? 'text' : 'password';
  b.classList.toggle('on', show);
  b.textContent = show ? '🙈' : '👁️';
  b.title = b.ariaLabel = show ? 'Masquer le code' : 'Afficher le code';
  inp.focus();
}));

// ---------- 15. Start ----------
setTab(false);
applyRole();
setLoginTab('personnel'); setCitizenMode('permit');
// Choose an up-to-date server, then load everything from it (the welcome screen shows meanwhile)
pickServer().then((s) => {
  if (s.none) setDataStatus('❌ Aucun serveur ne répond (ni sur cet ordinateur, ni en ligne). Démarrez server.js ou vérifiez Render.', 'error');
  else if (s.old) setDataStatus(`⚠️ Le serveur ${s.base} n'est pas à jour (ancien server.js) : remplacez-le et redémarrez / redéployez.`, 'error');
  else if (s.skipped) console.info(`MBANI: serveur utilisé ${s.base} (version ${s.version}).`);
  loadDistrictBounds();
  startSession();          // the public list loads behind; staff and unlocked owners see more
  refreshOverlays();
});
// Asked every time the site is opened or refreshed, unless an administrator is already signed in
if (!isStaffUser()) showWelcome(true);
