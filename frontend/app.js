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
// errors of OUR code are shown on screen. « Script error. » carries no detail: it comes from a script of another
// site (the automatic translator of Google, a map library…), the map keeps working, so it only goes to the console.
window.addEventListener('error', (e) => {
  const fromUs = !!e.filename && e.filename.startsWith(location.origin);
  if (!e.message || /^Script error\.?$/i.test(e.message) || (e.filename && !fromUs)) { console.warn('Erreur d\'un script externe (ignorée) :', e.message, e.filename || '', e.lineno || ''); return; }
  setDataStatus('⚠️ ' + e.message + (e.lineno ? ` (ligne ${e.lineno})` : ''), 'error');
});

// ---------- 2. Projections (WGS84 <-> UTM 32N) ----------
proj4.defs('EPSG:32632', '+proj=utm +zone=32 +datum=WGS84 +units=m +no_defs');
const toUTM = (lng, lat) => proj4('EPSG:4326', 'EPSG:32632', [lng, lat]);
const toWGS = (x, y) => proj4('EPSG:32632', 'EPSG:4326', [x, y]);
// Cameroon lies on two UTM zones: 32N (west of 12°E, Yaoundé) and 33N (east of 12°E). Plans may use either.
proj4.defs('EPSG:32633', '+proj=utm +zone=33 +datum=WGS84 +units=m +no_defs');
const toWGS33 = (x, y) => proj4('EPSG:32633', 'EPSG:4326', [x, y]);
// Some surveyors' software uses a Transverse Mercator centred on 12° E (the border of zones 32 and 33) with the
// UTM settings (k = 0.9996, X0 = 500 000 m). In Yaoundé its X is about 440 000 m instead of 777 000 m: read and converted too.
proj4.defs('MBANI:TM12', '+proj=tmerc +lat_0=0 +lon_0=12 +k=0.9996 +x_0=500000 +y_0=0 +datum=WGS84 +units=m +no_defs');
const toWGS12 = (x, y) => proj4('MBANI:TM12', 'EPSG:4326', [x, y]);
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
        constructible: !!d.derogation || !/non/i.test(status),
        maxCES: parsePOSLimit(d.ces_max, true),
        maxCOS: parsePOSLimit(d.cos_max, false),
        maxHeightM: parsePOSLimit(d.hauteur_max, false),
        raw: { ces: d.ces_max, cos: d.cos_max, h: d.hauteur_max }
      };
      r.derogation = d.derogation || null;
      r.pos_zone = `${d.zone_code} - ${d.zone_vocation || ''}${d.derogation ? ' · ' + (d.derogation.nature || 'Dérogation') + ' ' + d.derogation.acte_numero : ''}`;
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
  const zone = pos ? `POS ${pos.code}${r.derogation ? ' · ' + (r.derogation.nature === 'Dérogation' ? 'dérogation' : r.derogation.nature) : ''} · ${arrLabel}` : arrLabel;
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
  if (permCancelled(r)) return { isCompliant: ok, zoneUsed: zone, issuesList: issues, cancelled: true,
    badgeHTML: `<span style="background:#475569;color:#fff;padding:3px 8px;border-radius:4px;font-weight:bold;font-size:11px;white-space:nowrap;">🚫 PERMIS ANNULÉ</span>` };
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
  // several buildings on one parcel (MultiPolygon): the corners of each building, labelled "Bât. 2 · P3"
  const bldPts = (raw) => {
    const g = parseGeom(raw); if (!g) return [];
    const geoms = g.geometries || [g.geometry || g];
    const rings = geoms.flatMap(x => !x || !x.coordinates ? [] : x.type === 'Polygon' ? [x.coordinates[0]] : x.type === 'MultiPolygon' ? x.coordinates.map(p => p[0]) : []);
    if (rings.length < 2) return pts(raw);
    return rings.flatMap((ring, b) => ring.map((p, i) => { const ll = isUTM(p[0], p[1]) ? toWGS(p[0], p[1]) : p, [x, y] = toUTM(ll[0], ll[1]);
      return { index: i + 1, label: `Bât. ${b + 1} · P${i + 1}`, x: x.toFixed(4), y: y.toFixed(4) }; }));
  };
  const out = { parcel: pts(r.parcel_geom), building: bldPts(r.building_geom) };
  if (!out.parcel.length && !out.building.length) out.parcel = pts(combinedGeom(r));
  return out;
}

// ---------- 5. Map, basemaps & overlays ----------
// popups wide enough to read the distances and the checks
L.Popup.prototype.options.maxWidth = 380;
// zoom up to 22 (the images are enlarged beyond their last level instead of turning grey). Whole zoom
// levels only: a half level stretches every image tile by 1.4 and makes the satellite image blurry.
const map = L.map('map', { zoomControl: false, maxZoom: 22, zoomSnap: 1, zoomDelta: 1, wheelPxPerZoomLevel: 110 }).setView([3.848, 11.502], 12);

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

const tiles = (url, attribution, opts = {}) => L.tileLayer(url, { maxZoom: 22, maxNativeZoom: 19, attribution, ...opts });
// Google layers, all with the same settings; on high-resolution screens the tiles are asked at double
// definition (scale=2), so the image stays sharp
const HD = (window.devicePixelRatio || 1) > 1.3 ? '&scale=2' : '';
const google = (lyr) => tiles(`https://mt{s}.google.com/vt/lyrs=${lyr}&x={x}&y={y}&z={z}${HD}`, 'Map data © Google', { maxZoom: 22, maxNativeZoom: 20, subdomains: '0123', keepBuffer: 4 });
const baseLayers = {
  'Google Satellite': google('s'),
  'Google Satellite Hybrid': google('y'),
  'Google Maps (rues)': google('m'),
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
    l.bindPopup(() => infoPopup('', [['Zone Code', na(p.zone_name)], ['Vocation', na(p.zone_type)], ['CES Max', na(p.ces)], ['COS Max', na(p.cos)], ['Hauteur Max', na(p.hauteur_max) + 'm']])
      + (isStaffUser() && p.couche ? `<div style="margin-top:6px"><a href="#" onclick="zoneEdit('${p.couche}', ${+p.id}); return false;">${isAdmin() ? '✏️ Modifier la zone (révision) · historique' : '🕘 Historique de la zone'}</a></div>` : ''));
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
// a permit withdrawn by the Mayor (or cancelled) stays on the map, grey and dashed
const permCancelled = (r) => !!(r && (r.date_annulation || r.statut_permis === 'Annulé'));
const STYLE_CANCEL = {
  parcel: { color: '#64748b', weight: 2.5, dashArray: '6 5', fillColor: '#94a3b8', fillOpacity: .15 },
  building: { color: '#475569', weight: 2, dashArray: '4 4', fillColor: '#94a3b8', fillOpacity: .45 }
};
const cancelBanner = (r) => permCancelled(r) ? `<div style="background:#fee2e2;color:#991b1b;border-radius:6px;padding:5px 8px;margin:4px 0;font-weight:700">🚫 PERMIS ANNULÉ${r.date_annulation ? ' le ' + esc(fmtDay(fullDate(r.date_annulation)) || r.date_annulation) : ''}${r.motif_annulation ? `<div style="font-weight:400">${esc(r.motif_annulation)}</div>` : ''}</div>` : '';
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
  return `<div style="font-size:13px;"><strong style="color:${color};font-size:14px;">${title}</strong><br>${cancelBanner(r)}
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
        <strong>🏛️ Zone POS:</strong> ${d.zone_code} - ${d.zone_vocation}<br>${d.derogation ? derogLine(d.derogation) : ''}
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
      const l = L.geoJSON(geo, { style: (permCancelled(r) ? STYLE_CANCEL : STYLE)[kind], pane: PANE[kind] });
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
      <tbody>${pts.map(p => `<tr><td ${td}>${p.label || 'P' + p.index}</td><td ${td}>${p.x} m E</td><td ${td}>${p.y} m N</td></tr>`).join('')}</tbody></table>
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
        <label>Type de document<select id="doc-type">${DOCS.types.map(t => `<option value="${esc(t)}">${esc(t)}</option>`).join('')}</select></label>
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
  for (const [i, it] of files.entries()) {
    const f0 = it instanceof File ? it : it.f, type = it instanceof File ? $('doc-type').value : it.type, comment = it instanceof File ? $('doc-comment').value.trim() : (it.comment || '');
    st.innerHTML = `⏳ Envoi ${i + 1}/${files.length} : ${esc(f0.name)}…`;
    try {
      const f = await compressImage(f0, ($('doc-color') || {}).checked);
      if (f.size > DOCS.maxBytes) throw new Error(`trop lourd (${fmtSize(f.size)}, maximum ${fmtSize(DOCS.maxBytes)}). Pour un PDF, scannez en 150 dpi, noir et blanc.`);
      saved += Math.max(0, f0.size - f.size); sent += f.size;
      const res = await fetch(`${API_BASE}${t.base}/documents`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type_document: type, nom_fichier: f.name, mime_type: f.type || 'application/octet-stream',
          data_base64: await toBase64(f), commentaire: comment || null, auteur: author.trim() || null })
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || 'erreur ' + res.status);
      ok++;
    } catch (e) { st.innerHTML = `<span style="color:#b91c1c;">❌ ${esc(f0.name)} : ${esc(e.message)}</span>`; await refreshDocList(); return; }
  }
  st.innerHTML = `<span style="color:#15803d;">✅ ${ok} document(s) archivé(s) ${esc(t.label)} — ${fmtSize(sent)} enregistrés${saved > 50 * 1024 ? ` (${fmtSize(saved)} économisés par la compression)` : ''}.</span>`;
  if ($('doc-comment')) $('doc-comment').value = '';
  await refreshDocList();
  renderPermitRowsBadges();
  if (t.dossierId) { const d = DOS.list.find(x => x.dossier_id === t.dossierId); if (d) d.nb_docs = (d.nb_docs || 0) + ok; }
}
// ---- Documents of a NEW file: chosen now, kept in the page, sent when the file is saved ----
// (a document needs the number of the file, which exists only after "Enregistrer le dossier")
DOCS.pending = [];
function pendPanelHTML() {
  return `<div class="doc-form">
      <div class="doc-form-title">Joignez dès maintenant les pièces scannées : elles seront archivées avec le dossier quand vous cliquerez sur <b>💾 Enregistrer le dossier</b>.</div>
      <div class="doc-row">
        <label>Type de document<select id="pd-type">${DOCS.types.map(t => `<option value="${esc(t)}">${esc(t)}</option>`).join('')}</select></label>
        <label>Agent (nom)<input id="doc-author" maxlength="100" placeholder="ex. MBANI S." value="${esc(ss.get('mbani_agent') || AUTH.name || '')}"></label>
      </div>
      <label class="doc-wide">Commentaire (facultatif)<input id="pd-comment" maxlength="300" placeholder="ex. titre foncier, page 1/2"></label>
      <div class="doc-actions">
        <label class="doc-btn doc-btn-main">📷 Scanner avec la caméra<input id="pd-camera" type="file" accept="image/*" capture="environment" hidden></label>
        <label class="doc-btn">📁 Choisir un fichier (PDF / image)<input id="pd-file" type="file" accept="application/pdf,image/jpeg,image/png,image/webp,image/tiff" multiple hidden></label>
        <span class="doc-drop">ou glisser-déposer ici</span>
      </div>
      <label class="doc-check"><input id="doc-color" type="checkbox"> Garder la couleur (plus lourd ; utile pour les plans en couleur)</label>
      <div id="pd-list" class="pd-list"></div>
      <div id="doc-status" class="doc-status"></div>
    </div>`;
}
function pendAdd(files, type, comment) {
  files.forEach(f => {
    if (!/^(application\/pdf|image\/)/.test(f.type)) return;
    if (DOCS.pending.some(p => p.f === f)) return;
    DOCS.pending.push({ f, type: type || ($('pd-type') || {}).value || 'Autre', comment: comment ?? (($('pd-comment') || {}).value || '').trim() });
  });
  if ($('pd-comment') && comment === undefined) $('pd-comment').value = '';
  pendList();
}
function pendList() {
  const b = $('pd-list'); if (!b) return;
  b.innerHTML = DOCS.pending.length
    ? DOCS.pending.map((p, i) => `<div class="pd-item">📄 <b>${esc(p.type)}</b> · ${esc(p.f.name)} <small>(${fmtSize(p.f.size)}${p.comment ? ' · ' + esc(p.comment) : ''})</small><button type="button" title="Retirer" onclick="DOCS.pending.splice(${i},1);pendList()">✕</button></div>`).join('') +
      `<div class="doc-muted" style="font-size:11.5px">${DOCS.pending.length} document(s) en attente : ils seront envoyés à l'enregistrement du dossier.</div>`
    : '<p class="doc-muted">Aucun document joint pour l\'instant (titre foncier, CNI, plans, certificat d\'urbanisme, quittance…).</p>';
}
function pendInit() {
  ['pd-camera', 'pd-file'].forEach(id => on(id, 'change', (e) => { pendAdd([...e.target.files]); e.target.value = ''; }));
  const drop = $('doc-box');
  if (drop) {
    drop.addEventListener('dragover', (e) => { if (!DOS.cur || DOS.cur.dossier_id) return; e.preventDefault(); drop.classList.add('drag'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
    drop.addEventListener('drop', (e) => { if (!DOS.cur || DOS.cur.dossier_id) return; e.preventDefault(); drop.classList.remove('drag'); pendAdd([...e.dataTransfer.files]); });
  }
  pendList();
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
    </div>${derogPanelHTML({ parcelle_id: r.parcelle_id, pos: r.pos, derogation: r.derogation })}${permEditPanelHTML(r)}${cancelPanelHTML(r)}`;
}
// =====================================================================
// DEROGATIONS AND ZONE CHANGES
//  A plot in a non-constructible zone becomes constructible only through a legal act:
//   - Dérogation (one plot): Minister in charge of urbanism, on the reasoned opinion of the Mayor (law 2004/003, art. 24)
//   - Révision du POS (whole zone): arrêté préfectoral after deliberation of the municipal council (art. 39)
//  The act (authority, number, date, reason) is required and kept; an act can be withdrawn, never silently erased.
// =====================================================================
const DG_AUTH = {
  'Dérogation': 'Ministre chargé de l\'urbanisme (MINHDU), sur avis motivé du Maire – loi 2004/003, art. 24',
  'Révision du POS': 'Préfet (arrêté préfectoral après délibération du conseil municipal) – loi 2004/003, art. 39',
  'Décision de justice': 'Juridiction compétente',
  'Autre acte': ''
};
function derogLine(g) {
  return `<div style="background:#e0f2fe;border:1px solid #7dd3fc;border-radius:6px;padding:5px 7px;margin:4px 0;font-size:12px;color:#075985">
    ⚖️ <b>${esc(g.nature || 'Dérogation')}</b> n° ${esc(g.acte_numero)} du ${esc(fmtDay(fullDate(g.acte_date)))} – ${esc(g.autorite || '')}${g.vocation ? `<br>Vocation accordée : <b>${esc(g.vocation)}</b>` : ''}${g.ces || g.cos || g.hauteur ? `<br>Règles de l'acte : CES ${esc(g.ces || '—')} · COS ${esc(g.cos || '—')} · H ${esc(g.hauteur || '—')} m` : ''}</div>`;
}
function derogKey(t) { return t.parcelle_id ? 'p' + t.parcelle_id : 'd' + t.dossier_id; }
function derogPanelHTML(t) {
  if (!isStaffUser() || (!t.parcelle_id && !t.dossier_id)) return '';
  const k = derogKey(t), q = t.parcelle_id ? `parcelle_id=${t.parcelle_id}` : `dossier_id=${t.dossier_id}`;
  const nonC = t.pos && !t.pos.constructible && !t.derogation;
  setTimeout(() => derogLoad(k, q), 0);
  return `<div class="dg-panel" style="margin-top:12px;border-top:1px dashed #cbd5e1;padding-top:10px">
    <b>⚖️ Dérogation / acte rendant la parcelle constructible</b>
    ${nonC ? '<div class="doc-muted" style="margin:4px 0">Cette parcelle est en zone <b>non constructible</b>. Elle ne devient constructible que par un acte signé : dérogation du Ministre (art. 24) ou révision du POS (art. 39).</div>' : ''}
    <div id="dg-list-${k}" class="doc-muted" style="margin:6px 0">⏳…</div>
    ${isAdmin() ? `<button class="doc-btn" type="button" onclick="derogForm('${k}', '${q}')">➕ Enregistrer un acte (dérogation, révision…)</button>` : ''}
    <div id="dg-form-${k}" style="display:none;margin-top:8px"></div><div id="dg-st-${k}" style="margin-top:6px"></div></div>`;
}
async function derogLoad(k, q) {
  const box = $('dg-list-' + k); if (!box) return;
  try {
    const rows = await apiJSON('/api/derogations?' + q);
    box.innerHTML = rows.length ? rows.map(g => `<div style="border:1px solid ${g.statut === 'Active' ? '#7dd3fc' : '#e2e8f0'};background:${g.statut === 'Active' ? '#f0f9ff' : '#f8fafc'};border-radius:8px;padding:6px 8px;margin:4px 0;color:#0f172a">
        <b>${g.statut === 'Active' ? '✅' : '↩️'} ${esc(g.nature)} n° ${esc(g.acte_numero)}</b> du ${esc(fmtDay(fullDate(g.acte_date)))} · ${esc(g.autorite)}
        ${g.avis_maire_ref ? `<br><small>Avis du Maire : ${esc(g.avis_maire_ref)}</small>` : ''}${g.etude_technique ? `<br><small>Étude technique : ${esc(g.etude_technique)}</small>` : ''}
        <br><small>Motif : ${esc(g.motif)}</small>${g.vocation_accordee || g.ces || g.cos || g.hauteur ? `<br><small>Vocation : ${esc(g.vocation_accordee || '—')} · CES ${esc(g.ces || '—')} · COS ${esc(g.cos || '—')} · H ${esc(g.hauteur || '—')} m</small>` : ''}
        <br><small class="doc-muted">Saisi par ${esc(g.saisi_par || '')} le ${esc(fmtDay(fullDate(g.date_saisie)))}${g.statut !== 'Active' ? ` · retiré le ${esc(fmtDay(fullDate(g.date_retrait)))} : ${esc(g.motif_retrait || '')}` : ''}</small>
        ${g.statut === 'Active' && isAdmin() ? `<br><button class="doc-btn" type="button" style="margin-top:4px" onclick="derogRetirer(${g.derogation_id}, '${k}', '${q}')">↩️ Retirer cet acte</button>` : ''}</div>`).join('')
      : 'Aucun acte enregistré : la constructibilité suit la zone du POS / PDU.';
  } catch (e) { box.textContent = '—'; }
}
function derogForm(k, q) {
  const f = $('dg-form-' + k); if (!f) return;
  if (f.style.display === '') { f.style.display = 'none'; return; }
  f.style.display = '';
  const inp = (id, lbl, type = 'text', ph = '') => `<label style="font-size:12px">${lbl}<input id="dg-${id}-${k}" type="${type}" placeholder="${esc(ph)}" style="width:100%"></label>`;
  f.innerHTML = `<div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:6px 10px">
      <label style="font-size:12px">Nature de l'acte *<select id="dg-nature-${k}" onchange="$('dg-autorite-${k}').value = DG_AUTH[this.value] || ''" style="width:100%">
        ${Object.keys(DG_AUTH).map(n => `<option>${esc(n)}</option>`).join('')}</select></label>
      <label style="font-size:12px;grid-column:span 2">Autorité signataire *<input id="dg-autorite-${k}" value="${esc(DG_AUTH['Dérogation'])}" style="width:100%"></label>
      ${inp('num', "N° de l'acte (arrêté) *", 'text', 'ex. 000123/A/MINHDU')}${inp('date', "Date de l'acte *", 'date')}
      ${inp('avis', 'Réf. avis motivé du Maire', 'text', 'ex. lettre n° …/CUY')}${inp('etude', 'Étude technique (géotechnique, drainage…)', 'text', 'réf. du rapport')}
      ${inp('voc', 'Vocation accordée', 'text', 'ex. Habitat individuel')}${inp('ces', 'CES accordé', 'text', 'ex. 40 %')}${inp('cos', 'COS accordé', 'text', 'ex. 1,2')}${inp('h', 'Hauteur max (m)', 'text', 'ex. 9')}
    </div>
    <label style="font-size:12px;display:block;margin-top:6px">Motif / conditions de l'acte *<textarea id="dg-motif-${k}" rows="2" style="width:100%" placeholder="ex. terrain remblayé et drainé ; étude géotechnique favorable ; R+1 maximum"></textarea></label>
    <label style="font-size:12px;display:block;margin:6px 0"><input type="checkbox" id="dg-ok-${k}"> Je confirme que cet acte a été <b>signé par l'autorité compétente</b> et que sa copie sera jointe aux documents du dossier.</label>
    <div class="doc-muted" style="margin-bottom:6px">⚠️ En zone inondable ou de forte pente, une dérogation ne devrait suivre qu'une étude technique favorable (risque pour les vies).</div>
    <button class="doc-btn doc-btn-main" type="button" onclick="derogSave('${k}', '${q}')">💾 Enregistrer l'acte</button>`;
}
async function derogSave(k, q) {
  const v = (id) => ($(`dg-${id}-${k}`) || {}).value || '', st = $('dg-st-' + k);
  const body = { nature: v('nature'), autorite: v('autorite').trim(), acte_numero: v('num').trim(), acte_date: v('date'), avis_maire_ref: v('avis'), etude_technique: v('etude'),
    vocation_accordee: v('voc'), ces: v('ces'), cos: v('cos'), hauteur: v('h'), motif: v('motif').trim(), confirme: !!($(`dg-ok-${k}`) || {}).checked };
  const [kk, id] = q.split('='); body[kk] = +id;
  if (!body.autorite || !body.acte_numero || !body.acte_date || !body.motif) { st.innerHTML = '<span style="color:#b91c1c">❌ Autorité, numéro, date et motif de l\'acte sont obligatoires.</span>'; return; }
  if (!body.confirme) { st.innerHTML = '<span style="color:#b91c1c">❌ Cochez la confirmation : l\'acte doit être signé par l\'autorité compétente.</span>'; return; }
  st.innerHTML = '⏳ Enregistrement…';
  try {
    await apiJSON('/api/derogations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    st.innerHTML = '<span style="color:#15803d">✅ Acte enregistré : la parcelle est maintenant « constructible par dérogation ». N\'oubliez pas de joindre la copie de l\'arrêté aux documents.</span>';
    $('dg-form-' + k).style.display = 'none';
    derogAfter(k, q);
  } catch (e) { st.innerHTML = `<span style="color:#b91c1c">❌ ${esc(e.message)}</span>`; }
}
async function derogRetirer(id, k, q) {
  const motif = prompt('Pourquoi retirer cet acte ? (annulé par l\'autorité, erreur de saisie…)');
  if (!motif || !motif.trim()) return;
  const st = $('dg-st-' + k);
  try {
    await apiJSON(`/api/derogations/${id}/retirer`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ motif: motif.trim() }) });
    st.innerHTML = '<span style="color:#15803d">↩️ Acte retiré : la parcelle suit de nouveau sa zone.</span>';
    derogAfter(k, q);
  } catch (e) { st.innerHTML = `<span style="color:#b91c1c">❌ ${esc(e.message)}</span>`; }
}
function derogAfter(k, q) {
  derogLoad(k, q);
  for (const key in spatialCache) delete spatialCache[key];   // the check must read the new status
  if (typeof loadBuildingPermit === 'function') loadBuildingPermit().catch(() => {});
  if (typeof refreshOverlays === 'function') refreshOverlays();
}

// Zone of the POS / PDU: details, history, and change after a revision (administrator)
async function zoneEdit(couche, id) {
  let box = $('zone-modal');
  if (!box) {
    box = document.createElement('div'); box.id = 'zone-modal';
    box.style.cssText = 'position:fixed;inset:0;z-index:100000;background:rgba(15,23,42,.55);display:grid;place-items:center;padding:16px';
    box.onclick = (e) => { if (e.target === box) box.remove(); };
    document.body.appendChild(box);
  }
  box.innerHTML = '<div style="background:#fff;border-radius:14px;padding:18px;max-width:640px;width:100%">⏳ Lecture de la zone…</div>';
  let j;
  try { j = await apiJSON(`/api/zones/${couche}/${id}`); } catch (e) { box.innerHTML = `<div style="background:#fff;border-radius:14px;padding:18px">❌ ${esc(e.message)} <button class="doc-btn" onclick="$('zone-modal').remove()">Fermer</button></div>`; return; }
  const z = j.zone, adm = isAdmin();
  const fld = (k, lbl) => `<label style="font-size:12px">${lbl}<input data-zk="${k}" data-o="${esc(z[k] ?? '')}" value="${esc(z[k] ?? '')}" ${adm ? '' : 'disabled'} style="width:100%"></label>`;
  box.innerHTML = `<div style="background:#fff;border-radius:14px;padding:18px 20px;max-width:680px;width:100%;max-height:90vh;overflow:auto;box-shadow:0 20px 60px rgba(0,0,0,.4)">
    <div style="display:flex;justify-content:space-between;align-items:center"><h3 style="margin:0">🗺️ Zone ${esc(couche)} ${esc(z.Code || '')}</h3><button class="doc-btn" onclick="$('zone-modal').remove()">✕</button></div>
    <div class="doc-muted" style="margin:4px 0 10px">${z.ha} ha${j.parcelles !== null ? ` · ${j.parcelles} parcelle(s) enregistrée(s) dans cette zone` : ''}</div>
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:6px 10px">
      ${fld('Code', 'Code')}${fld('Vocation_1', 'Vocation (ex. Zone non constructible, Habitat…)')}${fld('CES', 'CES')}${fld('COS', 'COS')}${fld('Hauteur_m_', 'Hauteur max (m)')}</div>
    ${adm ? `<div style="margin-top:10px;padding:8px 10px;background:#fff7ed;border:1px solid #fdba74;border-radius:8px;font-size:12px">
        Une zone ne change que par une <b>révision du POS</b>, approuvée par <b>arrêté préfectoral après délibération du conseil municipal</b> (loi 2004/003, art. 39).
        Pour une seule parcelle, utilisez plutôt une <b>dérogation</b> (dans la fiche du permis ou du dossier). Le changement s'applique à <b>toutes</b> les parcelles de la zone.</div>
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:6px 10px;margin-top:8px">
        <label style="font-size:12px;grid-column:span 2">Autorité *<input id="zm-aut" value="Préfet du Mfoundi (arrêté préfectoral après délibération du conseil municipal)" style="width:100%"></label>
        <label style="font-size:12px">N° de l'arrêté *<input id="zm-num" style="width:100%"></label><label style="font-size:12px">Date *<input id="zm-date" type="date" style="width:100%"></label></div>
      <label style="font-size:12px;display:block;margin-top:6px">Motif *<textarea id="zm-motif" rows="2" style="width:100%" placeholder="ex. révision du POS de Yaoundé 4 : zone drainée, reclassée en habitat"></textarea></label>
      <label style="font-size:12px;display:block;margin:6px 0"><input type="checkbox" id="zm-ok"> Je confirme que la révision a été <b>approuvée par l'autorité compétente</b>.</label>
      <button class="doc-btn doc-btn-main" type="button" onclick="zoneSave('${couche}', ${id})">💾 Enregistrer la modification de la zone</button> <span id="zm-st"></span>` : ''}
    <h4 style="margin:14px 0 4px">🕘 Historique de la zone</h4>
    ${j.historique.length ? j.historique.map(h => `<div style="border-bottom:1px solid #e2e8f0;padding:4px 0;font-size:12px"><b>${esc(fmtDay(fullDate(h.date_modif)))}</b> · ${esc(h.auteur || '')} · arrêté ${esc(h.acte_numero || '')} du ${esc(fmtDay(fullDate(h.acte_date)))}<br>
        ${Object.keys(h.apres || {}).map(k2 => `${esc(k2)} : <s style="color:#991b1b">${esc(String((h.avant || {})[k2] ?? '—'))}</s> → <b style="color:#166534">${esc(String(h.apres[k2] ?? '—'))}</b>`).join('<br>')}<br><small>${esc(h.motif || '')}</small></div>`).join('')
      : '<div class="doc-muted" style="font-size:12px">Aucune modification : la zone est celle du POS / PDU approuvé.</div>'}
  </div>`;
}
async function zoneSave(couche, id) {
  const st = $('zm-st'), zone = {};
  document.querySelectorAll('#zone-modal [data-zk]').forEach(i => { if (i.value.trim() !== i.dataset.o) zone[i.dataset.zk] = i.value.trim(); });
  const body = { zone, autorite: $('zm-aut').value.trim(), acte_numero: $('zm-num').value.trim(), acte_date: $('zm-date').value, motif: $('zm-motif').value.trim(), confirme: $('zm-ok').checked };
  if (!Object.keys(zone).length) { st.innerHTML = '<span class="doc-muted">Aucun changement.</span>'; return; }
  if (!body.autorite || !body.acte_numero || !body.acte_date || !body.motif) { st.innerHTML = '<span style="color:#b91c1c">❌ Autorité, n°, date et motif obligatoires.</span>'; return; }
  if (!body.confirme) { st.innerHTML = '<span style="color:#b91c1c">❌ Cochez la confirmation.</span>'; return; }
  st.innerHTML = '⏳…';
  try {
    const r = await apiJSON(`/api/zones/${couche}/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    for (const key in spatialCache) delete spatialCache[key];
    if (typeof loadBuildingPermit === 'function') loadBuildingPermit().catch(() => {});
    if (typeof refreshOverlays === 'function') refreshOverlays();
    await zoneEdit(couche, id);
    const s2 = $('zm-st'); if (s2) s2.innerHTML = `<span style="color:#15803d">✅ ${r.changed} champ(s) modifié(s). Le contrôle des parcelles de la zone suit la nouvelle vocation.</span>`;
  } catch (e) { st.innerHTML = `<span style="color:#b91c1c">❌ ${esc(e.message)}</span>`; }
}
// ---------- Correcting a permit already granted (administrator) ----------
// Every field of the permit, its propriétaire and its parcel can be corrected later (typing error, new
// information…). The server keeps the old and the new values (historique) and updates the file of origin.
function permEditPanelHTML(r) {
  if (!isAdmin() || !r.permis_id || r._public) return '';
  return `<div style="margin-top:12px;border-top:1px dashed #cbd5e1;padding-top:10px">
      <button class="doc-btn" type="button" onclick="permEditForm(${r.permis_id})">✏️ Corriger la fiche complète (tous les champs)</button>
      <button class="doc-btn" type="button" onclick="permHistory(${r.permis_id})">🕘 Historique des corrections</button>
      <div id="pe-form-${r.permis_id}" style="display:none;margin-top:8px"></div>
      <div id="pe-st-${r.permis_id}" style="margin-top:6px"></div></div>`;
}
// nice labels for the usual columns; any other column is shown with its own name
const PE_NAMES = { numero_permis: 'N° du permis *', arrete_number: "N° de l'arrêté", issue_date: 'Date de délivrance', date_depot: 'Date de dépôt',
  expiry_date: "Date d'expiration", commission_date: 'Date de la commission', nature_travaux: 'Nature des travaux', usage_bati: 'Usage du bâti',
  nombre_planchers: 'Nombre de niveaux', etages_hors_sol: 'Étages hors sol', etages_sous_sol: 'Étages sous-sol', hauteur_construction: 'Hauteur (m)',
  architecte_responsable: 'Architecte', architect_onac_no: 'N° ONAC architecte', building_cost: 'Coût du bâtiment', cout_total_projet: 'Coût total du projet',
  nombre_places_parkings: 'Places de parking', recul_voies_publiques: 'Recul / voies publiques (m)', recul_limites_separatives: 'Recul / limites séparatives (m)',
  title_rec_no: 'N° titre / reçu', input_database_date: 'Date de saisie', status: 'Statut', nom_complet: 'Nom complet', telephone: 'Téléphone', nui: 'NUI',
  cni: 'CNI', email: 'E-mail', adresse: 'Adresse', sexe: 'Sexe', nationalite: 'Nationalité', plot_no: 'N° de lot / plot', titre_foncier: 'Titre foncier',
  quartier: 'Quartier', lieu_dit: 'Lieu-dit', cadastral_area: 'Superficie cadastrale', arrondissement: 'Arrondissement', lotissement: 'Lotissement',
  servitudes: 'Servitudes', num_lot: 'N° du lot', co_owners: 'Copropriétaires', prop_cert_no: 'N° certificat de propriété', prop_cert_date: 'Date certificat de propriété',
  cu_number: 'N° du certificat', num_dossier: 'N° du dossier CU', date_demande: 'Date de la demande', date_delivrance: 'Date de délivrance',
  date_expiration: "Date d'expiration", code_zone: 'Code de la zone', nom_zone: 'Nom de la zone', statut: 'Statut' };
const peLabel = (k) => PE_NAMES[k] || (k.charAt(0).toUpperCase() + k.slice(1)).replace(/_/g, ' ');
const PE_GROUP_TITLES = {};
async function permEditForm(id) {
  const f = $('pe-form-' + id), st = $('pe-st-' + id);
  if (!f) return;
  if (f.style.display === '' && f.innerHTML) { f.style.display = 'none'; f.innerHTML = ''; return; }
  st.innerHTML = '⏳ Lecture de la fiche complète…';
  let groups;
  try { groups = await apiJSON(`/api/permits/${id}/fiche`); } catch (e) { st.innerHTML = `<span style="color:#b91c1c">❌ ${esc(e.message)}</span>`; return; }
  st.innerHTML = '';
  const r = globalPermitData.find(x => x.permis_id === id) || {};
  const show = (c) => { const v = c.value; if (v === null || v === undefined) return ''; if (c.kind === 'date') return isoDay(v); if (c.kind === 'bool') return v ? 'true' : 'false'; return String(v); };
  const input = (g, c) => {
    const v = show(c), at = `data-g="${g.key}" data-k="${esc(c.name)}" data-o="${esc(v)}"`;
    if (c.kind === 'bool') return `<select ${at} style="width:100%"><option value=""${v === '' ? ' selected' : ''}>—</option><option value="true"${v === 'true' ? ' selected' : ''}>Oui</option><option value="false"${v === 'false' ? ' selected' : ''}>Non</option></select>`;
    if (c.kind === 'text' && (!c.maxlen || c.maxlen > 200)) return `<textarea ${at} rows="2" style="width:100%">${esc(v)}</textarea>`;
    const type = c.kind === 'date' ? 'date' : c.kind === 'num' ? 'number' : 'text';
    return `<input ${at} type="${type}"${type === 'number' ? ' step="any"' : ''}${c.maxlen ? ` maxlength="${c.maxlen}"` : ''} value="${esc(v)}" style="width:100%">`;
  };
  groups.forEach(g => { PE_GROUP_TITLES[g.key] = g.title; });
  f.style.display = '';
  f.innerHTML = `<input type="search" placeholder="🔎 Chercher un champ (ex. téléphone, titre, hauteur)…" oninput="permEditFilter(${id}, this.value)" style="width:100%;margin-bottom:6px">`
    + groups.map(g => `<fieldset class="pe-set" style="border:1px solid #e2e8f0;border-radius:8px;margin:6px 0;padding:6px 10px">
      <legend><b>${esc(g.title)}</b>${g.linked ? '' : ' <small class="doc-muted">(aucun encore : remplissez au moins le nom pour le créer)</small>'}</legend>
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:6px 10px">
      ${g.cols.map(c => `<label class="pe-f" data-s="${esc((peLabel(c.name) + ' ' + c.name).toLowerCase())}" style="font-size:12px">${esc(peLabel(c.name))}${input(g, c)}</label>`).join('')}
      </div></fieldset>`).join('')
    + `<div class="doc-muted" style="margin:4px 0">Tous les champs de la fiche peuvent être corrigés. Seuls les champs modifiés sont enregistrés ; l'ancienne valeur est gardée dans l'historique.${r.dossier_id ? ' Le dossier d\'origine est mis à jour aussi.' : ''} La parcelle et le bâtiment (bornes) se corrigent dans le dossier d'origine ou dans QGIS.</div>
    <button class="doc-btn doc-btn-main" type="button" onclick="permEditSave(${id})">💾 Enregistrer les corrections</button>
    <button class="doc-btn" type="button" onclick="permEditForm(${id})">Fermer</button>`;
}
function permEditFilter(id, q) {
  q = q.trim().toLowerCase();
  document.querySelectorAll(`#pe-form-${id} .pe-f`).forEach(l => { l.style.display = !q || l.dataset.s.includes(q) ? '' : 'none'; });
}
async function permEditSave(id) {
  const st = $('pe-st-' + id), body = {};
  let n = 0;
  document.querySelectorAll(`#pe-form-${id} [data-k]`).forEach(i => {
    const v = i.value.trim();
    if (v !== i.dataset.o) { (body[i.dataset.g] = body[i.dataset.g] || {})[i.dataset.k] = v; n++; }
  });
  if (!n) { st.innerHTML = '<span class="doc-muted">Aucun changement.</span>'; return; }
  if (body.permis && 'numero_permis' in body.permis && !body.permis.numero_permis) { st.innerHTML = '<span style="color:#b91c1c">❌ Le N° du permis ne peut pas être vide.</span>'; return; }
  if (body.proprietaire && 'nom_complet' in body.proprietaire && !body.proprietaire.nom_complet) { st.innerHTML = '<span style="color:#b91c1c">❌ Le nom du propriétaire ne peut pas être vide.</span>'; return; }
  st.innerHTML = '⏳ Enregistrement…';
  try {
    const j = await apiJSON(`/api/permits/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (DOS.loaded) loadDossiers && loadDossiers().catch(() => {});
    permRefreshAfter(id, `✅ ${j.changed || 0} correction(s) enregistrée(s) dans Supabase.${(j.notes || []).map(x => '<br><small>' + esc(x) + '</small>').join('')}`);
  } catch (e) { st.innerHTML = `<span style="color:#b91c1c">❌ ${esc(e.message)}</span>`; }
}
async function permHistory(id) {
  const st = $('pe-st-' + id); if (!st) return;
  st.innerHTML = '⏳…';
  try {
    const rows = await apiJSON(`/api/permits/${id}/modifications`);
    if (!rows.length) { st.innerHTML = '<span class="doc-muted">Aucune correction enregistrée pour ce permis.</span>'; return; }
    st.innerHTML = '<div style="max-height:260px;overflow:auto;font-size:12px">' + rows.map(m => `<div style="border-bottom:1px solid #e2e8f0;padding:4px 0">
      <b>${esc(fmtDay(fullDate(m.date_modif)) || '')}</b> · ${esc(m.auteur || '')}<br>
      ${Object.keys(m.apres || {}).map(k => `${esc((PE_GROUP_TITLES[k.split('.')[0]] || { permis: 'Permis', proprietaire: 'Propriétaire', terrain: 'Propriétaire du terrain', personne: 'Demandeur', parcelle: 'Parcelle', cu: 'Certificat d\'urbanisme' }[k.split('.')[0]] || '') + ' – ' + peLabel(k.split('.').slice(1).join('.')))} : <s style="color:#991b1b">${esc(String((m.avant || {})[k] ?? '—'))}</s> → <b style="color:#166534">${esc(String(m.apres[k] ?? '—'))}</b>`).join('<br>')}</div>`).join('') + '</div>';
  } catch (e) { st.innerHTML = `<span style="color:#b91c1c">❌ ${esc(e.message)}</span>`; }
}
// ---- cancel a permit already granted (administrator) ----
function cancelPanelHTML(r) {
  const off = permCancelled(r), id = r.permis_id, fromFile = !!r.dossier_id;
  let h = off ? `<div style="margin-top:10px;background:#fee2e2;border:1px solid #fca5a5;border-radius:10px;padding:10px 12px;color:#7f1d1d">
      <b style="font-size:15px">🚫 Permis annulé${r.date_annulation ? ' le ' + esc(fmtDay(fullDate(r.date_annulation)) || r.date_annulation) : ''}</b>
      ${r.motif_annulation ? `<div style="margin-top:4px"><b>Motif :</b> ${esc(r.motif_annulation)}</div>` : ''}
      ${r.arrete_annulation ? `<div><b>Arrêté / décision :</b> ${esc(r.arrete_annulation)}</div>` : ''}
      ${r.annule_par ? `<div class="doc-muted">Enregistré par ${esc(r.annule_par)}</div>` : ''}</div>` : '';
  if (!isAdmin()) return h;
  if (off) return h + `<div style="margin-top:8px"><button class="doc-btn" type="button" onclick="permRestore(${id})">↺ Rétablir le permis (annuler l'annulation)</button> <span id="pc-st-${id}"></span></div>`;
  return h + `<div style="margin-top:12px;border-top:1px dashed #cbd5e1;padding-top:10px">
      <b>Annuler ce permis</b> <small class="doc-muted">(administrateur)</small>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px">
        <button class="doc-btn dos-refuse" type="button" onclick="permCancelForm(${id}, 'retrait')">🚫 Retirer / annuler le permis (décision du Maire)</button>
        ${fromFile ? `<button class="doc-btn" type="button" onclick="permCancelForm(${id}, 'erreur')">↩️ Annuler l'accord (erreur de saisie)</button>` : ''}
      </div>
      <div id="pc-form-${id}" style="display:none;margin-top:8px"></div>
      <div id="pc-st-${id}" style="margin-top:6px"></div></div>`;
}
function permCancelForm(id, kind) {
  const f = $('pc-form-' + id); if (!f) return;
  const today = new Date().toISOString().slice(0, 10);
  f.style.display = '';
  f.innerHTML = kind === 'retrait'
    ? `<div class="doc-muted" style="margin-bottom:6px">Le permis reste dans la base, marqué <b>ANNULÉ</b> (gris et pointillé sur la carte, retiré des statistiques des permis accordés). Il pourra être rétabli.</div>
       <label>Date de l'annulation <input type="date" id="pc-date-${id}" value="${today}"></label>
       <label style="display:block;margin-top:6px">N° de l'arrêté / de la décision <small>(facultatif)</small><input id="pc-arr-${id}" style="width:100%" maxlength="60"></label>
       <label style="display:block;margin-top:6px">Motif <textarea id="pc-mot-${id}" rows="2" style="width:100%" maxlength="500" placeholder="ex. construction hors des limites de la parcelle, fausse déclaration, demande du Maire…"></textarea></label>
       <button class="doc-btn dos-refuse" type="button" style="margin-top:6px" onclick="permCancel(${id})">🚫 Confirmer l'annulation du permis</button>`
    : `<div class="doc-muted" style="margin-bottom:6px">À utiliser si le permis a été accordé <b>par erreur</b>. Le permis (et la parcelle créée depuis les bornes du dossier) sont retirés du registre des permis ; une copie complète est gardée. Le dossier revient <b>« En attente »</b> avec toutes ses données et ses documents, pour être décidé à nouveau.</div>
       <label style="display:block">Motif <textarea id="pc-mot-${id}" rows="2" style="width:100%" maxlength="500" placeholder="ex. mauvais N° de permis saisi, mauvais dossier accordé…"></textarea></label>
       <button class="doc-btn" type="button" style="margin-top:6px" onclick="permUndo(${id})">↩️ Confirmer : annuler l'accord</button>`;
  setTimeout(() => $('pc-mot-' + id) && $('pc-mot-' + id).focus(), 50);
}
async function permCancel(id) {
  const st = $('pc-st-' + id), motif = $('pc-mot-' + id).value.trim();
  if (!motif) { st.innerHTML = '<span style="color:#b91c1c">❌ Indiquez le motif.</span>'; return; }
  const r = globalPermitData.find(x => x.permis_id === id);
  if (!confirm(`Annuler le permis ${r ? r.numero_permis : id} ?`)) return;
  st.innerHTML = '⏳ Enregistrement…';
  try {
    const j = await apiJSON(`/api/permits/${id}/annuler`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ motif, date: $('pc-date-' + id).value, arrete: $('pc-arr-' + id).value.trim() }) });
    globalPermitData.filter(x => x.permis_id === id).forEach(x => Object.assign(x, { date_annulation: j.date_annulation, motif_annulation: j.motif_annulation, arrete_annulation: j.arrete_annulation, annule_par: j.annule_par, statut_permis: 'Annulé' }));
    permRefreshAfter(id, `✅ Permis ${esc(j.numero_permis || '')} annulé.`);
  } catch (e) { st.innerHTML = `<span style="color:#b91c1c">❌ ${esc(e.message)}</span>`; }
}
async function permRestore(id) {
  const st = $('pc-st-' + id);
  if (!confirm('Rétablir ce permis (il redevient un permis délivré valable) ?')) return;
  st.innerHTML = '⏳…';
  try {
    await apiJSON(`/api/permits/${id}/retablir`, { method: 'POST' });
    globalPermitData.filter(x => x.permis_id === id).forEach(x => Object.assign(x, { date_annulation: null, motif_annulation: null, arrete_annulation: null, annule_par: null, statut_permis: 'Délivré' }));
    permRefreshAfter(id, '✅ Permis rétabli.');
  } catch (e) { st.innerHTML = `<span style="color:#b91c1c">❌ ${esc(e.message)}</span>`; }
}
async function permUndo(id) {
  const st = $('pc-st-' + id), motif = $('pc-mot-' + id).value.trim();
  if (!motif) { st.innerHTML = '<span style="color:#b91c1c">❌ Indiquez le motif.</span>'; return; }
  const r = globalPermitData.find(x => x.permis_id === id);
  if (!confirm(`Annuler l'accord du permis ${r ? r.numero_permis : id} ?\n\nLe permis sera retiré du registre des permis (une copie est gardée) et le dossier reviendra « En attente ».`)) return;
  st.innerHTML = '⏳ Annulation de l\'accord…';
  try {
    const j = await apiJSON(`/api/permits/${id}/annuler-accord`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ motif }) });
    if (j.dossier) { const k = DOS.list.findIndex(x => x.dossier_id === j.dossier.dossier_id); if (k >= 0) DOS.list[k] = j.dossier; else DOS.list.push(j.dossier); }
    closeModal();
    await loadBuildingPermit();
    renderDossierLayer(); updateDossierCount(); if (analysisOpen()) refreshAnalysis();
    setDataStatus(`↩️ Accord annulé : le dossier ${j.dossier ? esc(j.dossier.numero_dossier || '') : ''} est de nouveau « En attente »${j.parcel_removed ? ' (parcelle retirée aussi)' : ''}.`, 'ok');
    setTimeout(() => setDataStatus(''), 7000);
  } catch (e) { st.innerHTML = `<span style="color:#b91c1c">❌ ${esc(e.message)}</span>`; }
}
// redraw the map, the table and the open details after a change
function permRefreshAfter(id, msg) {
  try { const keep = globalPermitData.findIndex(x => x.permis_id === id); loadBuildingPermit().then(() => { const i = globalPermitData.findIndex(x => x.permis_id === id); if (i >= 0) showDetails(i); setHTML('pc-st-' + id, `<span style="color:#15803d">${msg}</span>`); }); }
  catch (e) {}
  if (analysisOpen()) refreshAnalysis();
}

// ---------- 9d. Register of files received (separate from the authorised permits) ----------
// Every file deposited at the town hall is written here (⏳ En attente). The Mayor's decision:
//   ✖ Refusé  -> the file stays in this register, with its reason
//   ✔ Accordé -> the server writes the permit automatically into the main tables of Supabase
// Staff see the whole register (and a map layer); a citizen sees only his own files.
const DOS = { list: [], loaded: false, f: { statut: 'En attente', annee: 'all', arr: 'all', q: '' }, cur: null, layer: L.layerGroup() };
layersCtl.addOverlay(DOS.layer, 'Dossiers déposés (en attente / refusés)');
const DOS_COLOR = { 'En attente': '#d97706', 'Refusé': '#b91c1c' };
const dosBadge = (d) => decisionBadge({ _dossier: true, decision: d.decision }) + (d.local ? ' <span class="loc-badge" title="Enregistré dans la base locale de ce poste : pas encore dans Supabase">💾 local</span>' : '');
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
// popup of a file on the map: who, status, documents, and the actions
const dosPopup = (d) => `<div style="font-size:13px;"><b>Dossier ${esc(d.numero_dossier || '')}</b><br>${dosBadge(d)}<br>${esc(d.proprietaire_nom)}${d.quartier ? ' · ' + esc(d.quartier) : ''}<br>
  Déposé le ${fmtDay(fullDate(d.date_depot))}${d.decision === 'En attente' ? ` · ${waitDays(d)} j d'attente` : ''}${d.nb_docs ? `<br>📎 ${d.nb_docs} document(s) scanné(s)` : ''}<br>
  <a href="#" onclick="openDossiers(${d.dossier_id}); return false;">📂 Ouvrir le dossier</a>${d.local ? ` · <a href="#" onclick="openDossiers(${d.dossier_id}); setTimeout(() => syncDossier(${d.dossier_id}), 300); return false;">☁️ Envoyer dans Supabase</a>` : ''}</div>`;
function renderDossierLayer() {
  DOS.layer.clearLayers();
  if (!isStaffUser()) return;
  // like the permits: plot outlined, building filled; a click opens the file
  DOS.list.filter(d => d.parcelle_geojson && DOS_COLOR[d.decision]).forEach(d => {
    plotRings(d.parcelle_geojson).forEach(r => L.polygon(r.map(([lng, lat]) => [lat, lng]), { color: DOS_COLOR[d.decision], weight: 2.5, dashArray: d.local ? '2 5' : '6 4', fillColor: '#fde047', fillOpacity: .15 }).bindPopup(dosPopup(d)).addTo(DOS.layer));
  });
  DOS.list.filter(d => d.batiment_geojson && DOS_COLOR[d.decision]).forEach(d => {
    plotRings(d.batiment_geojson).forEach(r => L.polygon(r.map(([lng, lat]) => [lat, lng]), { color: '#991b1b', weight: 1.5, fillColor: '#ef4444', fillOpacity: .55 }).bindPopup(dosPopup(d)).addTo(DOS.layer));
  });
  DOS.list.filter(d => d.lat && d.lng && DOS_COLOR[d.decision]).forEach(d => {
    L.circleMarker([+d.lat, +d.lng], { radius: 7, color: '#fff', weight: 2, fillColor: DOS_COLOR[d.decision], fillOpacity: .95 })
      .bindPopup(dosPopup(d))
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
  renderDossierLayer();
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
      <select id="dos-annee"><option value="all">Toutes les années</option>${yrs.map(y => `<option value="${y}"${String(y) === f.annee ? ' selected' : ''}>${y}</option>`).join('')}</select>
      <select id="dos-arr"><option value="all">Tous les arrondissements</option>${[1, 2, 3, 4, 5, 6, 7].map(n => `<option value="${n}"${String(n) === f.arr ? ' selected' : ''}>Yaoundé ${n}</option>`).join('')}</select>
      <button class="doc-btn doc-btn-main" type="button" onclick="openDossier('new')">➕ Nouveau dossier</button>
    </div>
    ${DOS.error && !DOS.loaded ? `<p style="color:#b91c1c;">❌ Registre indisponible : ${esc(DOS.error)}</p>` : ''}
    <div class="table-scroll dos-scroll"><table class="an-table dos-table">
      <thead><tr><th>N° dossier</th><th>Dépôt</th><th>Propriétaire</th><th>Localisation</th><th>Projet</th><th>Statut</th><th>📎</th><th></th></tr></thead>
      <tbody>${rows.map(d => `<tr onclick="openDossier(${d.dossier_id})">
        <td><b>${esc(d.numero_dossier || '')}</b></td><td>${fmtDay(fullDate(d.date_depot))}</td><td>${esc(d.proprietaire_nom)}</td>
        <td>${esc(d.arrondissement || '—')}${d.quartier ? '<br><small class="doc-muted">' + esc(d.quartier) + '</small>' : ''}${d.lat ? ' 📍' : ''}</td>
        <td>${esc([d.nature_travaux, d.usage_bati].filter(Boolean).join(' · ') || '—')}</td>
        <td>${dosBadge(d)}<br><small class="doc-muted">${d.decision === 'En attente' ? `depuis ${waitDays(d)} j` : d.decision === 'Accordé' ? 'permis ' + esc(d.numero_permis || '') : fmtDay(fullDate(d.date_decision))}</small></td>
        <td>${d.nb_docs || ''}</td>
        <td onclick="event.stopPropagation()">${d.decision === 'Accordé' ? '' : d.local
          ? `<button type="button" class="dos-quick" onclick="openDossier(${d.dossier_id}); setTimeout(() => syncDossier(${d.dossier_id}), 200)" title="Envoyer ce dossier (et ses documents) dans Supabase">☁️ Envoyer</button>`
          : isAdmin() ? `<button type="button" class="dos-quick ok" onclick="dosQuickAccord(${d.dossier_id})" title="Accorder le permis : il est enregistré dans la base des permis (Supabase)">✔ Accorder</button>` : ''}</td></tr>`).join('') || `<tr><td colspan="8" class="muted">Aucun dossier pour ce choix.</td></tr>`}</tbody>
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
  ['Projet', [['nature_travaux', 'Nature des travaux', 'nature'], ['usage_bati', 'Usage'], ['nombre_niveaux', 'Niveaux (ex. R+2)'], ['hauteur_m', 'Hauteur du bâtiment (m)', 'height'], ['cout_estime', 'Coût estimé'], ['architecte', 'Architecte']]]
];
const NATURES = ['Construction neuve', 'Extension', 'Surélévation', 'Réhabilitation', 'Clôture', 'Démolition / reconstruction'];
function fieldHTML([k, label, type], d, ro) {
  const v = d[k] ?? '', dis = ro ? ' disabled' : '';
  if (type === 'arr') return `<label>${label}<select id="df-${k}"${dis}><option value="">—</option>${[1, 2, 3, 4, 5, 6, 7].map(n => `<option value="Yaoundé ${n}"${v === 'Yaoundé ' + n ? ' selected' : ''}>Yaoundé ${n}</option>`).join('')}</select></label>`;
  if (type === 'nature') return `<label>${label}<input id="df-${k}" list="df-natures" value="${esc(v)}"${dis}></label>`;
  if (type === 'height') return `<label>${label}<input id="df-${k}" type="number" min="0" max="300" step="0.1" inputmode="decimal" placeholder="vide = 3 m par niveau" value="${esc(v)}"${dis}></label>`;
  if (type === 'date') return `<label>${label}<input id="df-${k}" type="date" value="${isoDay(v) || (d.dossier_id ? '' : isoDay(new Date().toISOString()))}"${dis}></label>`;
  return `<label>${label}<input id="df-${k}"${type === 'number' ? ' type="number" min="0" step="any"' : ''} value="${esc(v)}"${dis}></label>`;
}
async function openDossier(id) {
  const isNew = id === 'new';
  let d = isNew ? { decision: 'En attente' } : DOS.list.find(x => x.dossier_id === id);
  if (!d) { renderDossierList(); return; }
  DOS.cur = { ...d };
  const staff = isStaffUser(), ro = !staff || (d.decision === 'Accordé' && !isAdmin()) || !!d.local;
  setHTML('dos-body', `
    <div class="cv-head">
      ${staff ? '<button class="btn-details" type="button" onclick="renderDossierList()">← Registre</button>' : ''}
      <h3>${isNew ? '➕ Nouveau dossier' : `Dossier ${esc(d.numero_dossier || '')}`} ${isNew ? '' : dosBadge(d)}</h3>
      <button class="btn-details" type="button" onclick="closeDossiers()">✕</button></div>
    ${d.local ? `<div class="loc-banner">💾 Ce dossier a été enregistré dans la <b>base locale</b> de ce poste (Supabase était injoignable). Il est affiché sur la carte, avec ses documents, mais il n'est pas encore dans Supabase.
      <button type="button" class="btn-details" onclick="syncDossier(${d.dossier_id})">☁️ Confirmer et envoyer dans Supabase</button><span id="sync-st"></span></div>` : ''}
    ${isNew ? '' : `<div class="dec-view">
      <div><span>Dépôt</span>${fmtDay(fullDate(d.date_depot))}</div>
      <div><span>${d.decision === 'En attente' ? 'En attente depuis' : 'Délai de décision'}</span>${waitDays(d) ?? '—'} jour(s)</div>
      <div><span>Décision</span>${d.date_decision ? fmtDay(fullDate(d.date_decision)) : '—'}</div>
      ${d.decision === 'Accordé' ? `<div><span>Permis de construire</span><b>${esc(d.numero_permis || '')}</b>${staff ? ` · <a href="#" onclick="showPermitFromDossier(${d.permis_id}); return false;">voir le permis</a>` : ''}</div>` : ''}
      ${d.motif_decision ? `<div class="dec-motif"><span>${d.decision === 'Refusé' ? 'Motif du refus' : 'Observation'}</span>${esc(d.motif_decision)}</div>` : ''}
    </div>`}
    ${d.decision === 'Accordé' && isAdmin() ? `<div class="loc-banner" style="background:#eff6ff;border-color:#93c5fd;color:#1e3a8a">✏️ Ce dossier est <b>accordé</b>, mais vous pouvez encore le <b>corriger</b> (nom, téléphone, bornes, bâtiment…). Chaque correction est recopiée dans le <b>permis</b> ${esc(d.numero_permis || '')} (Supabase) et gardée dans l'historique. Pour changer le N° du permis ou l'arrêté : <a href="#" onclick="showPermitFromDossier(${d.permis_id}); return false;">ouvrir le permis</a> → ✏️ Corriger le permis.</div>` : ''}
    <div class="dos-form">
      ${DOS_FORM.map(([g, fs]) => `<fieldset><legend>${g}</legend>${fs.map(f => fieldHTML(f, d, ro)).join('')}</fieldset>`).join('')}
      <fieldset class="dos-geo"><legend>Localisation</legend>
        <div class="dos-loc"><span id="df-loc">${d.lat ? locText(+d.lat, +d.lng) : 'Pas encore placé sur la carte'}</span>
        ${ro ? '' : `<button class="btn-details" type="button" onclick="pickDossierPoint()">🗺️ Cliquer sur la carte</button>
          <button class="btn-details" type="button" onclick="gpsDossierPoint()">📡 Ma position GPS</button>`}
        ${d.lat ? `<button class="btn-details" type="button" onclick="zoomDossier()">🔎 Voir sur la carte</button>` : ''}</div>
        <div class="dos-bornes">
          <label>▭ Bornes de la parcelle (une borne par ligne) <small style="font-weight:400;color:#64748b">— ou laissez vide et utilisez 📷 le plan scanné</small>
            <textarea id="df-coords" rows="6" spellcheck="false"${ro ? ' disabled' : ''} placeholder="X  Y en mètres (UTM 32N, ou 33N : converti automatiquement), une borne par ligne, ex. :&#10;776100.7  425449.9&#10;776125.3  425452.1&#10;776122.8  425430.6&#10;776098.4  425428.0&#10;&#10;ou latitude, longitude : 3.845485, 11.486030&#10;Plusieurs polygones : une ligne vide entre eux (le WKT de QGIS est accepté)">${esc(plotToText(d.parcelle_geojson))}</textarea></label>
          ${ro ? (d.parcelle_geojson ? '<button class="btn-details" type="button" onclick="traceDossierPlot(true, true)">📐 Voir la parcelle, le bâtiment et l\'analyse</button>' : '')
               : ''}
          <label class="dos-bati-lbl">🏠 Coins du bâtiment — emprise au sol (facultatif)
            <textarea id="df-bati" rows="4" spellcheck="false"${ro ? ' disabled' : ''} placeholder="Même format que la parcelle : X  Y, un coin par ligne.&#10;Plusieurs bâtiments : une ligne vide entre eux.&#10;ex. :&#10;776105.2  425445.0&#10;776118.9  425446.3&#10;776117.6  425434.1&#10;776103.8  425432.9">${esc(plotToText(d.batiment_geojson))}</textarea></label>
          ${ro ? ''
               : '<span class="bh-btns"><button class="btn-details sc-open" type="button" onclick="scOpen()" title="Ouvrir le scan du plan, cliquer les bornes puis les coins du bâtiment">📷 Lire le bâtiment sur le plan scanné</button><button class="btn-details" type="button" onclick="bhOpen()" title="Calculer les coins du bâtiment à partir des bornes de la parcelle et des cotes du plan de masse">🧭 Par les cotes du plan</button></span><div id="bh-box" class="bh-box"></div><button class="btn-details dos-trace" type="button" onclick="traceDossierPlot(true)">📐 Tracer la parcelle et le bâtiment, analyser le site</button>'}
        </div>
        <div id="df-site" class="dos-site">${d.zone_code ? `<b>Zone enregistrée :</b> ${esc(d.zone_code)} – ${esc(d.zone_vocation || '')}` : ''}</div>
      </fieldset>
      ${staff ? `<label class="dos-wide">Observations internes<input id="df-observations" maxlength="500" value="${esc(d.observations || '')}"${ro ? ' disabled' : ''}></label>` : ''}
      <datalist id="df-natures">${NATURES.map(n => `<option value="${esc(n)}">${n}</option>`).join('')}</datalist>
    </div>
    ${isNew && staff ? `<h4 class="sat-h">⚖️ Statut du dossier à l'enregistrement</h4>
      <div class="ns-box">
        <div class="ns-chips">
          <label><input type="radio" name="ns" value="En attente" checked onchange="nsShow()"> ⏳ En attente</label>
          ${isAdmin() ? `<label><input type="radio" name="ns" value="Accordé" onchange="nsShow()"> ✔ Accordé</label>
          <label><input type="radio" name="ns" value="Refusé" onchange="nsShow()"> ✖ Refusé</label>` : ''}
        </div>
        <div id="ns-acc" class="dec-form" style="display:none">
          <label>N° du permis de construire *<input id="ns-num" placeholder="ex. 245/PC/CUY/Y4/2026"></label>
          <label>N° de l'arrêté<input id="ns-arrete"></label>
          <label>Date de la décision<input id="ns-date" type="date" value="${isoDay(new Date().toISOString())}"></label>
          <p class="doc-muted dec-wide">À l'enregistrement, le permis est créé directement dans Supabase (base des permis), avec sa parcelle, son bâtiment et ses documents.</p>
        </div>
        <div id="ns-ref" class="dec-form" style="display:none">
          <label class="dec-wide">Motif du refus *<input id="ns-motif" maxlength="500" placeholder="ex. parcelle en zone inondable"></label>
          <label>Date de la décision<input id="ns-rdate" type="date" value="${isoDay(new Date().toISOString())}"></label>
        </div>
        ${isAdmin() ? '' : '<p class="doc-muted">Le dossier est enregistré « En attente » ; l\'administrateur l\'accordera ou le refusera.</p>'}
      </div>` : ''}
    ${ro ? '' : `<div class="dos-actions"><button class="doc-btn doc-btn-main" type="button" onclick="saveDossier()">💾 ${isNew ? 'Enregistrer le dossier' : 'Enregistrer les modifications'}</button><span id="dos-status" class="doc-status"></span></div>`}
    ${!isNew && isAdmin() && d.decision !== 'Accordé' ? `
      <h4 class="sat-h" id="dd-anchor">⚖️ Décision du Maire</h4>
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
          <p class="doc-muted dec-wide">Le propriétaire et le permis sont créés dans la base des permis (Supabase), puis copiés dans la base locale. Les documents scannés suivent le permis. Si les bornes ont été saisies, la parcelle est enregistrée aussi ; sinon, dessinez-la dans QGIS.</p>
        </div>
        <div id="dd-status" class="doc-status"></div>
      </div>` : ''}
    <h4 class="sat-h">📎 Documents scannés du dossier</h4><div id="doc-box">${isNew ? pendPanelHTML() : docPanelHTML(dossierTarget(d), staff && (d.decision !== 'Accordé' || isAdmin()))}</div>
    ${!isNew && staff && d.parcelle_geojson ? derogPanelHTML({ dossier_id: d.dossier_id }) : ''}`);
  if (!isNew && !d.local) loadDocuments(dossierTarget(d));
  else if (d.local) setHTML('doc-box', `<p class="doc-muted">${d.nb_docs || 0} document(s) gardé(s) dans la base locale : ils partiront dans Supabase avec le dossier.</p>`);
  // the plot of a saved file stays drawn on the map
  if (!isNew && d.parcelle_geojson) setTimeout(() => traceDossierPlot(false, true).catch(() => {}), 50);
  else { DOCS.pending = []; pendInit(); }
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
  if (DOS.cur.batiChanged) o.batiment = DOS.cur.batiment || null;
  return o;
}
function nsShow() {
  const v = (document.querySelector('input[name="ns"]:checked') || {}).value;
  if ($('ns-acc')) $('ns-acc').style.display = v === 'Accordé' ? '' : 'none';
  if ($('ns-ref')) $('ns-ref').style.display = v === 'Refusé' ? '' : 'none';
  const b = document.querySelector('.dos-actions .doc-btn-main');
  if (b && !DOS.cur.dossier_id) b.textContent = v === 'Accordé' ? '💾 Enregistrer et accorder le permis' : v === 'Refusé' ? '💾 Enregistrer le dossier refusé' : '💾 Enregistrer le dossier';
}
async function saveDossier() {
  const st = $('dos-status'), body = readDossierForm(), isNew = !DOS.cur.dossier_id;
  if (!body.proprietaire_nom) { st.innerHTML = '<span style="color:#b91c1c;">❌ Le nom du propriétaire est obligatoire.</span>'; return; }
  // status chosen for a new file (En attente / Accordé / Refusé), checked before anything is saved
  const ns = isNew ? ((document.querySelector('input[name="ns"]:checked') || {}).value || 'En attente') : null;
  const nsv = ns === 'Accordé' ? { num: $('ns-num').value.trim(), arrete: $('ns-arrete').value.trim(), date: $('ns-date').value }
    : ns === 'Refusé' ? { motif: $('ns-motif').value.trim(), date: $('ns-rdate').value } : null;
  if (ns === 'Accordé' && !nsv.num) { st.innerHTML = '<span style="color:#b91c1c;">❌ Le N° du permis est obligatoire pour un dossier accordé.</span>'; $('ns-num').focus(); return; }
  if (ns === 'Refusé' && !nsv.motif) { st.innerHTML = '<span style="color:#b91c1c;">❌ Indiquez le motif du refus.</span>'; $('ns-motif').focus(); return; }
  // bornes typed (or changed) but not traced yet: trace and analyse them now, without leaving the form
  const txt = $('df-coords') ? $('df-coords').value.trim() : '', btxt = $('df-bati') ? $('df-bati').value.trim() : '';
  const pCh = txt !== (DOS.cur.tracedText ?? plotToText(DOS.cur.parcelle_geojson)), bCh = btxt !== (DOS.cur.tracedBati ?? plotToText(DOS.cur.batiment_geojson));
  if (pCh || bCh) {
    if (!txt && btxt) { st.innerHTML = '<span style="color:#b91c1c;">❌ Saisissez aussi les bornes de la parcelle : le bâtiment est contrôlé par rapport à elle.</span>'; return; }
    if (!txt) Object.assign(DOS.cur, { parcelle: null, zone_code: null, zone_vocation: null, plotChanged: true, tracedText: '', batiment: null, batiChanged: true, tracedBati: '' });
    else if (!(await traceDossierPlot(false))) { st.innerHTML = '<span style="color:#b91c1c;">❌ Corrigez les coordonnées de la parcelle ou du bâtiment (voir ci-dessus).</span>'; return; }
    Object.assign(body, readDossierForm());
  }
  st.innerHTML = '⏳ Enregistrement…';
  try {
    const d = await apiJSON(`/api/dossiers${isNew ? '' : '/' + DOS.cur.dossier_id}`, { method: isNew ? 'POST' : 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const i = DOS.list.findIndex(x => x.dossier_id === d.dossier_id);
    if (i >= 0) DOS.list[i] = d; else DOS.list.unshift(d);
    renderDossierLayer(); updateDossierCount();
    const pending = isNew ? DOCS.pending.slice() : [];
    await openDossier(d.dossier_id);
    setHTML('dos-status', d.local
      ? `<span style="color:#b45309;">💾 Dossier ${esc(d.numero_dossier || '')} enregistré dans la base locale (Supabase injoignable). Il reste sur la carte ; cliquez « ☁️ Confirmer et envoyer dans Supabase » quand la connexion revient.</span>`
      : `<span style="color:#15803d;">✅ Dossier ${esc(d.numero_dossier || '')} enregistré dans Supabase${isNew && !pending.length ? ' — vous pouvez maintenant ajouter les documents scannés' : ''}. Il reste affiché sur la carte ; pour en faire un permis, utilisez « Décision du Maire » → Accorder.</span>`);
    if (d.permit_update) {
      const pu = d.permit_update;
      $('dos-status').innerHTML += pu.error
        ? `<br><span style="color:#b91c1c;">⚠️ Le dossier est corrigé, mais pas le permis : ${esc(pu.error)}</span>`
        : `<br><span style="color:#15803d;">✏️ Permis ${esc(d.numero_permis || '')} mis à jour aussi (${pu.changed || 0} changement(s)).</span>${(pu.notes || []).map(n => `<br><small class="doc-muted">${esc(n)}</small>`).join('')}`;
      if (!pu.error && pu.changed) loadBuildingPermit().catch(() => {});
    }
    // the documents joined before saving are archived now, each with its own type
    if (pending.length && !d.local && DOCS.current && DOCS.current.dossierId === d.dossier_id) { DOCS.pending = []; await uploadFiles(pending); }
    // the decision chosen in the form is applied now (after the documents, so they follow the permit)
    if (ns && ns !== 'En attente' && !d.local) {
      try {
        if (ns === 'Accordé') {
          const j = await apiJSON(`/api/dossiers/${d.dossier_id}/accorder`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ numero_permis: nsv.num, arrete_number: nsv.arrete || null, date_decision: nsv.date || null, observation: null }) });
          DOS.list[DOS.list.findIndex(x => x.dossier_id === j.dossier.dossier_id)] = j.dossier;
          await openDossier(d.dossier_id);
          $('dos-body').insertAdjacentHTML('afterbegin', `<div class="dos-ok">✅ Dossier enregistré et permis <b>${esc(nsv.num)}</b> accordé dans Supabase${j.parcel_created ? ', avec sa parcelle' : ''}${j.building_created ? ' et son bâtiment' : ''}.</div>`);
          loadBuildingPermit();
        } else {
          const x = await apiJSON(`/api/dossiers/${d.dossier_id}/decision`, { method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ decision: 'Refusé', motif: nsv.motif, date_decision: nsv.date || null }) });
          DOS.list[DOS.list.findIndex(y => y.dossier_id === x.dossier_id)] = x;
          await openDossier(d.dossier_id);
          setHTML('dos-status', '<span style="color:#15803d;">✅ Dossier enregistré comme refusé.</span>');
        }
        renderDossierLayer(); updateDossierCount();
      } catch (e) { setHTML('dos-status', `<span style="color:#b45309;">Dossier enregistré « En attente », mais la décision n'a pas pu être appliquée : ${esc(e.message)}. Utilisez « Décision du Maire » ci-dessous.</span>`); }
    } else if (ns && ns !== 'En attente' && d.local) setHTML('dos-status', $('dos-status').innerHTML + '<br><span style="color:#b45309">La décision sera à donner après l\'envoi dans Supabase.</span>');
    else if (pending.length && d.local) setHTML('dos-status', $('dos-status').innerHTML + '<br><span style="color:#b45309">Les documents seront à joindre après l\'envoi dans Supabase.</span>');
  } catch (e) { st.innerHTML = `<span style="color:#b91c1c;">❌ ${esc(e.message)}</span>`; }
}
// a file saved locally (Supabase out of reach) is sent to Supabase, with its scanned documents
async function syncDossier(id) {
  setHTML('sync-st', ' ⏳ Envoi dans Supabase…');
  try {
    const j = await apiJSON('/api/dossiers/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
    await loadDossiers();
    const s = (j.sent || [])[0];
    if (s) { await openDossier(s.cloud); setHTML('dos-status', `<span style="color:#15803d;">✅ Dossier envoyé dans Supabase avec ses documents. Vous pouvez maintenant le compléter, puis le confirmer (Accorder) pour créer le permis.</span>`); }
    else setHTML('sync-st', ' ✅ Déjà dans Supabase.');
  } catch (e) { setHTML('sync-st', ` <span style="color:#b91c1c">❌ ${esc(e.message)}</span>`); }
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
// from the register: open the file directly on "Accorder", with the permit number to type
async function dosQuickAccord(id) {
  await openDossier(id);
  const box = $('dd-accord'); if (!box) return;
  box.style.display = '';
  $('dd-anchor').scrollIntoView({ behavior: 'smooth', block: 'start' });
  setTimeout(() => $('dd-num') && $('dd-num').focus(), 400);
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
    $('dos-body').insertAdjacentHTML('afterbegin', `<div class="dos-ok">✅ Permis <b>${esc(num)}</b> accordé et enregistré dans Supabase${j.parcel_created ? ', avec sa parcelle (bornes du dossier)' : ''}${j.building_created ? ' et l\'emprise du bâtiment' : ''}${j.saved_local ? ' et dans la base locale' : ''}. Il apparaît maintenant dans le registre des permis${j.parcel_created ? ' et sur la carte' : ''}.</div>`);
    if (j.building_note) $('dos-body').insertAdjacentHTML('afterbegin', `<div class="site-warn">⚠️ ${esc(j.building_note)}</div>`);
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
    // projected metres: UTM 32N first (X Y, then Y X), then UTM 33N, then TM 12° E, converted to 32N for display
    for (const [x, y] of [[a, b], [b, a]]) { const [lng, lat] = toWGS(x, y); if (inCameroon(lat, lng)) return { ll: [lng, lat], xy: [x, y], sys: '32N' }; }
    for (const [x, y] of [[a, b], [b, a]]) { const [lng, lat] = toWGS33(x, y); if (inCameroon(lat, lng)) return { ll: [lng, lat], xy: toUTM(lng, lat), sys: '33N' }; }
    for (const [x, y] of [[a, b], [b, a]]) { const [lng, lat] = toWGS12(x, y); if (inCameroon(lat, lng)) return { ll: [lng, lat], xy: toUTM(lng, lat), sys: 'TM12' }; }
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
function utmTableHTML(rings, title = '📍 Bornes de la parcelle · UTM 32N (EPSG:32632)', pre = 'B', word = 'Polygone', open = true) {
  let k = 0;
  const all = rings.flat(), cx = all.reduce((t, p) => t + p.xy[0], 0) / all.length, cy = all.reduce((t, p) => t + p.xy[1], 0) / all.length;
  return `<details class="site-xy"${open ? ' open' : ''}><summary>${title}</summary>
    <table><thead><tr><th>${pre === 'B' ? 'Borne' : 'Coin'}</th><th>X (m E)</th><th>Y (m N)</th></tr></thead><tbody>
    ${rings.map((r, i) => `${rings.length > 1 ? `<tr class="xy-poly"><td colspan="3">${word} ${i + 1} · ${fmtM(ringArea(r.map(p => p.ll)))} m²</td></tr>` : ''}
      ${r.map(p => `<tr><td>${pre}${++k}</td><td>${fmtXY(p.xy[0])}</td><td>${fmtXY(p.xy[1])}</td></tr>`).join('')}`).join('')}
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
    ${a.derogation ? `<div class="site-derog">${derogLine(a.derogation)}</div>` : ''}
    ${z ? `<div><b>📏 Règles${a.derogation ? ' de la zone' : ''} :</b> CES ${f(z.ces)} · COS ${f(z.cos)} · H max ${f(z.hauteur_max)} m</div>` : ''}
    ${a.zones.filter(x => x.source === (z && z.source)).length > 1 ? `<div class="site-warn">⚠️ La parcelle est à cheval sur plusieurs zones : ${a.zones.filter(x => x.source === z.source).map(x => `${esc(x.code)} – ${esc(x.vocation || '')} (${x.part ?? '?'} %)`).join(' · ')}</div>` : ''}
    <div><b>📐 Superficie calculée :</b> ${fmtM(area)} m² · ${n} bornes${rings.length > 1 ? ` · ${rings.length} polygones` : ''}</div>
    ${utmTableHTML(rings)}`;
}

DOS.plot = L.featureGroup();
// The corner points and their numbers (B1…, E1…) can be hidden to see the polygons well (choice remembered)
DOS.pts = (() => { try { return localStorage.getItem('mbani-pts') === '1'; } catch (e) { return false; } })();
DOS.ptsCtl = L.control({ position: 'topright' });
DOS.ptsCtl.onAdd = () => { const d = L.DomUtil.create('div', 'pts-toggle'); L.DomEvent.disableClickPropagation(d); return d; };
function ptsToggleUI() {
  const d = DOS.ptsCtl.getContainer && DOS.ptsCtl.getContainer(); if (!d) return;
  d.innerHTML = `<button type="button" onclick="togglePlotPoints()" title="Afficher ou masquer les bornes B1… et les coins E1…">${DOS.pts ? '🙈 Masquer les points' : '📍 Afficher les points'}</button>`;
}
function togglePlotPoints() {
  DOS.pts = !DOS.pts; try { localStorage.setItem('mbani-pts', DOS.pts ? '1' : '0'); } catch (e) {}
  if (DOS.last) drawDossierPlot(...DOS.last);
  ptsToggleUI();
}
map.on('layerremove', (e) => { if (e.layer === DOS.plot && DOS.ptsCtl._map) DOS.ptsCtl.remove(); });
function drawDossierPlot(rings, popup, bRings = []) {
  DOS.last = [rings, popup, bRings];
  if (!DOS.ptsCtl._map) { DOS.ptsCtl.addTo(map); }
  ptsToggleUI();
  DOS.plot.clearLayers();
  let k = 0;
  rings.forEach(r => {
    const ll = r.map(p => [p.ll[1], p.ll[0]]);
    L.polygon(ll, { color: '#f59e0b', weight: 3, fillColor: '#fde047', fillOpacity: .18, kind: 'parcel' }).bindPopup(popup, { maxWidth: 340 }).addTo(DOS.plot);
    r.forEach((p, i) => { const name = 'B' + (++k);
      if (!DOS.pts) return;
      L.circleMarker(ll[i], { radius: 5, color: '#fff', weight: 2, fillColor: '#b45309', fillOpacity: 1 })
        .bindTooltip(name, { permanent: true, direction: 'top', className: 'borne-tip', offset: [0, -4] })
        .bindPopup(`<b>Borne ${name}</b><br>X : ${fmtXY(p.xy[0])} m E<br>Y : ${fmtXY(p.xy[1])} m N<br><small>UTM 32N (EPSG:32632)</small>`)
        .addTo(DOS.plot); });
  });
  // building(s): solid red, corners E1, E2… (emprise), drawn over the plot
  let e = 0;
  const many = bRings.flat().length > 24;            // many corners: labels only on hover, to keep the map readable
  bRings.forEach((r, i) => {
    const ll = r.map(p => [p.ll[1], p.ll[0]]);
    L.polygon(ll, { color: '#991b1b', weight: 2, fillColor: '#ef4444', fillOpacity: .55, kind: 'bld' })
      .bindPopup(`<b>🏠 Bâtiment ${bRings.length > 1 ? i + 1 : ''}</b><br>Emprise au sol : ${fmtM(ringArea(r.map(p => p.ll)))} m²<br>${r.length} coins`).addTo(DOS.plot);
    r.forEach((p, j) => { const name = 'E' + (++e);
      if (!DOS.pts) return;
      L.circleMarker(ll[j], { radius: 4, color: '#fff', weight: 1.5, fillColor: '#991b1b', fillOpacity: 1 })
        .bindTooltip(name, { permanent: !many, direction: 'bottom', className: 'borne-tip bld-tip', offset: [0, 4] })
        .bindPopup(`<b>Coin du bâtiment ${name}</b><br>X : ${fmtXY(p.xy[0])} m E<br>Y : ${fmtXY(p.xy[1])} m N<br><small>UTM 32N (EPSG:32632)</small>`)
        .addTo(DOS.plot); });
  });
  if (!map.hasLayer(DOS.plot)) DOS.plot.addTo(map);
}
// ---- building checks against the plot: built area, CES, inside the plot, distance to the plot limits ----
function inRingLL(pt, ring) {
  let ins = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) ins = !ins;
  }
  return ins;
}
function segDistXY(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy;
  const t = L2 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}
const edgesXY = (r) => r.map((p, i) => [p.xy, r[(i + 1) % r.length].xy]);
function cesMax(v) {
  const n = parseFloat(String(v ?? '').replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? (n <= 1 ? n * 100 : n) : null;
}
// Height of the building asked (field "Hauteur", or 3 m per level of "Niveaux") against the H max of the zone
function dosHeightHTML(zone, ok) {
  const hv = $('df-hauteur_m') ? $('df-hauteur_m').value : DOS.cur && DOS.cur.hauteur_m, nv = $('df-nombre_niveaux') ? $('df-nombre_niveaux').value : DOS.cur && DOS.cur.nombre_niveaux;
  const given = parseFloat(String(hv || '').replace(',', '.'));
  const raw = String(nv || ''), lv = raw ? Math.max(1, parseInt((raw.match(/\d+/) || ['1'])[0], 10) + (/^\s*(g|r|rdc)\s*\+/i.test(raw) ? 1 : 0)) : 0;
  const h = given > 0 ? given : lv ? lv * 3 : null;
  if (!h) return '<div class="doc-muted">📏 Hauteur : renseignez « Niveaux » ou « Hauteur du bâtiment » (case Projet) pour la vue 3D et le contrôle de la hauteur.</div>';
  const nums = String((zone && zone.hauteur_max) || '').match(/\d+(?:[.,]\d+)?/g), hmax = nums ? Math.max(...nums.map(x => +x.replace(',', '.'))) : null;
  return `<div><b>📏 Hauteur :</b> ${fmtM(h)} m ${given > 0 ? '' : `<small>(${lv} niveau${lv > 1 ? 'x' : ''} × 3 m)</small>`}${hmax ? ` · H max de la zone ${esc(zone.hauteur_max)} m — ${ok(h <= hmax, h <= hmax ? 'respectée' : 'dépassée')}` : ''}</div>`;
}
// ---- magnet: corners of the building brought onto the parcel limits (UTM metres) ----
const inRingXY = (p, ring) => inRingLL(p, ring);
function projSeg(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2)), q = [a[0] + t * dx, a[1] + t * dy];
  return { q, d: Math.hypot(p[0] - q[0], p[1] - q[1]) };
}
// best place for a corner: on a borne if very close, on a limit if close or OUTSIDE the parcel, else where clicked
function snapCorner(u, parcel, tol) {
  let bestB = null, bestE = null;
  parcel.forEach(r => r.forEach((a, i) => {
    const db = Math.hypot(u[0] - a[0], u[1] - a[1]); if (!bestB || db < bestB.d) bestB = { q: a.slice(), d: db };
    const pr = projSeg(u, a, r[(i + 1) % r.length]); if (!bestE || pr.d < bestE.d) bestE = pr;
  }));
  if (!bestB) return { q: u, how: '' };
  const inside = parcel.some(r => inRingXY(u, r));
  if (bestB.d <= tol) return { q: bestB.q, how: 'borne' };
  if (!inside) return { q: bestE.q, how: 'limite' };
  if (bestE.d <= tol) return { q: bestE.q, how: 'limite' };
  return { q: u, how: '' };
}
function dosSnapInside() {
  const P = parseBornes($('df-coords').value).rings.map(r => r.map(p => p.xy));
  const B = parseBornes($('df-bati').value).rings;
  if (!P.length || !B.length) return;
  let n = 0;
  const txt = B.map(r => r.map(p => { let q = p.xy; if (!P.some(pr => inRingXY(q, pr))) { q = snapCorner(q, P, 0).q; n++; } return `${q[0].toFixed(2)}  ${q[1].toFixed(2)}`; }).join('\n')).join('\n\n');
  $('df-bati').value = txt;
  traceDossierPlot(true);
}
function bldHTML(rings, bRings, zone) {
  if (!bRings.length) return `<div class="doc-muted" style="margin-top:6px">🏠 Bâtiment : coins non saisis (facultatif) — sans eux, le permis n'aura que la parcelle.</div>`;
  const pArea = rings.reduce((t, r) => t + ringArea(r.map(p => p.ll)), 0);
  const bAreas = bRings.map(r => ringArea(r.map(p => p.ll))), total = bAreas.reduce((t, x) => t + x, 0);
  const ces = pArea ? 100 * total / pArea : null, max = cesMax(zone && zone.ces);
  const out = bRings.flat().filter(p => !rings.some(r => inRingLL(p.ll, r.map(q => q.ll))));
  let recul = Infinity;
  if (!out.length) {
    const pe = rings.flatMap(edgesXY), be = bRings.flatMap(edgesXY);
    bRings.flat().forEach(p => pe.forEach(([a, b]) => { recul = Math.min(recul, segDistXY(p.xy, a, b)); }));
    rings.flat().forEach(p => be.forEach(([a, b]) => { recul = Math.min(recul, segDistXY(p.xy, a, b)); }));
  }
  const ok = (good, txt) => `<span style="color:${good ? '#15803d' : '#b91c1c'};font-weight:700">${good ? '✔' : '⚠️'} ${txt}</span>`;
  return `<div class="bld-box">
    <div><b>🏠 Bâtiment${bRings.length > 1 ? 's' : ''} :</b> ${bRings.length > 1 ? bRings.length + ' bâtiments · ' : ''}emprise au sol <b>${fmtM(total)} m²</b>${bRings.length > 1 ? ` <small>(${bAreas.map(fmtM).join(' + ')})</small>` : ''}</div>
    ${ces !== null ? `<div><b>CES (emprise ÷ parcelle) :</b> ${ces.toFixed(1).replace('.', ',')} %${max ? ` · maximum de la zone ${max} % — ${ok(ces <= max, ces <= max ? 'respecté' : 'dépassé')}` : ''}</div>` : ''}
    <div>${out.length ? ok(false, `${out.length} coin(s) du bâtiment hors de la parcelle (${out.slice(0, 4).map(p => 'E' + (bRings.flat().indexOf(p) + 1)).join(', ')})`) + ` <button type="button" class="btn-details" style="margin-top:4px" onclick="dosSnapInside()" title="Chaque coin hors de la parcelle est placé sur la limite la plus proche">🧲 Ramener ces coins sur la limite de la parcelle</button>` : ok(true, 'Le bâtiment est entièrement dans la parcelle')}</div>
    ${Number.isFinite(recul) ? `<div><b>Distance minimale aux limites de la parcelle :</b> ${fmtM(recul)} m</div>` : ''}
    ${dosHeightHTML(zone, ok)}
    ${utmTableHTML(bRings, '🏠 Coins du bâtiment · UTM 32N (EPSG:32632)', 'E', 'Bâtiment', false)}
  </div>`;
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
  map.fitBounds(DOS.plot.getBounds(), { padding: [60, 60], maxZoom: 20 });
  setTimeout(() => { const pg = DOS.plot.getLayers().find(l => l instanceof L.Polygon && l.options.kind !== 'bld'); if (pg) pg.openPopup(); }, 450);
}
function backToDossier() {
  const b = $('dos-back'); if (b) b.remove();
  map.closePopup();
  $('dossiers-dialog').classList.remove('picking');
}
function setPlotPopup(html) {
  const pop = `<div class="site-pop"><b>Parcelle du dossier ${esc(DOS.cur.numero_dossier || '(nouveau)')}</b>${html.replace(/<div class="doc-muted">.*?<\/div>/, '')}
    <a href="#" onclick="backToDossier(); return false;">↩ Retour au dossier</a></div>`;
  DOS.plot.getLayers().filter(l => l instanceof L.Polygon && l.options.kind !== 'bld').forEach(pg => pg.setPopupContent(pop));
}

// Reads the bornes, draws the plot, fills the location fields and analyses the site.
// go = also fly to the site on the map; view = read-only (stored plot). Returns true when the bornes are valid.
// ---- Building corners computed from the parcel and the dimensions of the site plan (plan de masse) ----
// The plan rarely gives the coordinates of the building, but it always gives distances to the limits.
// Two ways, both in UTM 32N metres, from the corners typed in the parcel box:
//  • "Retraits": for each side of the parcel, the distance between that limit and the building
//    (0 = the building is on the limit). The building is the parcel shrunk by these distances.
//  • "Rectangle": a rectangular building placed along one side: distance from the first corner of
//    that side, distance from the side, length along the side and depth.
const BH = { mode: 'retraits', ring: 0 };
function bhParcel() {
  const { rings, bad } = parseBornes($('df-coords') ? $('df-coords').value : '');
  if (bad.length || !rings.length || rings.some(r => r.length < 3)) return null;
  return rings.map(r => {
    const pts = r.map(p => p.xy);
    let a2 = 0; pts.forEach((p, i) => { const q = pts[(i + 1) % pts.length]; a2 += p[0] * q[1] - q[0] * p[1]; });
    return { pts, ccw: a2 > 0 };
  });
}
const bhNum = (id) => { const el = $(id); if (!el) return NaN; const v = String(el.value).trim().replace(',', '.'); return v === '' ? NaN : +v; };
// unit vector along side i and inward unit normal
function bhSide(P, i) {
  const a = P.pts[i], b = P.pts[(i + 1) % P.pts.length], dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
  const u = [dx / L, dy / L], n = P.ccw ? [-u[1], u[0]] : [u[1], -u[0]];
  return { a, b, u, n, L };
}
function bhOpen() {
  const box = $('bh-box'); if (!box) return;
  if (box.classList.contains('open')) { box.classList.remove('open'); box.innerHTML = ''; return; }
  box.classList.add('open'); bhRender();
}
function bhRender() {
  const box = $('bh-box'); if (!box) return;
  const R = bhParcel();
  if (!R) { box.innerHTML = `<div class="bh-note">Cet outil part des bornes de la parcelle (au moins 3). Sans coordonnées, utilisez plutôt 📷 <b>Lire le bâtiment sur le plan scanné</b> : il cale le plan sur la carte et trace la parcelle et le bâtiment.</div>`; return; }
  if (BH.ring >= R.length) BH.ring = 0;
  const P = R[BH.ring], n = P.pts.length, lab = (i) => `B${i + 1}–B${(i + 1) % n + 1}`;
  const sides = P.pts.map((_, i) => bhSide(P, i));
  const tabs = `<div class="bh-tabs"><button type="button" class="${BH.mode === 'retraits' ? 'on' : ''}" onclick="BH.mode='retraits';bhRender()">Retraits depuis les limites</button><button type="button" class="${BH.mode === 'rect' ? 'on' : ''}" onclick="BH.mode='rect';bhRender()">Rectangle le long d'un côté</button></div>`;
  const pick = R.length > 1 ? `<label class="bh-line">Polygone <select onchange="BH.ring=+this.value;bhRender()">${R.map((_, i) => `<option value="${i}"${i === BH.ring ? ' selected' : ''}>${i + 1}</option>`).join('')}</select></label>` : '';
  let body;
  if (BH.mode === 'retraits') {
    body = `<div class="bh-note">Pour chaque côté de la parcelle, la distance entre la limite et le bâtiment, lue sur le plan de masse (0 = bâtiment sur la limite, ex. 5,00 côté route). Les longueurs aident à reconnaître les côtés du plan.</div>
      <table class="bh-tab"><thead><tr><th>Côté</th><th>Longueur</th><th>Retrait (m)</th></tr></thead><tbody>
      ${sides.map((sd, i) => `<tr><td>${lab(i)}</td><td>${fmtM(sd.L.toFixed(2))} m</td><td><input id="bh-r${i}" inputmode="decimal" placeholder="0"></td></tr>`).join('')}</tbody></table>`;
  } else {
    body = `<div class="bh-note">Bâtiment rectangulaire parallèle à un côté de la parcelle. Les distances se lisent sur le plan de masse.</div>
      <label class="bh-line">Côté de référence <select id="bh-side">${sides.map((sd, i) => `<option value="${i}">${lab(i)} (${fmtM(sd.L.toFixed(2))} m)</option>`).join('')}</select></label>
      <div class="bh-grid">
        <label>Depuis la borne de départ, le long du côté (m)<input id="bh-a" inputmode="decimal" placeholder="ex. 2,50"></label>
        <label>Distance du côté vers l'intérieur (m)<input id="bh-b" inputmode="decimal" placeholder="ex. 5,00"></label>
        <label>Longueur du bâtiment le long du côté (m)<input id="bh-l" inputmode="decimal" placeholder="ex. 14,00"></label>
        <label>Profondeur du bâtiment (m)<input id="bh-w" inputmode="decimal" placeholder="ex. 10,00"></label>
      </div>`;
  }
  box.innerHTML = `${tabs}${pick}${body}
    <label class="bh-line"><input type="checkbox" id="bh-add"> Ajouter comme un autre bâtiment (sinon : remplace les coins actuels)</label>
    <div class="bh-actions"><button type="button" class="btn-details dos-trace" onclick="bhCompute()">✅ Calculer les coins</button><button type="button" class="btn-details" onclick="bhOpen()">Fermer</button></div>
    <div id="bh-out" class="bh-note"></div>`;
}
// Sutherland–Hodgman: keeps the part of the polygon on the inner side of a line (n·(q − a) ≥ d)
function bhClip(poly, a, n, d) {
  const f = (q) => n[0] * (q[0] - a[0]) + n[1] * (q[1] - a[1]) - d, out = [];
  poly.forEach((p, i) => {
    const q = poly[(i + 1) % poly.length], fp = f(p), fq = f(q);
    if (fp >= 0) out.push(p);
    if ((fp >= 0) !== (fq >= 0)) { const t = fp / (fp - fq); out.push([p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1])]); }
  });
  return out;
}
function bhCompute() {
  const out = $('bh-out'), R = bhParcel();
  if (!R) return out.innerHTML = '<span style="color:#b91c1c">Bornes de la parcelle illisibles.</span>';
  const P = R[BH.ring] || R[0], n = P.pts.length;
  let corners;
  if (BH.mode === 'retraits') {
    corners = P.pts.slice();
    for (let i = 0; i < n; i++) {
      const d = bhNum('bh-r' + i);
      if (Number.isFinite(d) && d < 0) return out.innerHTML = '<span style="color:#b91c1c">Un retrait ne peut pas être négatif.</span>';
      if (!(d > 0)) continue;
      const sd = bhSide(P, i);
      corners = bhClip(corners, sd.a, sd.n, d);
      if (corners.length < 3) return out.innerHTML = '<span style="color:#b91c1c">Les retraits sont plus grands que la parcelle : vérifiez les valeurs.</span>';
    }
    // drop corners that are (almost) the same point
    corners = corners.filter((p, i) => { const q = corners[(i + 1) % corners.length]; return Math.hypot(p[0] - q[0], p[1] - q[1]) > 0.01; });
  } else {
    const i = +($('bh-side') || {}).value || 0, sd = bhSide(P, i);
    const a = bhNum('bh-a'), b = bhNum('bh-b'), L = bhNum('bh-l'), W = bhNum('bh-w');
    if (![a, b, L, W].every(Number.isFinite) || L <= 0 || W <= 0) return out.innerHTML = '<span style="color:#b91c1c">Remplissez les 4 distances (longueur et profondeur supérieures à 0).</span>';
    const at = (s, t) => [sd.a[0] + sd.u[0] * s + sd.n[0] * t, sd.a[1] + sd.u[1] * s + sd.n[1] * t];
    corners = [at(a, b), at(a + L, b), at(a + L, b + W), at(a, b + W)];
  }
  if (corners.length < 3) return out.innerHTML = '<span style="color:#b91c1c">Impossible de former le bâtiment avec ces valeurs.</span>';
  const txt = corners.map(p => `${p[0].toFixed(2)}  ${p[1].toFixed(2)}`).join('\n');
  const ta = $('df-bati'); if (!ta) return;
  ta.value = $('bh-add') && $('bh-add').checked && ta.value.trim() ? ta.value.trim() + '\n\n' + txt : txt;
  let a2 = 0; corners.forEach((p, k) => { const q = corners[(k + 1) % corners.length]; a2 += p[0] * q[1] - q[0] * p[1]; });
  out.innerHTML = `✅ ${corners.length} coins écrits dans la case du bâtiment · emprise ${fmtM(Math.abs(a2 / 2).toFixed(2))} m². Le tracé et l'analyse sont mis à jour.`;
  traceDossierPlot(true);
}
// ---- Building corners read on the SCANNED site plan, georeferenced with the parcel bornes ----
// 1. open the scan (photo, image or PDF) of the plan de masse / plan de situation;
// 2. click on the bornes B1, B2… of the parcel on the scan (their coordinates are already typed):
//    the scan is then "georeferenced" (affine transform, or projective for a tilted phone photo);
// 3. click on the corners of the building: their UTM 32N coordinates are computed at once and written
//    in the building box. The error on the bornes (in metres) tells how good the fit is.
const SC = { magnet: true, hover: null, img: null, w: 0, h: 0, s: 1, ox: 0, oy: 0, bornes: [], clicks: [], ctl: [], bld: [[]], step: 1, T: null, inv: null, ptr: new Map(), moved: false };
function scParcelBornes() {
  const { rings, bad } = parseBornes($('df-coords') ? $('df-coords').value : '');
  if (bad.length || !rings.length) return null;
  return rings.flatMap((r, i) => r.map((p, j) => ({ lab: (rings.length > 1 ? `P${i + 1}-` : '') + 'B' + (j + 1), xy: p.xy })));
}
function scOpen() {
  // With the bornes typed in the form, the scan is fitted on them. Without them (free mode), the scan is fitted on
  // points whose position is typed from the plan or clicked on the satellite map, then the parcel is read on the scan.
  const B = scParcelBornes(), free = !B || B.length < 3;
  Object.assign(SC, { free, keep: new Set(), wrote: false, liveB: false, bornes: free ? [] : B, clicks: [], ctl: [], bld: [[]], par: [], pend: null, step: 1, k: 0, T: null, inv: null, fixed: '' });
  let m = $('sc-modal');
  if (!m) {
    m = document.createElement('div'); m.id = 'sc-modal';
    m.innerHTML = `<div class="sc-top"><b>📷 Plan scanné → coins du bâtiment</b>
        <label class="sc-file">📂 Ouvrir le scan<input type="file" accept="image/*,application/pdf" onchange="scLoad(this.files[0])"></label>
        <span class="sc-zoom"><button type="button" onclick="scZoom(1.4)">＋</button><button type="button" onclick="scZoom(1/1.4)">－</button><button type="button" onclick="scFit()">Ajuster</button><button type="button" onclick="scRotate()" title="Tourner le scan de 90°">⟳</button></span>
        <button type="button" class="sc-close" onclick="scClose()">✕</button></div>
      <div class="sc-help" id="sc-help"></div>
      <div class="sc-wrap" id="sc-wrap"><canvas id="sc-cv"></canvas></div>
      <div class="sc-bar" id="sc-bar"></div>`;
    document.body.appendChild(m);
    const cv = $('sc-cv');
    cv.addEventListener('pointerdown', scDown); cv.addEventListener('pointermove', scMove);
    cv.addEventListener('pointerup', scUp); cv.addEventListener('pointercancel', (e) => SC.ptr.delete(e.pointerId));
    // smooth zoom: proportional to the wheel / touchpad movement
    cv.addEventListener('wheel', (e) => { e.preventDefault(); const dy = e.deltaMode === 1 ? e.deltaY * 30 : e.deltaY; scZoom(Math.exp(-Math.max(-300, Math.min(300, dy)) * 0.0018), e.offsetX, e.offsetY); }, { passive: false });
    cv.addEventListener('pointerleave', () => { SC.hover = null; scDraw(); });
    window.addEventListener('resize', () => { if ($('sc-modal') && $('sc-modal').classList.contains('open')) scDraw(); });
  }
  m.classList.add('open');
  scUI(); scDraw();
}
function scClose() { const m = $('sc-modal'); if (m) m.classList.remove('open'); }
async function scLoad(f) {
  if (!f) return;
  SC.file = f;
  setHTML('sc-help', '⏳ Ouverture du scan…');
  try {
    let src;
    if (/pdf$/i.test(f.type) || /\.pdf$/i.test(f.name)) {
      if (!window.pdfjsLib) await new Promise((ok, ko) => { const s = document.createElement('script'); s.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js'; s.onload = ok; s.onerror = () => ko(new Error('lecteur PDF non chargé (connexion ?)')); document.head.appendChild(s); });
      pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
      const pdf = await pdfjsLib.getDocument({ data: await f.arrayBuffer() }).promise, pg = await pdf.getPage(1);
      const vp = pg.getViewport({ scale: Math.min(4, 4000 / Math.max(pg.view[2], pg.view[3])) });
      src = document.createElement('canvas'); src.width = vp.width; src.height = vp.height;
      await pg.render({ canvasContext: src.getContext('2d'), viewport: vp }).promise;
    } else {
      src = await new Promise((ok, ko) => { const i = new Image(); i.onload = () => ok(i); i.onerror = () => ko(new Error('image illisible')); i.src = URL.createObjectURL(f); });
    }
    SC.img = src; SC.w = src.width || src.naturalWidth; SC.h = src.height || src.naturalHeight;
    Object.assign(SC, { clicks: [], ctl: [], bld: [[]], par: [], pend: null, step: 1, k: 0, T: null, inv: null, fixed: '' });
    scFit(); scUI();
  } catch (e) { setHTML('sc-help', '❌ ' + esc(e.message)); }
}
function scRotate() {
  if (!SC.img) return;
  const c = document.createElement('canvas'); c.width = SC.h; c.height = SC.w;
  const g = c.getContext('2d'); g.translate(SC.h, 0); g.rotate(Math.PI / 2); g.drawImage(SC.img, 0, 0);
  // points already clicked turn with the scan
  const rot = (p) => [SC.h - p[1], p[0]];
  SC.clicks.forEach(c => { c.px = rot(c.px); }); SC.par = (SC.par || []).map(rot); SC.bld = SC.bld.map(r => r.map(p => { const q = rot(p); if (p.u) { q.u = p.u; q.how = p.how; } return q; }));
  SC.img = c; [SC.w, SC.h] = [c.width, c.height]; scSolve(); scFit();
}
function scFit() {
  const wr = $('sc-wrap'), cv = $('sc-cv'); if (!wr) return;
  cv.width = wr.clientWidth; cv.height = wr.clientHeight;
  if (SC.img) { SC.s = Math.min(cv.width / SC.w, cv.height / SC.h) * 0.95; SC.ox = (cv.width - SC.w * SC.s) / 2; SC.oy = (cv.height - SC.h * SC.s) / 2; }
  scDraw();
}
function scZoom(f, x, y) {
  const cv = $('sc-cv'); if (!cv || !SC.img) return;
  x = x ?? cv.width / 2; y = y ?? cv.height / 2;
  const s2 = Math.min(Math.max(SC.s * f, 0.02), 40);
  SC.ox = x - (x - SC.ox) * s2 / SC.s; SC.oy = y - (y - SC.oy) * s2 / SC.s; SC.s = s2; scDraw();
}
// mouse / finger: a short tap places a point, a drag moves the scan, two fingers zoom
function scDown(e) { e.target.setPointerCapture(e.pointerId); SC.ptr.set(e.pointerId, { x: e.offsetX, y: e.offsetY, x0: e.offsetX, y0: e.offsetY }); SC.moved = false; if (SC.ptr.size === 2) SC.pinch = null; }
function scMove(e) {
  const p = SC.ptr.get(e.pointerId);
  if (!p) { if ((SC.step === 2 || SC.step === 'P') && SC.T && e.pointerType === 'mouse') { SC.hover = [(e.offsetX - SC.ox) / SC.s, (e.offsetY - SC.oy) / SC.s]; scDraw(); } return; }
  if (SC.ptr.size === 2) {
    const [a, b] = [...SC.ptr.values()]; p.x = e.offsetX; p.y = e.offsetY;
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    if (SC.pinch) scZoom(d / SC.pinch, (a.x + b.x) / 2, (a.y + b.y) / 2);
    SC.pinch = d; SC.moved = true; return;
  }
  const dx = e.offsetX - p.x, dy = e.offsetY - p.y; p.x = e.offsetX; p.y = e.offsetY;
  if (Math.hypot(e.offsetX - p.x0, e.offsetY - p.y0) > 6) SC.moved = true;
  if (SC.moved) { SC.ox += dx; SC.oy += dy; scDraw(); }
}
function scUp(e) {
  const p = SC.ptr.get(e.pointerId); SC.ptr.delete(e.pointerId);
  if (!p || SC.moved || !SC.img || SC.ptr.size) return;
  const px = [(e.offsetX - SC.ox) / SC.s, (e.offsetY - SC.oy) / SC.s];
  if (px[0] < 0 || px[1] < 0 || px[0] > SC.w || px[1] > SC.h) return;
  if (SC.step === 1 && SC.free) {                       // free mode: a control point, then its position
    if (SC.pend !== null) return;
    SC.clicks.push({ px, xy: null, lab: 'P' + (SC.clicks.length + 1) }); SC.pend = SC.clicks.length - 1;
    scUI(); scDraw(); setTimeout(() => { const i = $('sc-px'); if (i) i.focus(); }, 0); return;
  }
  if (SC.step === 'P') { SC.par.push(px); scUI(); scDraw(); return; }
  if (SC.step === 1) {
    if (SC.k >= SC.bornes.length) return;
    SC.clicks.push({ px, j: SC.k }); scNext(); scSolve();
    if (SC.k >= SC.bornes.length && SC.T && SC.T.rms < 1.5) SC.step = 2;
  } else SC.bld[SC.bld.length - 1].push(scSnapPx(px));
  scUI(); scDraw();
}
function scNext() { const done = new Set(SC.clicks.map(c => c.j)); SC.k = SC.bornes.findIndex((b, i) => i > SC.k && !done.has(i)); if (SC.k < 0) SC.k = SC.bornes.length; }
function scSkip() { scNext(); if (SC.k >= SC.bornes.length && SC.T && SC.T.rms < 1.5) SC.step = 2; scUI(); scDraw(); }
function scUndo() {
  if (SC.step === 2) {
    const r = SC.bld[SC.bld.length - 1];
    if (r.length) r.pop(); else if (SC.bld.length > 1) SC.bld.pop(); else SC.step = SC.free ? 'P' : 1;
  } else if (SC.step === 'P') {
    if (SC.par.length) SC.par.pop(); else SC.step = 1;
  } else if (SC.free) {
    if (SC.pend !== null) scDropPend(true); else { SC.clicks.pop(); scSolve(); }
  } else {
    const c = SC.clicks.pop(); if (c) SC.k = c.j; scSolve();
  }
  scUI(); scDraw();
}
// ---- the transform image (pixels) -> UTM 32N, least squares ----
function scLsq(A, b) {   // normal equations + Gauss elimination
  const n = A[0].length, M = Array.from({ length: n }, () => new Array(n + 1).fill(0));
  A.forEach((row, r) => { for (let i = 0; i < n; i++) { for (let j = 0; j < n; j++) M[i][j] += row[i] * row[j]; M[i][n] += row[i] * b[r]; } });
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let j = c; j <= n; j++) M[r][j] -= f * M[c][j]; }
  }
  return M.map((r, i) => r[n] / r[i]);
}
function scFitT(pts, proj) {
  // normalised coordinates for a stable solution
  const mean = (a, k) => a.reduce((t, p) => t + p[k], 0) / a.length;
  const P = pts.map(p => p.px), Q = pts.map(p => p.xy);
  const pc = [mean(P, 0), mean(P, 1)], qc = [mean(Q, 0), mean(Q, 1)];
  const ps = Math.max(...P.map(p => Math.hypot(p[0] - pc[0], p[1] - pc[1]))) || 1, qs = Math.max(...Q.map(q => Math.hypot(q[0] - qc[0], q[1] - qc[1]))) || 1;
  const u = P.map(p => [(p[0] - pc[0]) / ps, (p[1] - pc[1]) / ps]), v = Q.map(q => [(q[0] - qc[0]) / qs, (q[1] - qc[1]) / qs]);
  let f;
  if (!proj) {
    const A = [], b = []; u.forEach((p, i) => { A.push([p[0], p[1], 1, 0, 0, 0]); b.push(v[i][0]); A.push([0, 0, 0, p[0], p[1], 1]); b.push(v[i][1]); });
    const h = scLsq(A, b); if (!h) return null;
    f = (x, y) => [h[0] * x + h[1] * y + h[2], h[3] * x + h[4] * y + h[5]];
  } else {
    const A = [], b = []; u.forEach((p, i) => { const [X, Y] = v[i];
      A.push([p[0], p[1], 1, 0, 0, 0, -p[0] * X, -p[1] * X]); b.push(X);
      A.push([0, 0, 0, p[0], p[1], 1, -p[0] * Y, -p[1] * Y]); b.push(Y); });
    const h = scLsq(A, b); if (!h) return null;
    f = (x, y) => { const w = h[6] * x + h[7] * y + 1; return [(h[0] * x + h[1] * y + h[2]) / w, (h[3] * x + h[4] * y + h[5]) / w]; };
  }
  const T = (px) => { const r = f((px[0] - pc[0]) / ps, (px[1] - pc[1]) / ps); return [r[0] * qs + qc[0], r[1] * qs + qc[1]]; };
  const res = pts.map(p => { const q = T(p.px); return Math.hypot(q[0] - p.xy[0], q[1] - p.xy[1]); });
  return { T, res, rms: Math.sqrt(res.reduce((t, r) => t + r * r, 0) / res.length), proj };
}
// Which clicked point is which borne? The bornes can be clicked in ANY order: every possible matching is
// tried, and the one where the scan fits the coordinates best (rotation + scale, the scan being a drawing
// at scale) is kept. This avoids the error of a borne clicked under the wrong name, which bends the building.
function scSimRms(P, Q) {
  // the pixel rows go down and the Y (north) goes up: a true scan is always 'mirrored' in this sense
  const best = [true].map(mirror => {
    const A = [], b = [];
    P.forEach((p, i) => {
      if (!mirror) { A.push([p[0], -p[1], 1, 0]); A.push([p[1], p[0], 0, 1]); }
      else { A.push([p[0], p[1], 1, 0]); A.push([-p[1], p[0], 0, 1]); }
      b.push(Q[i][0]); b.push(Q[i][1]);
    });
    const h = scLsq(A, b); if (!h) return Infinity;
    let e = 0; A.forEach((r, k) => { const v = r[0] * h[0] + r[1] * h[1] + r[2] * h[2] + r[3] * h[3] - b[k]; e += v * v; });
    return Math.sqrt(e / P.length);
  });
  return Math.min(...best);
}
function scMatch() {
  const C = SC.clicks.map(c => c.px), B = SC.bornes, n = C.length;
  // pixel and metre coordinates centred (stable numbers)
  const cx = C.reduce((t, p) => t + p[0], 0) / n, cy = C.reduce((t, p) => t + p[1], 0) / n;
  const P = C.map(p => [p[0] - cx, p[1] - cy]);
  const bx = B.reduce((t, p) => t + p.xy[0], 0) / B.length, by = B.reduce((t, p) => t + p.xy[1], 0) / B.length;
  const Qall = B.map(p => [p.xy[0] - bx, p.xy[1] - by]);
  let best = null, second = Infinity, tried = 0;
  const used = new Array(B.length).fill(false), pick = [];
  const go = () => {
    if (tried > 60000) return;
    if (pick.length === n) {
      tried++;
      const r = scSimRms(P, pick.map(j => Qall[j]));
      if (!best || r < best.r) { if (best) second = Math.min(second, best.r); best = { r, pick: pick.slice() }; }
      else second = Math.min(second, r);
      return;
    }
    for (let j = 0; j < B.length; j++) if (!used[j]) { used[j] = true; pick.push(j); go(); pick.pop(); used[j] = false; }
  };
  go();
  return best && { ...best, second };
}
// ROBUST matching (replaces the trial of every order, which stopped after 60 000 tries: with 11 bornes and
// 9 clicks there are 20 million orders, so the right one was often never tried). Two clicks and two bornes
// give a transform (rotation + scale, the scan being a drawing at scale); every pair is tried, the transform
// that puts the MOST clicks on a borne (within tol) wins. Clicks that fall on no borne are set aside, and the
// bornes whose typed coordinates do not fit the plan are named.
function scRobust(C, B, tol) {
  const z = C.map(p => [p[0], -p[1]]);                 // pixel rows go down, the north goes up
  let best = null;
  for (let i = 0; i < z.length; i++) for (let j = i + 1; j < z.length; j++) {
    const dz = [z[j][0] - z[i][0], z[j][1] - z[i][1]], n2 = dz[0] * dz[0] + dz[1] * dz[1];
    if (n2 < 1) continue;
    for (let a = 0; a < B.length; a++) for (let b = 0; b < B.length; b++) {
      if (a === b) continue;
      const dw = [B[b].xy[0] - B[a].xy[0], B[b].xy[1] - B[a].xy[1]];
      const s0 = (dw[0] * dz[0] + dw[1] * dz[1]) / n2, s1 = (dw[1] * dz[0] - dw[0] * dz[1]) / n2;   // s = dw / dz (complex)
      const tx = B[a].xy[0] - (s0 * z[i][0] - s1 * z[i][1]), ty = B[a].xy[1] - (s1 * z[i][0] + s0 * z[i][1]);
      let inl = 0, e = 0; const pick = [], used = new Set();
      z.forEach((p, k) => {
        const X = s0 * p[0] - s1 * p[1] + tx, Y = s1 * p[0] + s0 * p[1] + ty;
        let bj = -1, bd = Infinity;
        B.forEach((q, m) => { if (used.has(m)) return; const d = Math.hypot(q.xy[0] - X, q.xy[1] - Y); if (d < bd) { bd = d; bj = m; } });
        if (bd <= tol) { inl++; e += bd * bd; pick[k] = bj; used.add(bj); } else pick[k] = -1;
      });
      if (!best || inl > best.inl || (inl === best.inl && e < best.e)) best = { inl, e, pick };
    }
  }
  return best;
}
function scSolve() {
  SC.T = null; SC.inv = null; SC.ctl = []; SC.amb = false; SC.fixed = ''; SC.out = []; SC.badB = [];
  if (SC.free) {
    SC.ctl = SC.clicks.filter(c => c.xy).map(c => ({ lab: c.lab, xy: c.xy, px: c.px, src: c.src }));
    if (SC.ctl.length < 3) return;
    SC.amb = SC.ctl.length === 3;
    return scFitAll(SC.ctl);
  }
  if (SC.clicks.length < 3) return;
  // the bornes as the user named them; if another matching fits far better, a borne was clicked under
  // the wrong name: the better matching is used and the user is told
  const C = SC.clicks.map(c => c.px), cx = C.reduce((t, p) => t + p[0], 0) / C.length, cy = C.reduce((t, p) => t + p[1], 0) / C.length;
  const bx = SC.bornes.reduce((t, p) => t + p.xy[0], 0) / SC.bornes.length, by = SC.bornes.reduce((t, p) => t + p.xy[1], 0) / SC.bornes.length;
  const user = SC.clicks.map(c => c.j);
  const rUser = scSimRms(C.map(p => [p[0] - cx, p[1] - cy]), user.map(j => [SC.bornes[j].xy[0] - bx, SC.bornes[j].xy[1] - by]));
  let pick = user; SC.out = [];
  if (rUser > 0.4) {
    // size of the parcel -> tolerance (1 m, more for big parcels)
    const xs = SC.bornes.map(b => b.xy[0]), ys = SC.bornes.map(b => b.xy[1]);
    const tol = Math.max(1, 0.02 * Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)));
    const m = scRobust(C, SC.bornes, tol);
    if (m && m.inl >= 3) {
      pick = m.pick;
      SC.fixed = SC.clicks.map((c, i) => pick[i] >= 0 && c.j !== pick[i] ? `le point cliqué comme ${SC.bornes[c.j].lab} est ${SC.bornes[pick[i]].lab}` : '').filter(Boolean).join(', ');
      SC.out = SC.clicks.map((c, i) => pick[i] < 0 ? i : -1).filter(i => i >= 0);
    }
  }
  SC.ctl = SC.clicks.map((c, i) => pick[i] >= 0 ? { ...SC.bornes[pick[i]], px: c.px } : null).filter(Boolean);
  if (SC.ctl.length < 3) { SC.ctl = SC.clicks.map((c, i) => ({ ...SC.bornes[user[i]], px: c.px })); SC.out = []; }
  // 3 bornes only: the check is weak -> ask for one more borne
  SC.amb = SC.ctl.length === 3;
  scFitAll(SC.ctl);
  // bornes whose TYPED coordinates do not fall where the plan draws them (typing error in the form)
  SC.badB = [];
  if (SC.inv && SC.T && SC.T.rms < 1.5) {
    const ok = new Set(SC.ctl.map(c => c.lab));
    SC.out.forEach(i => {
      const c = SC.clicks[i], u = SC.T.T(c.px);
      // the click is on a corner of the plan: the nearest borne by its NAME order is probably the one mistyped
      // the name the point was clicked under, if that borne is not already used; else the nearest free borne
      let bj = !ok.has(SC.bornes[c.j].lab) ? c.j : -1, bd = bj >= 0 ? Math.hypot(SC.bornes[bj].xy[0] - u[0], SC.bornes[bj].xy[1] - u[1]) : Infinity;
      if (bj < 0) SC.bornes.forEach((b, m) => { if (ok.has(b.lab)) return; const d = Math.hypot(b.xy[0] - u[0], b.xy[1] - u[1]); if (d < bd) { bd = d; bj = m; } });
      if (bj >= 0) ok.add(SC.bornes[bj].lab);
      if (bj >= 0 && SC.keep && SC.keep.has(SC.bornes[bj].lab)) return;      // the user chose to keep what he typed
      SC.badB.push({ click: i, at: u, bj, borne: bj >= 0 ? SC.bornes[bj].lab : null, typed: bj >= 0 ? SC.bornes[bj].xy : null, d: bd });
    });
  }
}
function scFitAll(pts) {
  const aff = scFitT(pts, false);
  let best = aff;
  // projective (phone photo taken at an angle) only with 5 bornes or more: with 4 it always fits exactly
  // and would hide a mistake
  if (pts.length >= 5) { const pr = scFitT(pts, true); if (pr && aff && aff.rms > 0.3 && pr.rms < aff.rms * 0.6) best = pr; }
  SC.T = best;
  // reverse transform (metres -> pixels) to show where every borne should be on the scan
  SC.inv = scFitT(pts.map(p => ({ px: p.xy, xy: p.px })), best.proj);
}
const scUTM = (px) => px && px.u ? px.u : SC.T ? SC.T.T(px) : null;
// parcel of the form in UTM, and the corner clicked moved to its best place (point keeps its metres in .u)
const scParcelXY = () => SC.free ? (SC.T && SC.par.length >= 3 ? [SC.par.map(p => SC.T.T(p))] : [])
  : parseBornes($('df-coords') ? $('df-coords').value : '').rings.map(r => r.map(p => p.xy));
// free mode: position of the point just clicked, typed (X Y in UTM 32N or 33N, or latitude, longitude) …
function scSetXY() {
  const x = ($('sc-px') || {}).value || '', y = ($('sc-py') || {}).value || '';
  const p = readBorne(`${x.trim()} ${y.trim()}`) || readBorne(`${x.trim()}, ${y.trim()}`);
  if (!p) { setHTML('sc-perr', 'Coordonnées illisibles ou hors de Yaoundé (ex. 776100.7 et 425449.9).'); return; }
  scPutXY(p.xy, p.sys && p.sys !== '32N' ? p.sys : 'plan');
}
// … or taken on the satellite map: the scan is hidden, one click on the map, the scan comes back
function scPickMap() {
  const m = $('sc-modal'), dlg = $('dossiers-dialog'), lab = SC.clicks[SC.pend] ? SC.clicks[SC.pend].lab : '';
  m.classList.remove('open'); if (dlg) dlg.classList.add('picking'); document.body.classList.add('picking-point');
  setDataStatus(`📍 Cliquez sur la carte le même endroit que le point ${lab} du plan (zoomez sur l'image satellite). Échap pour revenir.`);
  const back = () => { document.removeEventListener('keydown', esc1); if (dlg) dlg.classList.remove('picking'); document.body.classList.remove('picking-point'); setDataStatus(''); m.classList.add('open'); scFit(); };
  const done = (e) => { back(); if (e && e.latlng) scPutXY(toUTM(e.latlng.lng, e.latlng.lat), 'carte'); else { scUI(); scDraw(); } };
  const esc1 = (k) => { if (k.key === 'Escape') { map.off('click', done); done(null); } };
  document.addEventListener('keydown', esc1);
  map.once('click', done);
  if (SC.T && SC.clicks[SC.pend]) { const u = SC.T.T(SC.clicks[SC.pend].px), ll = proj4('EPSG:32632', 'EPSG:4326', u); map.setView([ll[1], ll[0]], Math.max(map.getZoom(), 19)); }
}
function scPutXY(xy, src) {
  const c = SC.clicks[SC.pend]; if (!c) return;
  c.xy = xy; c.src = src; SC.pend = null; scSolve();
  scUI(); scDraw();
}
function scDropPend(quiet) {
  if (SC.pend === null) return;
  SC.clicks.splice(SC.pend, 1); SC.pend = null;
  SC.clicks.forEach((c, i) => { c.lab = 'P' + (i + 1); }); scSolve();
  if (!quiet) { scUI(); scDraw(); }
}
function scSnapPx(px) {
  if (!SC.T) return px;
  const u = SC.T.T(px);
  if (!SC.magnet || !SC.inv) return px;
  const tol = Math.min(1, Math.max(0.35, 2.5 * SC.T.rms));
  const s = snapCorner(u, scParcelXY(), tol);
  if (!s.how) return px;
  const out = SC.inv.T(s.q); out.u = s.q; out.how = s.how;
  return out;
}
// The points read on the scan go into the boxes of the form as they are clicked (bornes, then building corners)
function scLive() {
  if (!SC.T) return;
  const fmt = (u) => `${u[0].toFixed(2)}  ${u[1].toFixed(2)}`;
  if (SC.free && $('df-coords')) $('df-coords').value = SC.par.map(p => fmt(SC.T.T(p))).join('\n');
  const rings = SC.bld.filter(r => r.length).map(r => r.map(p => fmt(scUTM(p))).join('\n'));
  if ($('df-bati') && (rings.length || SC.liveB)) { $('df-bati').value = rings.join('\n\n'); SC.liveB = true; }
}
// For a borne whose typed coordinates do not fit the plan, the user chooses: the position read on the
// georeferenced plan (written in the form, in UTM 32N) or the coordinates he typed (kept as they are).
function scBadChoose(k, which) {
  const x = (SC.badB || [])[k]; if (!x || x.bj < 0) return;
  if (which === 'plan') {
    SC.bornes[x.bj] = { ...SC.bornes[x.bj], xy: [+x.at[0].toFixed(3), +x.at[1].toFixed(3)] };
    scWriteBornes();
  } else SC.keep.add(x.borne);
  scSolve(); scUI(); scDraw();
}
function scBadAll(which) {
  (SC.badB || []).slice().forEach(x => {
    if (x.bj < 0) return;
    if (which === 'plan') SC.bornes[x.bj] = { ...SC.bornes[x.bj], xy: [+x.at[0].toFixed(3), +x.at[1].toFixed(3)] };
    else SC.keep.add(x.borne);
  });
  if (which === 'plan') scWriteBornes();
  scSolve(); scUI(); scDraw();
}
// The bornes (with the corrected ones) written back in the form box, one per line, polygons separated by a blank line
function scWriteBornes() {
  const ta = $('df-coords'); if (!ta) return;
  const groups = [];
  SC.bornes.forEach(b => { const g = (b.lab.match(/^(P\d+)-/) || [, ''])[1]; let G = groups.find(x => x.g === g); if (!G) groups.push(G = { g, l: [] }); G.l.push(`${b.xy[0].toFixed(3)}  ${b.xy[1].toFixed(3)}`); });
  ta.value = groups.map(G => G.l.join('\n')).join('\n\n');
  SC.wrote = true;
}
// Lengths of the sides from the typed coordinates, to compare with the dimensions written on the plan
function scSides() {
  const B = SC.bornes; if (!B || B.length < 3) return '';
  return B.map((b, i) => { const c = B[(i + 1) % B.length]; return `${b.lab}–${c.lab} ${fmtM(Math.hypot(c.xy[0] - b.xy[0], c.xy[1] - b.xy[1]).toFixed(2))} m`; }).join(' · ');
}
function scUI() {
  scLive();
  const help = $('sc-help'), bar = $('sc-bar'); if (!help) return;
  const n = SC.clicks.length;
  if (!SC.img) help.innerHTML = 'Ouvrez le scan ou la photo du plan de masse (image ou PDF). Il faut voir les bornes de la parcelle et le bâtiment.'
    + (SC.free ? ' <b>Pas besoin de taper les bornes avant :</b> le calage se fait avec la carte ou avec les coordonnées écrites sur le plan.' : '');
  else if (SC.free && SC.step === 1) help.innerHTML = SC.pend !== null
    ? `<b>Étape 1/3 — calage :</b> donnez la position du point <b class="sc-b">${SC.clicks[SC.pend].lab}</b> : tapez X et Y s'ils sont écrits sur le plan (tableau des bornes), ou cliquez <b>📍 Prendre sur la carte</b> et touchez le même endroit sur l'image satellite.`
    : `<b>Étape 1/3 — calage :</b> cliquez un point bien visible du plan : une borne dont les coordonnées sont écrites sur le plan, un angle de route, de clôture ou de bâtiment voisin que l'on voit aussi sur la carte. ${SC.ctl.length}/3 minimum — <b>4 ou plus, bien répartis</b>, pour vérifier le calage.`;
  else if (SC.step === 'P') help.innerHTML = `<b>Étape 2/3 — parcelle :</b> cliquez sur les bornes (coins) de la parcelle, dans l'ordre du contour (${SC.par.length} placée${SC.par.length > 1 ? 's' : ''}). Chaque borne s'écrit aussitôt dans la case « Bornes de la parcelle » du formulaire.`;
  else if (SC.step === 1) help.innerHTML = SC.k < SC.bornes.length
    ? `<b>Étape 1/2 :</b> cliquez sur la borne <b class="sc-b">${SC.bornes[SC.k].lab}</b> (${SC.bornes[SC.k].xy[0].toFixed(2)} ; ${SC.bornes[SC.k].xy[1].toFixed(2)}) sur le scan — ${SC.clicks.length}/${SC.bornes.length}, au moins 4 conseillé. Cliquez le coin exact de la limite, pas l'étiquette. Si une borne est cliquée sous un mauvais nom, l'application la reconnaît et corrige.`
    : `<b>Étape 1/2 :</b> toutes les bornes sont placées.`;
  else help.innerHTML = `<b>Étape ${SC.free ? '3/3' : '2/2'} :</b> cliquez sur les coins du bâtiment, dans l'ordre du contour. ${SC.bld.length > 1 ? `Bâtiment ${SC.bld.length}.` : ''} Le cercle vert montre où le coin sera placé : avec l'aimant, un coin proche d'une borne ou d'une limite (tirets bleus), ou cliqué hors de la parcelle, est posé exactement dessus. <label style="margin-left:8px;cursor:pointer"><input type="checkbox" ${SC.magnet ? 'checked' : ''} onchange="SC.magnet=this.checked;scDraw()"> 🧲 Aimant</label>`;
  let q = '';
  if (SC.T) {
    const worst = Math.max(...SC.T.res), col = SC.T.rms < 0.5 ? '#15803d' : SC.T.rms < 1.5 ? '#b45309' : '#b91c1c';
    const fromMap = SC.ctl.some(c => c.src === 'carte');
    q = `<span style="color:${col}">Calage sur ${SC.ctl.length} ${SC.free ? 'points' : 'bornes'} (${SC.ctl.map(c => c.lab).join(', ')}) : erreur moyenne ${fmtM(SC.T.rms.toFixed(2))} m (max ${fmtM(worst.toFixed(2))} m)${SC.T.proj ? ' · photo inclinée corrigée' : ''}${SC.T.rms >= 1.5 ? ' — un point ne tombe pas sur une borne : annulez-le et recliquez' : ''}${SC.amb ? ' — cliquez une 4e borne pour vérifier le calage' : ''}${SC.out && SC.out.length ? ` — <b>${SC.out.length} point(s) écarté(s) du calage</b> (ne tombent sur aucune borne tapée)` : ''}${SC.fixed ? ` — corrigé : ${esc(SC.fixed)}` : ''}${fromMap ? ' — points pris sur la carte : précision de l\'image satellite (environ 1 à 3 m)' : ''}.${SC.free ? '' : ' Les cercles bleus montrent où doivent être toutes les bornes.'}</span>`;
  } else if (SC.img) q = `<span>${SC.free ? SC.ctl.length : n}/3 ${SC.free ? 'points de calage' : 'bornes'} minimum placés</span>`;
  if (SC.free && SC.step === 1 && SC.pend !== null) q = `<span class="sc-pxy"><b>${SC.clicks[SC.pend].lab}</b> X <input id="sc-px" inputmode="decimal" placeholder="776100.70" onkeydown="if(event.key==='Enter')$('sc-py').focus()"> Y <input id="sc-py" inputmode="decimal" placeholder="425449.90" onkeydown="if(event.key==='Enter')scSetXY()">
    <button type="button" class="sc-main" onclick="scSetXY()">✓ Valider</button><button type="button" class="sc-map" onclick="scPickMap()">📍 Prendre sur la carte</button><button type="button" onclick="scDropPend()">✕ Retirer ce point</button><em id="sc-perr"></em></span>` + q;
  const nb = SC.bld.filter(r => r.length >= 3).length;
  if (!SC.free && SC.badB && SC.badB.length) q += `<div class="sc-bad">⚠️ <b>${SC.badB.length} borne(s) tapée(s) ne tombent pas sur le plan.</b> Pour chacune, choisissez la position à garder :
    ${SC.badB.map((x, k) => x.borne ? `<div class="sc-badl"><b>${x.borne}</b> — tapée : ${x.typed[0].toFixed(2)} ; ${x.typed[1].toFixed(2)} · sur le plan géoréférencé : <b>${x.at[0].toFixed(2)} ; ${x.at[1].toFixed(2)}</b> (écart ${fmtM(x.d.toFixed(1))} m)
      <button type="button" class="sc-okp" onclick="scBadChoose(${k},'plan')">📍 Garder la position du plan</button><button type="button" class="sc-okt" onclick="scBadChoose(${k},'typed')">⌨️ Garder ma saisie</button></div>` : `<div class="sc-badl">Point n° ${x.click + 1} ≈ ${x.at[0].toFixed(2)} ; ${x.at[1].toFixed(2)} : aucune borne tapée ne lui correspond (annulez-le s'il est mal cliqué).</div>`).join('')}
    ${SC.badB.filter(x => x.borne).length > 1 ? `<div class="sc-badl"><button type="button" class="sc-okp" onclick="scBadAll('plan')">📍 Tout garder d'après le plan</button><button type="button" class="sc-okt" onclick="scBadAll('typed')">⌨️ Tout garder comme tapé</button></div>` : ''}
    <small>La position du plan vient du calage sur les bonnes bornes (précision ≈ ${fmtM(SC.T ? Math.max(0.1, SC.T.rms).toFixed(2) : '0.2')} m) ; le tableau de coordonnées du plan reste la référence.</small></div>`;
  if (!SC.free && SC.wrote) q += `<div class="sc-sides" style="color:#86efac">✅ Case « Bornes de la parcelle » mise à jour avec les positions choisies.</div>`;
  if (!SC.free && SC.img && SC.step === 1 && SC.bornes.length >= 3) q += `<div class="sc-sides">📏 Côtés d'après vos coordonnées : ${scSides()} — <b>comparez avec les cotes écrites sur le plan</b> ; un côté très différent montre une borne mal tapée.</div>`;
  bar.innerHTML = `${q}<span class="sc-btns">
    ${SC.img && SC.step === 1 && !SC.free && SC.k < SC.bornes.length ? '<button type="button" onclick="scSkip()" title="Cette borne n\'est pas visible sur le scan">Passer cette borne</button>' : ''}
    ${SC.img && SC.step === 1 && SC.T && !SC.free ? '<button type="button" class="sc-main" onclick="SC.step=2;scUI();scDraw()">Étape 2 : coins du bâtiment ▶</button>' : ''}
    ${SC.img && SC.step === 1 && SC.T && SC.free && SC.pend === null ? '<button type="button" class="sc-main" onclick="SC.step=\'P\';scUI();scDraw()">Étape 2 : bornes de la parcelle ▶</button>' : ''}
    ${SC.step === 'P' ? `<button type="button" class="sc-main" ${SC.par.length >= 3 ? '' : 'disabled'} onclick="SC.step=2;scUI();scDraw()">Étape 3 : coins du bâtiment ▶</button>` : ''}
    ${SC.step === 2 ? `<button type="button" onclick="if(SC.bld[SC.bld.length-1].length>=3){SC.bld.push([]);scUI();}">➕ Autre bâtiment</button>` : ''}
    ${SC.img ? '<button type="button" onclick="scUndo()">↶ Annuler le dernier point</button>' : ''}
    ${SC.step === 2 ? `<button type="button" class="sc-main" ${nb || (SC.free && SC.par.length >= 3) ? '' : 'disabled'} onclick="scWrite()">✅ Écrire les coordonnées (${SC.free ? 'parcelle + ' : ''}${nb} bâtiment${nb > 1 ? 's' : ''})</button>` : ''}</span>
    ${SC.step === 'P' && SC.par.length ? `<div class="sc-xy">${SC.par.map((p, j) => { const u = SC.T.T(p); return `<span>B${j + 1} : ${u[0].toFixed(2)} ${u[1].toFixed(2)}</span>`; }).join('')}</div>` : ''}
    ${SC.step === 2 && SC.bld.some(r => r.length) ? `<div class="sc-xy">${SC.bld.map((r, i) => r.map((p, j) => { const u = scUTM(p); return `<span>${SC.bld.length > 1 ? i + 1 + '.' : ''}C${j + 1} : ${u[0].toFixed(2)} ${u[1].toFixed(2)}</span>`; }).join('')).join('')}</div>` : ''}`;
}
function scDraw() {
  const cv = $('sc-cv'), wr = $('sc-wrap'); if (!cv || !wr) return;
  if (cv.width !== wr.clientWidth || cv.height !== wr.clientHeight) { cv.width = wr.clientWidth; cv.height = wr.clientHeight; }
  const g = cv.getContext('2d'); g.setTransform(1, 0, 0, 1, 0, 0); g.fillStyle = '#334155'; g.fillRect(0, 0, cv.width, cv.height);
  if (!SC.img) return;
  g.imageSmoothingEnabled = SC.s < 2; g.drawImage(SC.img, SC.ox, SC.oy, SC.w * SC.s, SC.h * SC.s);
  const S = (p) => [SC.ox + p[0] * SC.s, SC.oy + p[1] * SC.s];
  g.font = 'bold 13px system-ui, sans-serif'; g.lineWidth = 2;
  // where every borne of the parcel falls on the scan, according to the fit (blue circles)
  if (SC.inv) SC.bornes.forEach(b => { const [x, y] = S(SC.inv.T(b.xy));
    g.strokeStyle = '#2563eb'; g.lineWidth = 2.5; g.beginPath(); g.arc(x, y, 11, 0, 7); g.stroke();
    g.fillStyle = '#1d4ed8'; g.strokeStyle = '#fff'; g.lineWidth = 3; g.strokeText(b.lab, x - 30, y + 22); g.fillText(b.lab, x - 30, y + 22); g.lineWidth = 2; });
  if (SC.free) SC.clicks.forEach((c, i) => { const [x, y] = S(c.px), pend = i === SC.pend;
    g.strokeStyle = '#fff'; g.fillStyle = pend ? '#facc15' : c.src === 'carte' ? '#22c55e' : '#ea580c'; g.beginPath(); g.arc(x, y, pend ? 9 : 7, 0, 7); g.fill(); g.stroke();
    if (pend) { g.strokeStyle = '#facc15'; g.beginPath(); g.arc(x, y, 16, 0, 7); g.stroke(); }
    g.fillStyle = '#ea580c'; g.strokeStyle = '#fff'; g.lineWidth = 3; g.strokeText(c.lab, x + 10, y - 9); g.fillText(c.lab, x + 10, y - 9); g.lineWidth = 2; });
  else if (!SC.ctl.length) SC.clicks.forEach(c => { const [x, y] = S(c.px); g.strokeStyle = '#fff'; g.fillStyle = '#ea580c'; g.beginPath(); g.arc(x, y, 7, 0, 7); g.fill(); g.stroke(); });
  if (!SC.free && SC.out) SC.out.forEach(i => { const c = SC.clicks[i]; if (!c) return; const [x, y] = S(c.px);
    g.strokeStyle = '#fff'; g.fillStyle = '#dc2626'; g.beginPath(); g.arc(x, y, 8, 0, 7); g.fill(); g.stroke();
    g.fillStyle = '#dc2626'; g.strokeStyle = '#fff'; g.lineWidth = 3; g.strokeText('? n°' + (i + 1), x + 10, y - 9); g.fillText('? n°' + (i + 1), x + 10, y - 9); g.lineWidth = 2; });
  if (!SC.free) SC.ctl.forEach(c => { if (!c) return; const [x, y] = S(c.px);
    g.strokeStyle = '#fff'; g.fillStyle = '#ea580c'; g.beginPath(); g.arc(x, y, 7, 0, 7); g.fill(); g.stroke();
    g.fillStyle = '#ea580c'; g.strokeStyle = '#fff'; g.lineWidth = 3; g.strokeText(c.lab, x + 9, y - 8); g.fillText(c.lab, x + 9, y - 8); g.lineWidth = 2; });
  // the parcel as the coordinates say it is (blue dashed), to see the limits the building must respect
  if (SC.free && SC.par.length) {                       // parcel read on the scan (free mode)
    g.strokeStyle = '#2563eb'; g.fillStyle = 'rgba(37,99,235,.12)'; g.lineWidth = 2.5; g.beginPath();
    SC.par.forEach((p, i) => { const [x, y] = S(p); i ? g.lineTo(x, y) : g.moveTo(x, y); });
    if (SC.par.length >= 3) { g.closePath(); g.fill(); } g.stroke();
    SC.par.forEach((p, i) => { const [x, y] = S(p); g.fillStyle = '#1d4ed8'; g.beginPath(); g.arc(x, y, 5, 0, 7); g.fill();
      g.strokeStyle = '#fff'; g.lineWidth = 3; g.strokeText('B' + (i + 1), x + 7, y - 7); g.fillText('B' + (i + 1), x + 7, y - 7); g.lineWidth = 2; });
  }
  if (SC.hover && SC.step === 'P') { const [x, y] = S(SC.hover); g.strokeStyle = '#2563eb'; g.lineWidth = 2.5; g.beginPath(); g.arc(x, y, 9, 0, 7); g.stroke(); g.lineWidth = 2; }
  if (SC.inv && SC.step === 2 && !SC.free) {
    g.save(); g.setLineDash([8, 6]); g.strokeStyle = '#2563eb'; g.lineWidth = 2;
    scParcelXY().forEach(r => { g.beginPath(); r.forEach((u, i) => { const [x, y] = S(SC.inv.T(u)); i ? g.lineTo(x, y) : g.moveTo(x, y); }); g.closePath(); g.stroke(); });
    g.restore();
  }
  // where the next corner will go (green): on a borne or on the limit when the click is close to it or outside
  if (SC.hover && SC.step === 2 && SC.T) {
    const p = scSnapPx(SC.hover), [x, y] = S(p);
    if (p.how) { const [hx, hy] = S(SC.hover); g.strokeStyle = '#16a34a'; g.lineWidth = 1.5; g.beginPath(); g.moveTo(hx, hy); g.lineTo(x, y); g.stroke(); }
    g.strokeStyle = '#16a34a'; g.lineWidth = 2.5; g.beginPath(); g.arc(x, y, 9, 0, 7); g.stroke();
    if (p.how) { g.fillStyle = '#15803d'; g.strokeStyle = '#fff'; g.lineWidth = 3; const t = p.how === 'borne' ? 'sur la borne' : 'sur la limite'; g.strokeText(t, x + 12, y - 10); g.fillText(t, x + 12, y - 10); }
    g.lineWidth = 2;
  }
  SC.bld.forEach(r => {
    if (!r.length) return;
    g.strokeStyle = '#dc2626'; g.fillStyle = 'rgba(220,38,38,.18)'; g.beginPath();
    r.forEach((p, i) => { const [x, y] = S(p); i ? g.lineTo(x, y) : g.moveTo(x, y); });
    if (r.length >= 3) { g.closePath(); g.fill(); } g.stroke();
    r.forEach((p, i) => { const [x, y] = S(p); g.fillStyle = p.how ? '#16a34a' : '#dc2626'; g.beginPath(); g.arc(x, y, 5, 0, 7); g.fill();
      g.fillStyle = '#7f1d1d'; g.strokeStyle = '#fff'; g.lineWidth = 3; g.strokeText('C' + (i + 1), x + 7, y + 15); g.fillText('C' + (i + 1), x + 7, y + 15); g.lineWidth = 2; });
  });
}
function scWrite() {
  const rings = SC.bld.filter(r => r.length >= 3).map(r => r.map(p => scUTM(p)));
  if (!rings.length && !(SC.free && SC.par.length >= 3)) return;
  const txt = rings.map(r => r.map(u => `${u[0].toFixed(2)}  ${u[1].toFixed(2)}`).join('\n')).join('\n\n');
  const ta = $('df-bati'); if (ta) ta.value = txt;
  if (SC.free && SC.T && SC.par.length >= 3 && $('df-coords'))   // parcel read on the scan -> bornes of the form
    $('df-coords').value = SC.par.map(p => { const u = SC.T.T(p); return `${u[0].toFixed(2)}  ${u[1].toFixed(2)}`; }).join('\n');
  // new file: the scanned plan is joined to its documents (removable in the list)
  if (SC.file && DOS.cur && !DOS.cur.dossier_id && $('pd-list')) pendAdd([SC.file], DOCS.types.find(t => /plan/i.test(t)) || 'Autre', 'Plan de masse (coins du bâtiment lus dessus)');
  scClose(); traceDossierPlot(true);
}
async function traceDossierPlot(go, view) {
  const box = $('df-site'), bad = (m) => { box.innerHTML = `<span style="color:#b91c1c;">❌ ${m}</span>`; return false; };
  const { rings, bad: lines } = view ? { rings: ringsWithXY(plotRings(DOS.cur.parcelle_geojson)), bad: [] } : parseBornes($('df-coords').value);
  if (lines.length) return bad(`Coordonnée(s) illisible(s) ou hors de Yaoundé : ${lines.slice(0, 4).map(l => `« ${esc(l)} »`).join(', ')}. Écrivez « X Y » (UTM 32N ou 33N, en mètres) ou « latitude, longitude ».`);
  if (!rings.length) return bad('Entrez au moins 3 bornes (une par ligne) pour former la parcelle.');
  const small = rings.findIndex(r => r.length < 3);
  if (small >= 0) return bad(`Le polygone ${small + 1} n'a que ${rings[small].length} borne(s) : il en faut au moins 3.`);
  const areas = rings.map(r => ringArea(r.map(p => p.ll)));
  if (areas.some(x => x < 1)) return bad('Les bornes ne forment pas une surface (points confondus ou alignés).');
  // building(s): optional, same format, separate box
  const B = view ? { rings: ringsWithXY(plotRings(DOS.cur.batiment_geojson)), bad: [] } : parseBornes($('df-bati') ? $('df-bati').value : '');
  if (B.bad.length) return bad(`Coin(s) du bâtiment illisible(s) ou hors de Yaoundé : ${B.bad.slice(0, 4).map(l => `« ${esc(l)} »`).join(', ')}.`);
  const bsmall = B.rings.findIndex(r => r.length < 3);
  if (bsmall >= 0) return bad(`Le bâtiment ${bsmall + 1} n'a que ${B.rings[bsmall].length} coin(s) : il en faut au moins 3.`);
  if (B.rings.some(r => ringArea(r.map(p => p.ll)) < 1)) return bad('Les coins du bâtiment ne forment pas une surface (points confondus ou alignés).');
  const bRings = B.rings;
  const area = areas.reduce((t, x) => t + x, 0), all = rings.flat();
  const lat = all.reduce((t, p) => t + p.ll[1], 0) / all.length, lng = all.reduce((t, p) => t + p.ll[0], 0) / all.length;
  const coords = rings.map(r => r.map(p => p.ll));
  if (!view) {
    Object.assign(DOS.cur, { parcelle: coords, plotChanged: true, tracedText: $('df-coords').value.trim(),
      batiment: bRings.length ? bRings.map(r => r.map(p => p.ll)) : null, batiChanged: true, tracedBati: $('df-bati') ? $('df-bati').value.trim() : '' });
    setDossierPoint(lat, lng);
    const sup = $('df-superficie_m2');
    if (sup && !sup.value) sup.value = area.toFixed(2);
  }
  drawDossierPlot(rings, '⏳ Analyse du site…', bRings);
  if (go) goToDossierPlot();
  box.innerHTML = '⏳ Analyse du site (arrondissement, quartier, zone)…';
  let html;
  if (!isStaffUser()) {                                  // applicant: the plot and the zone recorded by the town hall
    box.innerHTML = html = `${DOS.cur.zone_code ? `<div><b>🗺️ Zone :</b> ${esc(DOS.cur.zone_code)} – ${esc(DOS.cur.zone_vocation || '')}</div>` : ''}<div><b>📐 Superficie :</b> ${fmtM(area)} m² · ${all.length} bornes</div>${utmTableHTML(rings)}${bldHTML(rings, bRings, null)}`;
    setPlotPopup(html);
    return true;
  }
  try {
    const a = await apiJSON('/api/analyse/site', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ parcelle: coords }) });
    html = siteHTML(a, area, rings) + bldHTML(rings, bRings, a.zone);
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
    html = `<span style="color:#b91c1c;">❌ Analyse impossible : ${esc(e.message)}</span><div>📐 Superficie calculée : ${fmtM(area)} m² · ${all.length} bornes</div>${utmTableHTML(rings)}${bldHTML(rings, bRings, null)}`;
  }
  const sys = [...new Set(all.concat(bRings.flat()).map(p => p.sys).filter(x => x && x !== '32N'))];
  if (sys.length) html = `<div class="site-warn">🔄 Bornes saisies en ${sys.map(x => x === '33N' ? 'UTM 33N' : x === 'TM12' ? 'Transverse Mercator méridien central 12° E (vérifiez sur le plan)' : 'latitude/longitude').join(' et ')} : converties automatiquement en UTM 32N (tableau ci-dessous).</div>` + html;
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

// three searches: 🔎 Permis (permits, parcels and buildings, as before) · 📍 Lieux (streets, quartiers, places,
// coordinates) · 🧭 GPS (live guidance to a permit OR a place). setTab(false) = permits, setTab(true) = GPS, setTab('place').
function setTab(tracker) {
  const mode = tracker === 'place' ? 'place' : tracker ? 'gps' : 'permit';
  $('permitSearchBox').style.display = mode === 'permit' ? 'block' : 'none';
  $('trackerSearchBox').style.display = mode === 'gps' ? 'block' : 'none';
  if ($('placeSearchBox')) $('placeSearchBox').style.display = mode === 'place' ? 'block' : 'none';
  const paint = (el, active, bg) => { if (!el) return; el.style.background = active ? bg : '#e2e8f0'; el.style.color = active ? '#fff' : '#333'; };
  paint($('togglePermitBtn'), mode === 'permit', '#0f172a');
  paint($('togglePlaceBtn'), mode === 'place', '#e11d48');
  paint($('toggleTrackerBtn'), mode === 'gps', '#2563eb');
  if (mode !== 'place' && typeof gsHide === 'function') gsHide();
}
on('togglePermitBtn', 'click', () => setTab(false));
on('toggleTrackerBtn', 'click', () => setTab(true));
on('togglePlaceBtn', 'click', () => { setTab('place'); $('place-search-input').focus(); });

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
  if (!query) return alert('Tapez un N° de permis, un nom, une rue ou un quartier à rejoindre.');
  const record = globalPermitData.find(r => matches(r, query));
  // no permit with this text: it is a street, a quartier or a place -> found on the map, then guided
  if (!record) { gsGuideText($('track-search-input').value.trim()); return; }
  const g = layersMap[record.__key || String(record.permis_id || record.numero_permis)];
  if (!g) return alert('Ce permis n\'a pas de géométrie sur la carte : impossible de guider.');
  if (!geojsonGroup.hasLayer(g)) { geojsonGroup.addLayer(g); applyMode(); }
  startNav(`${record.numero_permis || ''} ${record.proprietaire_nom ? '— ' + record.proprietaire_nom : ''}`.trim() || 'Destination', g.bnds.getCenter());
}
// live GPS guidance to any point (a permit, a place found, a location plan received…)
function startNav(title, target) {
  if (!navigator.geolocation) return alert('Le GPS n\'est pas disponible sur cet appareil.');
  if (!window.isSecureContext) return alert('Le GPS en direct ne marche que sur une page HTTPS : ouvrez le lien https:// du site sur votre téléphone.');
  stopTracking();
  following = true;
  nav = { title, target: L.latLng(target) };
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
  return globalPermitData.filter(r => r.permis_id && !permCancelled(r)).concat(DOS.list.filter(d => d.decision !== 'Accordé').map(d => ({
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
  if (!res.ok) throw new Error((j.error || 'erreur ' + res.status) + (j.details && j.details !== j.error ? ' — ' + j.details : ''));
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
    else if (path.includes('/api/roads/info')) {
      RD.info = j; RD.cache = {}; RD.last = {}; rdPanel(); rdLegend(); rdRefreshMap();
      txt = j.database ? `✅ Routes trouvées dans la base ${j.database === 'local' ? 'locale' : 'Supabase'} :\n` + Object.values(j.classes).map(c => `• ${c.label} : ${c.table}${c.filter ? ' (filtre ' + c.filter + ')' : ''}${c.name_column ? ' · noms : ' + c.name_column : ''}\n    ${c.rows == null ? '' : c.rows + ' route(s) · '}SRID ${c.srid}${c.corrected ? ' → corrigé en ' + c.srid_used : ''}${c.centre ? ' · centre ' + c.centre.join(', ') : ''}${c.note ? '\n    ⚠️ ' + c.note : ''}`).join('\n')
        + (Object.keys(j.classes).length < 3 ? '\n⚠️ Classes manquantes : ' + ['primary', 'secondary', 'tertiary'].filter(k => !j.classes[k]).join(', ') : '') : '⚠️ ' + j.message;
    }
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
window.SERVER_READY = pickServer().then((s) => {
  if (s.none) setDataStatus('❌ Aucun serveur ne répond (ni sur cet ordinateur, ni en ligne). Démarrez server.js ou vérifiez Render.', 'error');
  else if (s.old) setDataStatus(`⚠️ Le serveur ${s.base} n'est pas à jour (ancien server.js) : remplacez-le et redémarrez / redéployez.`, 'error');
  else if (s.skipped) console.info(`MBANI: serveur utilisé ${s.base} (version ${s.version}).`);
  loadDistrictBounds();
  startSession();          // the public list loads behind; staff and unlocked owners see more
  refreshOverlays();
});
// Asked every time the site is opened or refreshed, unless an administrator is already signed in
if (!isStaffUser()) showWelcome(true);

// ---------- 17. 3D view of the buildings (MapLibre GL, loaded only when the button is clicked) ----------
// The permit buildings are raised to their real height (hauteur_construction, or floors × 3 m) over the
// satellite image, coloured by compliance (green / red) or by height. The 2D map above is not changed:
// the 3D view opens in its own window and uses the permits already loaded (globalPermitData).
// Button "2D / 3D" tilts the camera; the OSM buildings of the city and the relief can be added as context.
const V3D = { map: null, open: false, colorBy: 'comp', base: 'sat', osm: true, terrain: false, dossiers: true, rot: null, data: null, lib: null, all: [], hits: [], pop: null };
const V3D_CSS = `
  #view3d { position: fixed; inset: 0; z-index: 2500; background: #0f172a; display: none; }
  #view3d.open { display: block; }
  #v3d-map { position: absolute; inset: 0; }
  #v3d-panel { position: absolute; top: 12px; left: 12px; z-index: 2; width: 270px; max-width: calc(100vw - 24px); background: rgba(255,255,255,.96);
    border-radius: 14px; box-shadow: 0 10px 30px rgba(0,0,0,.35); padding: 12px 14px; font: 13px/1.35 system-ui, sans-serif; color: #0f172a; max-height: calc(100vh - 90px); overflow-y: auto; }
  #v3d-panel h3 { margin: 0 0 2px; font-size: 15px; } #v3d-panel .sub { color: #64748b; font-size: 12px; margin-bottom: 8px; }
  #v3d-panel .seg { display: flex; gap: 4px; margin: 6px 0; } #v3d-panel .seg button { flex: 1; border: 1px solid #cbd5e1; background: #fff; border-radius: 8px; padding: 6px 4px; font-weight: 600; font-size: 12px; cursor: pointer; }
  #v3d-panel .seg button.on { background: #0f172a; color: #fff; border-color: #0f172a; }
  #v3d-panel label.ck { display: flex; align-items: center; gap: 6px; margin: 4px 0; cursor: pointer; }
  #v3d-panel select { width: 100%; margin: 6px 0; padding: 6px; border-radius: 8px; border: 1px solid #cbd5e1; }
  #v3d-panel .lg { display: flex; align-items: center; gap: 6px; margin: 3px 0; font-size: 12px; } #v3d-panel .sw { width: 14px; height: 14px; border-radius: 3px; display: inline-block; }
  #v3d-panel .ramp { height: 10px; border-radius: 5px; background: linear-gradient(90deg,#fde68a,#f59e0b,#c2410c,#7c2d12); margin: 4px 0 2px; }
  #v3d-panel .rampl { display: flex; justify-content: space-between; font-size: 11px; color: #64748b; }
  #v3d-panel .hide-sm { } #v3d-fold { float: right; border: 0; background: transparent; font-size: 16px; cursor: pointer; }
  #v3d-panel.folded .body { display: none; }
  .v3d-search { display: flex; gap: 4px; margin: 6px 0 2px; } .v3d-search input { flex: 1; min-width: 0; padding: 8px 10px; border-radius: 10px; border: 1px solid #cbd5e1; font-size: 13px; }
  .v3d-search button { border: 0; background: #0f172a; color: #fff; border-radius: 10px; padding: 0 12px; cursor: pointer; font-size: 15px; }
  #v3d-found { min-height: 0; margin: 2px 0 6px; } #v3d-found a { color: #1d4ed8; cursor: pointer; text-decoration: underline; }
  .v3d-pop .acc { display: flex; gap: 4px; margin-top: 6px; } .v3d-pop .acc input { flex: 1; min-width: 0; padding: 5px 6px; border: 1px solid #cbd5e1; border-radius: 6px; }
  .v3d-pop .acc button { margin: 0; background: #15803d; } .v3d-pop .st { font-size: 12px; margin-top: 4px; }
  #v3d-close { position: absolute; top: 12px; right: 12px; z-index: 2; border: 0; background: #0f172a; color: #fff; border-radius: 10px; padding: 10px 14px; font-weight: 700; cursor: pointer; box-shadow: 0 6px 18px rgba(0,0,0,.35); }
  #v3d-tools { position: absolute; right: 12px; bottom: 34px; z-index: 2; display: flex; flex-direction: column; gap: 6px; }
  #v3d-tools button { border: 0; background: rgba(255,255,255,.96); border-radius: 10px; padding: 9px 12px; font-weight: 700; cursor: pointer; box-shadow: 0 6px 18px rgba(0,0,0,.3); font-size: 13px; }
  #v3d-tools button.on { background: #0f172a; color: #fff; }
  .v3d-dlb { width: 100%; margin: 8px 0 2px; border: 0; background: #1d4ed8; color: #fff; border-radius: 10px; padding: 9px; font-weight: 700; cursor: pointer; }
  .v3d-dlb.on { background: #0f172a; }
  #v3d-dl { border-top: 1px solid #e2e8f0; margin-top: 6px; padding-top: 6px; }
  .v3d-dlgrid { display: grid; grid-template-columns: 1fr 1fr; gap: 5px; }
  .v3d-dlgrid button { border: 1px solid #cbd5e1; background: #fff; border-radius: 9px; padding: 6px 4px; cursor: pointer; display: flex; flex-direction: column; align-items: center; line-height: 1.2; }
  .v3d-dlgrid button:hover { border-color: #1d4ed8; background: #eff6ff; } .v3d-dlgrid button small { color: #64748b; font-size: 10.5px; }
  .v3d-dlgrid button.wide { grid-column: 1 / -1; }
  #v3d-msg { position: absolute; left: 50%; top: 50%; transform: translate(-50%,-50%); color: #fff; font: 600 15px system-ui, sans-serif; z-index: 1; text-align: center; }
  .v3d-pop { font: 13px/1.4 system-ui, sans-serif; } .v3d-pop b.t { font-size: 14px; } .v3d-pop button { margin-top: 6px; border: 0; background: #0f172a; color: #fff; border-radius: 6px; padding: 5px 10px; cursor: pointer; }
  @media (max-width: 768px) {
    #v3d-panel { top: 8px; left: 8px; right: 62px; width: auto; padding: 8px 10px; font-size: 12px; max-height: 58vh; overflow: auto; }
    #v3d-panel h3 { font-size: 14px; } #v3d-panel .sub { margin-bottom: 4px; }
    #v3d-close { top: 8px; right: 8px; padding: 9px 11px; font-size: 13px; }
    #v3d-tools { display: none !important; }
    #view3d .maplibregl-ctrl-bottom-left .maplibregl-ctrl-group { display: none; }   /* the pad replaces these buttons */
  }`;

// Is 3D graphics (WebGL) available on this device?
function v3dWebGL() {
  try { const c = document.createElement('canvas'); return !!(window.WebGLRenderingContext && (c.getContext('webgl2') || c.getContext('webgl') || c.getContext('experimental-webgl'))); }
  catch (e) { return false; }
}
function v3dSetup() {
  if ($('view3d')) return;
  if (isMobile()) V3D.osm = false;                                  // the other buildings of the city are heavy for a phone
  const st = document.createElement('style'); st.textContent = V3D_CSS; document.head.appendChild(st);
  const box = document.createElement('div'); box.id = 'view3d';
  box.innerHTML = `<div id="v3d-map"></div><div id="v3d-msg">⏳ Chargement de la vue 3D…</div>
    <div id="v3d-panel"><button id="v3d-fold" type="button" title="Réduire">▾</button>
      <h3>🏙️ Bâtiments en 3D</h3><div class="sub" id="v3d-count"></div>
      <form id="v3d-find" class="v3d-search" autocomplete="off"><input id="v3d-q" type="search" placeholder="Nom, N° de permis, dossier, quartier…" spellcheck="false"><button type="submit" title="Rechercher">🔍</button></form>
      <div id="v3d-found" class="sub"></div>
      <div class="body">
        <b>Couleur des bâtiments</b>
        <div class="seg" id="v3d-color"><button type="button" data-c="comp" class="on">Conformité</button><button type="button" data-c="height">Hauteur</button></div>
        <div id="v3d-legend"></div>
        <b>Fond de carte</b>
        <div class="seg" id="v3d-base"><button type="button" data-b="sat" class="on">Satellite</button><button type="button" data-b="osm">Plan</button></div>
        <label class="ck"><input type="checkbox" id="v3d-osm" checked> Autres bâtiments de la ville (OSM)</label>
        <label class="ck"><input type="checkbox" id="v3d-terrain"> Relief (collines de Yaoundé)</label>
        <label class="ck staff-only"><input type="checkbox" id="v3d-dos" checked> Dossiers déposés (en attente / refusés)</label>
        <div class="sub" style="margin:6px 0 0">Clic droit + glisser (ou 2 doigts) pour incliner et tourner.</div>
        <button type="button" id="v3d-dl-btn" class="v3d-dlb">⬇️ Télécharger les bâtiments 3D</button>
        <div id="v3d-dl" hidden>
          <b>Quels bâtiments ?</b>
          <div class="seg" id="v3d-dl-scope"><button type="button" data-s="all" class="on">Tous</button><button type="button" data-s="view">Dans la vue</button><button type="button" data-s="hits">Recherche</button></div>
          <label class="ck"><input type="checkbox" id="v3d-dl-parcels" checked> Avec les parcelles</label>
          <label class="ck staff-only"><input type="checkbox" id="v3d-dl-dos"> Avec les dossiers déposés</label>
          <div class="sub" id="v3d-dl-n" style="margin:4px 0"></div>
          <div class="v3d-dlgrid">
            <button type="button" data-f="kml"><b>KML</b><small>Google Earth</small></button>
            <button type="button" data-f="obj"><b>OBJ</b><small>Blender, SketchUp</small></button>
            <button type="button" data-f="cityjson"><b>CityJSON</b><small>SIG 3D (LoD1)</small></button>
            <button type="button" data-f="geojson"><b>GeoJSON</b><small>QGIS, ArcGIS</small></button>
            <button type="button" data-f="png" class="wide"><b>🖼️ Image PNG</b><small>de la vue 3D actuelle</small></button>
          </div>
          <div class="sub" id="v3d-dl-st" style="margin:4px 0 0"></div>
        </div>
      </div></div>
    <button id="v3d-close" type="button">✕ Fermer la 3D</button>
    <div id="v3d-tools"><button id="v3d-pitch" type="button" class="on">3D</button><button id="v3d-rotate" type="button">⟳ Tourner</button><button id="v3d-north" type="button">⬆ Nord</button></div>`;
  document.body.appendChild(box);
  if (isMobile()) { $('v3d-osm').checked = false; $('v3d-panel').classList.add('folded'); $('v3d-fold').textContent = '▸'; }
  $('v3d-close').onclick = () => open3D(false);
  $('v3d-fold').onclick = () => { const p = $('v3d-panel'); p.classList.toggle('folded'); $('v3d-fold').textContent = p.classList.contains('folded') ? '▸' : '▾'; };
  document.querySelectorAll('#v3d-color button').forEach(b => b.onclick = () => { V3D.colorBy = b.dataset.c; v3dSeg('v3d-color', b); v3dPaint(); });
  document.querySelectorAll('#v3d-base button').forEach(b => b.onclick = () => { V3D.base = b.dataset.b; v3dSeg('v3d-base', b); v3dBase(); });
  $('v3d-osm').onchange = (e) => { V3D.osm = e.target.checked; v3dOsm(); };
  $('v3d-terrain').onchange = (e) => { V3D.terrain = e.target.checked; v3dTerrain(); };
  $('v3d-pitch').onclick = () => { const m = V3D.map; if (!m) return; const flat = m.getPitch() > 5; m.easeTo({ pitch: flat ? 0 : 60, duration: 900 }); $('v3d-pitch').textContent = flat ? '2D' : '3D'; $('v3d-pitch').classList.toggle('on', !flat); };
  $('v3d-rotate').onclick = () => v3dRotate(!V3D.rot);
  $('v3d-north').onclick = () => V3D.map && V3D.map.easeTo({ bearing: 0, duration: 800 });
  $('v3d-find').onsubmit = (e) => { e.preventDefault(); v3dSearch($('v3d-q').value); };
  $('v3d-q').oninput = (e) => { if (!e.target.value.trim()) v3dSearch(''); };
  $('v3d-dos').onchange = (e) => { V3D.dossiers = e.target.checked; v3dDossierVis(); };
  $('v3d-dl-btn').onclick = () => { const d = $('v3d-dl'); d.hidden = !d.hidden; $('v3d-dl-btn').classList.toggle('on', !d.hidden); if (!d.hidden) v3dDlCount(); };
  document.querySelectorAll('#v3d-dl-scope button').forEach(b => b.onclick = () => { V3D.dlScope = b.dataset.s; v3dSeg('v3d-dl-scope', b); v3dDlCount(); });
  ['v3d-dl-parcels', 'v3d-dl-dos'].forEach(id => $(id).onchange = v3dDlCount);
  document.querySelectorAll('.v3d-dlgrid button').forEach(b => b.onclick = () => v3dExport(b.dataset.f));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && V3D.open) open3D(false); });
}
const v3dSeg = (id, b) => document.querySelectorAll(`#${id} button`).forEach(x => x.classList.toggle('on', x === b));

// MapLibre GL is loaded from the CDN the first time only
function v3dLoadLib() {
  if (window.maplibregl) return Promise.resolve(window.maplibregl);
  if (V3D.lib) return V3D.lib;
  V3D.lib = new Promise((ok, ko) => {
    const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = 'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css'; document.head.appendChild(css);
    const s = document.createElement('script'); s.src = 'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js';
    s.onload = () => ok(window.maplibregl); s.onerror = () => { V3D.lib = null; ko(new Error('bibliothèque 3D non chargée (connexion Internet ?)')); };
    document.head.appendChild(s);
  });
  return V3D.lib;
}

// Number of levels above ground ("R+2" = 3 levels) and height in metres (3 m per level when the height is not given)
function v3dLevels(r) {
  const raw = String(r.etages_hors_sol || r.nombre_planchers || '1');
  return Math.max(1, parseInt((raw.match(/\d+/) || ['1'])[0], 10) + (/^\s*(g|r|rdc)\s*\+/i.test(raw) ? 1 : 0));
}
function v3dHeight(r) { const h = parseFloat(r.hauteur_construction); return h > 0 ? h : v3dLevels(r) * 3; }
// Polygons (and multipolygons) of a stored geometry, in WGS84
function v3dPolys(raw) {
  const g = raw && toWGS84Geom(raw);
  if (!g) return [];
  const list = g.type === 'FeatureCollection' ? g.features.map(f => f.geometry) : g.geometries ? g.geometries : [g.geometry || g];
  return list.filter(x => x && (x.type === 'Polygon' || x.type === 'MultiPolygon'));
}
// GeoJSON of the permits: buildings (extruded) and parcels (flat)
function v3dBuildData() {
  const blds = [], parcels = [];
  globalPermitData.forEach((r, idx) => {
    const key = String(r.permis_id || r.numero_permis || idx);
    let comp = null; try { comp = checkZoningCompliance(r).isCompliant; } catch (e) {}
    const props = { key, idx, num: String(na(r.numero_permis)), holder: String(holderOf(r)), h: +v3dHeight(r).toFixed(1), lv: v3dLevels(r), ok: comp === true,
      given: parseFloat(r.hauteur_construction) > 0, q: String(r.map_quartier || r.quartier || ''), arr: String(r.map_commune || r.permit_arrondissement || '') };
    v3dPolys(r.building_geom).forEach(geometry => blds.push({ type: 'Feature', geometry, properties: props }));
    v3dPolys(r.parcel_geom).forEach(geometry => parcels.push({ type: 'Feature', geometry, properties: { key, num: props.num } }));
  });
  V3D.data = { type: 'FeatureCollection', features: blds };
  // files of the register not yet accepted (staff only): their plot, and the volume asked (levels × 3 m)
  const dos = [];
  (isStaffUser() ? DOS.list : []).filter(d => d.decision !== 'Accordé' && d.parcelle_geojson).forEach(d => {
    const raw = String(d.nombre_niveaux || '1');
    const lv = Math.max(1, parseInt((raw.match(/\d+/) || ['1'])[0], 10) + (/^\s*(g|r|rdc)\s*\+/i.test(raw) ? 1 : 0));
    const props = { key: 'D' + d.dossier_id, did: d.dossier_id, num: String(d.numero_dossier || ''), holder: String(d.proprietaire_nom || ''), dec: d.decision,
      lv, h: parseFloat(d.hauteur_m) > 0 ? +parseFloat(d.hauteur_m) : lv * 3, q: String(d.quartier || ''), arr: String(d.arrondissement || ''), works: [d.nature_travaux, d.usage_bati].filter(Boolean).join(' · '),
      dep: d.date_depot ? fmtDay(fullDate(d.date_depot)) : '', motif: String(d.motif_decision || ''), zone: d.zone_code ? `${d.zone_code} – ${d.zone_vocation || ''}` : '' };
    const gj = (v) => { try { const g = typeof v === 'string' ? JSON.parse(v) : v; return g && (g.type === 'Polygon' || g.type === 'MultiPolygon') ? g : null; } catch (e) { return null; } };
    const g = gj(d.parcelle_geojson), b = gj(d.batiment_geojson);
    if (g) dos.push({ type: 'Feature', geometry: g, properties: { ...props, kind: 'p' } });                 // dashed plot
    if (b || g) dos.push({ type: 'Feature', geometry: b || g, properties: { ...props, kind: 'b' } });     // volume: the building, or the whole plot
  });
  // search index: every permit and file that can be placed on the 3D map
  const words = (p) => normTxt([p.num, p.holder, p.q, p.arr].join(' '));
  const all = new Map();
  blds.concat(parcels, dos).forEach(f => {
    const p = f.properties, k = p.key, e = all.get(k) || { key: k, label: '', text: '', feats: [], dossier: !!p.did };
    e.feats.push(f);
    if (p.holder !== undefined) { e.text = words(p); e.label = `${p.did ? 'Dossier' : 'Permis'} ${p.num}${p.holder ? ' — ' + p.holder : ''}`; }
    all.set(k, e);
  });
  globalPermitData.forEach((r, idx) => { const e = all.get(String(r.permis_id || r.numero_permis || idx)); if (e && !e.text) { e.text = normTxt([r.numero_permis, holderOf(r), r.map_quartier, r.quartier, r.map_commune].join(' ')); e.label = `Permis ${na(r.numero_permis)} — ${holderOf(r)}`; } });
  V3D.all = [...all.values()];
  return { blds: V3D.data, parcels: { type: 'FeatureCollection', features: parcels }, dos: { type: 'FeatureCollection', features: dos } };
}

function v3dStyle() {
  return { version: 8,
    sources: {
      sat: { type: 'raster', tiles: ['https://mt1.google.com/vt/lyrs=s&x={x}&y={y}&z={z}'], tileSize: 256, maxzoom: 20, attribution: 'Imagery © Google' },
      osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, maxzoom: 19, attribution: '© OpenStreetMap contributors' }
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': '#0f172a' } },
      { id: 'sat', type: 'raster', source: 'sat', paint: { 'raster-saturation': -0.15, 'raster-contrast': 0.05 } },
      { id: 'osm', type: 'raster', source: 'osm', layout: { visibility: 'none' } }
    ] };
}

async function open3D(open) {
  v3dSetup();
  V3D.open = open;
  $('view3d').classList.toggle('open', open);
  if (!open) { v3dRotate(false); return; }
  try { const el = document.querySelector('.fabs'); el.classList.remove('open'); } catch (e) {}
  let lib;
  try { lib = await v3dLoadLib(); } catch (e) { setHTML('v3d-msg', '❌ ' + esc(e.message)); return; }
  const { blds, parcels, dos } = v3dBuildData();
  const n = blds.features.length;
  const hs = blds.features.map(f => f.properties.h);
  const nd = new Set(dos.features.map(f => f.properties.key)).size;
  setHTML('v3d-count', (n ? `${new Set(blds.features.map(f => f.properties.key)).size} bâtiment(s) de permis · ${Math.min(...hs)}–${Math.max(...hs)} m de haut` : 'Aucun bâtiment dessiné dans les permis chargés.')
    + (nd ? ` · ${nd} dossier(s) déposé(s)` : ''));
  setHTML('v3d-found', ''); v3dHighlight([]);
  if (!V3D.map) {
    const c = map.getCenter();
    if (!v3dWebGL()) { setHTML('v3d-msg', '❌ Cet appareil ou ce navigateur ne peut pas afficher la 3D (WebGL désactivé).<br><small>Essayez Chrome à jour, désactivez le mode « économie de données / batterie », ou utilisez un ordinateur.</small>'); return; }
    try {
      V3D.map = new lib.Map({ container: 'v3d-map', style: v3dStyle(), center: [c.lng, c.lat], zoom: Math.max(1, map.getZoom() - 1),
        pitch: 60, bearing: -20, maxPitch: 80, attributionControl: { compact: true },
        antialias: !isMobile(),                                      // phones: lighter rendering
        pixelRatio: Math.min(window.devicePixelRatio || 1, isMobile() ? 1.5 : 2),
        fadeDuration: isMobile() ? 0 : 300 });
    } catch (e) { V3D.map = null; setHTML('v3d-msg', '❌ La 3D n\'a pas pu démarrer sur cet appareil : ' + esc(e.message)); return; }
    V3D.map.on('error', (e) => console.warn('MBANI 3D:', e && e.error ? e.error.message : e));
    V3D.map.on('webglcontextlost', () => setHTML('v3d-msg', '⚠️ Mémoire graphique du téléphone saturée : fermez la 3D, puis rouvrez-la (ou désactivez le relief et les autres bâtiments).'));
    V3D.map.addControl(new lib.NavigationControl({ visualizePitch: true }), 'bottom-left');
    V3D.map.addControl(new lib.ScaleControl({ unit: 'metric' }), 'bottom-left');
    ['mousedown', 'touchstart', 'wheel'].forEach(ev => V3D.map.getCanvasContainer().addEventListener(ev, () => v3dRotate(false), { passive: true }));
    await new Promise(res => V3D.map.once('load', res));
    v3dLayers(lib, blds, parcels, dos);
  } else {
    V3D.map.resize();
    V3D.map.getSource('p-bld').setData(blds);
    V3D.map.getSource('p-parcel').setData(parcels);
    V3D.map.getSource('d-plot').setData(dos);
  }
  setTimeout(() => { const q = $('v3d-q'); if (q && !isMobile()) q.focus(); }, 300);
  setHTML('v3d-msg', '');
  // where to look: the permit selected on the 2D map, else the 2D view if close enough, else all permits
  const sel = activeKey && blds.features.filter(f => f.properties.key === String(activeKey).split('#')[0]);
  if (sel && sel.length) v3dFly(sel, 18.3);
  else if (map.getZoom() >= 15) V3D.map.jumpTo({ center: [map.getCenter().lng, map.getCenter().lat], zoom: map.getZoom() - 1 + 0.5, pitch: 60, bearing: -20 });
  else if (n) v3dFly(blds.features, 17);
}

function v3dLayers(lib, blds, parcels, dos) {
  const m = V3D.map;
  try { m.setLight({ anchor: 'viewport', color: '#ffffff', intensity: 0.45, position: [1.3, 210, 40] }); } catch (e) {}
  m.addSource('p-parcel', { type: 'geojson', data: parcels });
  m.addSource('p-bld', { type: 'geojson', data: blds });
  m.addLayer({ id: 'p-parcel-fill', type: 'fill', source: 'p-parcel', paint: { 'fill-color': '#00d2ff', 'fill-opacity': 0.18 } });
  m.addLayer({ id: 'p-parcel-line', type: 'line', source: 'p-parcel', paint: { 'line-color': '#00d2ff', 'line-width': 2.5 } });
  m.addLayer({ id: 'p-bld-shadow', type: 'fill', source: 'p-bld', paint: { 'fill-color': '#000', 'fill-opacity': 0.35, 'fill-translate': [3, 3] } });
  m.addLayer({ id: 'p-bld', type: 'fill-extrusion', source: 'p-bld',
    paint: { 'fill-extrusion-color': '#22c55e', 'fill-extrusion-height': ['get', 'h'], 'fill-extrusion-base': 0,
      'fill-extrusion-opacity': 0.95, 'fill-extrusion-vertical-gradient': true } });
  m.addLayer({ id: 'p-bld-line', type: 'line', source: 'p-bld', paint: { 'line-color': '#ffffff', 'line-width': 1, 'line-opacity': 0.7 } });
  // files not yet accepted: dashed plot + see-through volume asked (orange = stand-by, red = refused)
  const DCOL = ['match', ['get', 'dec'], 'Refusé', '#dc2626', '#f59e0b'];
  m.addSource('d-plot', { type: 'geojson', data: dos });
  m.addLayer({ id: 'd-plot-fill', type: 'fill', source: 'd-plot', filter: ['!=', ['get', 'kind'], 'b'], paint: { 'fill-color': DCOL, 'fill-opacity': 0.2 } });
  m.addLayer({ id: 'd-plot-line', type: 'line', source: 'd-plot', filter: ['!=', ['get', 'kind'], 'b'], paint: { 'line-color': DCOL, 'line-width': 2.5, 'line-dasharray': [2, 1.5] } });
  m.addLayer({ id: 'd-vol', type: 'fill-extrusion', source: 'd-plot', filter: ['==', ['get', 'kind'], 'b'], paint: { 'fill-extrusion-color': DCOL, 'fill-extrusion-height': ['get', 'h'], 'fill-extrusion-opacity': 0.45 } });
  // search result: yellow outline on the plots and buildings found
  m.addLayer({ id: 'hl-parcel', type: 'line', source: 'p-parcel', filter: ['in', ['get', 'key'], ['literal', []]], paint: { 'line-color': '#facc15', 'line-width': 5 } });
  m.addLayer({ id: 'hl-bld', type: 'line', source: 'p-bld', filter: ['in', ['get', 'key'], ['literal', []]], paint: { 'line-color': '#facc15', 'line-width': 4 } });
  m.addLayer({ id: 'hl-dos', type: 'line', source: 'd-plot', filter: ['in', ['get', 'key'], ['literal', []]], paint: { 'line-color': '#facc15', 'line-width': 5 } });
  ['d-vol', 'd-plot-fill'].forEach(id => {
    m.on('mouseenter', id, () => { m.getCanvas().style.cursor = 'pointer'; });
    m.on('mouseleave', id, () => { m.getCanvas().style.cursor = ''; });
    m.on('click', id, (e) => { if (!m.queryRenderedFeatures(e.point, { layers: ['p-bld'] }).length) v3dDossierPopup(e.features[0].properties, e.lngLat); });
  });
  v3dPaint(); v3dOsm(); v3dTerrain(); v3dDossierVis();
  m.on('mouseenter', 'p-bld', () => { m.getCanvas().style.cursor = 'pointer'; });
  m.on('mouseleave', 'p-bld', () => { m.getCanvas().style.cursor = ''; });
  m.on('click', 'p-bld', (e) => v3dPermitPopup(e.features[0].properties, e.lngLat));
}

// Colours: compliance (green / red) or height (yellow -> dark brown)
function v3dPaint() {
  const m = V3D.map; if (!m || !m.getLayer('p-bld')) return v3dLegend();
  const color = V3D.colorBy === 'height'
    ? ['interpolate', ['linear'], ['get', 'h'], 3, '#fde68a', 9, '#f59e0b', 15, '#c2410c', 30, '#7c2d12']
    : ['case', ['get', 'ok'], '#22c55e', '#ef4444'];
  m.setPaintProperty('p-bld', 'fill-extrusion-color', color);
  v3dLegend();
}
// ---- Download of the 3D buildings: KML (Google Earth), OBJ (Blender, SketchUp), CityJSON LoD1, GeoJSON, PNG ----
// The buildings are block models (LoD1): footprint raised to the height of the permit (or levels x 3 m), on the ground (z = 0).
// Names of holders go out only for the staff; a public visitor gets the permit number, the height and the place.
function v3dDlItems() {
  const scope = V3D.dlScope || 'all', withP = $('v3d-dl-parcels') && $('v3d-dl-parcels').checked;
  const withD = isStaffUser() && $('v3d-dl-dos') && $('v3d-dl-dos').checked;
  const src = v3dBuildData();
  let keys = null;
  if (scope === 'hits') keys = new Set((V3D.hits || []).map(h => h.key));
  const inView = (f) => {
    if (scope !== 'view' || !V3D.map) return true;
    const b = V3D.map.getBounds(); let x = 0, y = 0, k = 0;
    const walk = (c) => typeof c[0] === 'number' ? (x += c[0], y += c[1], k++) : c.forEach(walk);
    walk(f.geometry.coordinates); return k && b.contains([x / k, y / k]);
  };
  const keep = (f) => (!keys || keys.has(f.properties.key)) && inView(f);
  const out = [];
  src.blds.features.filter(keep).forEach(f => out.push({ kind: 'bld', f, h: f.properties.h, col: f.properties.ok ? 'ok' : 'no' }));
  if (withP) src.parcels.features.filter(keep).forEach(f => out.push({ kind: 'parcel', f, h: 0, col: 'parcel' }));
  if (withD) src.dos.features.filter(keep).forEach(f => out.push(f.properties.kind === 'b'
    ? { kind: 'dos', f, h: f.properties.h, col: f.properties.dec === 'Refusé' ? 'ref' : 'wait' }
    : (withP ? { kind: 'parcel', f, h: 0, col: 'parcel' } : null)));
  return out.filter(Boolean);
}
function v3dDlCount() {
  const it = v3dDlItems(), b = it.filter(x => x.kind !== 'parcel').length, p = it.length - b;
  setHTML('v3d-dl-n', (V3D.dlScope === 'hits' && !(V3D.hits || []).length) ? '⚠️ Faites d\'abord une recherche (case ci-dessus).'
    : `${b} bâtiment(s)${p ? ` et ${p} parcelle(s)` : ''} à exporter.`);
}
// Info written in the files: no holder name for a public visitor
function v3dDlProps(x) {
  const p = x.f.properties, staff = isStaffUser();
  const o = { type: x.kind === 'parcel' ? 'parcelle' : x.kind === 'dos' ? 'dossier' : 'batiment_permis', numero: p.num || '' };
  if (x.kind !== 'parcel') Object.assign(o, { hauteur_m: +(+x.h).toFixed(1), niveaux: p.lv || null, hauteur_donnee: p.given === undefined ? null : !!p.given,
    conformite: x.kind === 'bld' ? (p.ok ? 'conforme' : 'non conforme') : (p.dec || 'En attente'), quartier: p.q || '', arrondissement: p.arr || '' });
  if (staff && p.holder) o.titulaire = p.holder;
  return o;
}
// Outer rings of a feature, in WGS84 and in UTM 32N (anticlockwise, without the repeated last point)
function v3dRings(f) {
  const g = f.geometry, polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
  return polys.map(pl => {
    let r = pl[0].slice(); if (r.length > 1 && r[0][0] === r[r.length - 1][0] && r[0][1] === r[r.length - 1][1]) r.pop();
    let u = r.map(c => toUTM(c[0], c[1])), a = 0;
    u.forEach((p, i) => { const q = u[(i + 1) % u.length]; a += p[0] * q[1] - q[0] * p[1]; });
    if (a < 0) { r = r.reverse(); u = u.reverse(); }
    return { ll: r, utm: u };
  }).filter(r => r.ll.length >= 3);
}
const V3D_COL = { ok: [34, 197, 94], no: [239, 68, 68], wait: [245, 158, 11], ref: [220, 38, 38], parcel: [0, 210, 255] };
const V3D_COLNAME = { ok: 'Permis conforme', no: 'Permis non conforme', wait: 'Dossier en attente', ref: 'Dossier refusé', parcel: 'Parcelle' };
function v3dSave(name, data, type) {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
// Small ZIP writer (no compression), to give an OBJ with its colours (MTL) and a note in one file
function v3dZip(files) {
  const T = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; T[n] = c >>> 0; }
  const crc = (b) => { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = T[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  const enc = new TextEncoder(), parts = [], cen = []; let off = 0;
  const d = new Date(), dt = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)), dd = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate());
  files.forEach(([name, text]) => {
    const nm = enc.encode(name), data = enc.encode(text), c = crc(data);
    const h = new DataView(new ArrayBuffer(30));
    [[0, 0x04034b50, 4], [4, 20, 2], [6, 0x0800, 2], [8, 0, 2], [10, dt, 2], [12, dd, 2], [14, c, 4], [18, data.length, 4], [22, data.length, 4], [26, nm.length, 2], [28, 0, 2]]
      .forEach(([o, v, n]) => n === 4 ? h.setUint32(o, v, true) : h.setUint16(o, v, true));
    const ce = new DataView(new ArrayBuffer(46));
    [[0, 0x02014b50, 4], [4, 20, 2], [6, 20, 2], [8, 0x0800, 2], [10, 0, 2], [12, dt, 2], [14, dd, 2], [16, c, 4], [20, data.length, 4], [24, data.length, 4], [28, nm.length, 2],
      [30, 0, 2], [32, 0, 2], [34, 0, 2], [36, 0, 2], [38, 0, 4], [42, off, 4]].forEach(([o, v, n]) => n === 4 ? ce.setUint32(o, v, true) : ce.setUint16(o, v, true));
    parts.push(h, nm, data); cen.push(ce, nm); off += 30 + nm.length + data.length;
  });
  const size = cen.reduce((s, x) => s + x.byteLength, 0), e = new DataView(new ArrayBuffer(22));
  [[0, 0x06054b50, 4], [8, files.length, 2], [10, files.length, 2], [12, size, 4], [16, off, 4]].forEach(([o, v, n]) => n === 4 ? e.setUint32(o, v, true) : e.setUint16(o, v, true));
  return new Blob([...parts, ...cen, e], { type: 'application/zip' });
}

function v3dKML(items) {
  const x = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const abgr = (c, a) => [a, c[2], c[1], c[0]].map(v => v.toString(16).padStart(2, '0')).join('');
  const styles = Object.entries(V3D_COL).map(([k, c]) => `<Style id="${k}"><LineStyle><color>${abgr(c, 255)}</color><width>${k === 'parcel' ? 2 : 1}</width></LineStyle><PolyStyle><color>${abgr(c, k === 'parcel' ? 70 : 220)}</color></PolyStyle></Style>`).join('');
  const pm = items.map(it => {
    const p = v3dDlProps(it), d = Object.entries(p).filter(([, v]) => v !== '' && v !== null).map(([k, v]) => `<Data name="${x(k)}"><value>${x(v)}</value></Data>`).join('');
    const polys = v3dRings(it.f).map(r => {
      const cs = r.ll.concat([r.ll[0]]).map(c => `${c[0].toFixed(7)},${c[1].toFixed(7)},${it.kind === 'parcel' ? 0 : (+it.h).toFixed(2)}`).join(' ');
      return it.kind === 'parcel' ? `<Polygon><tessellate>1</tessellate><altitudeMode>clampToGround</altitudeMode><outerBoundaryIs><LinearRing><coordinates>${cs}</coordinates></LinearRing></outerBoundaryIs></Polygon>`
        : `<Polygon><extrude>1</extrude><altitudeMode>relativeToGround</altitudeMode><outerBoundaryIs><LinearRing><coordinates>${cs}</coordinates></LinearRing></outerBoundaryIs></Polygon>`;
    }).join('');
    const nm = `${p.type === 'parcelle' ? 'Parcelle' : p.type === 'dossier' ? 'Dossier' : 'Permis'} ${p.numero}${p.hauteur_m ? ` — ${p.hauteur_m} m` : ''}`;
    return `<Placemark><name>${x(nm)}</name><styleUrl>#${it.col}</styleUrl><ExtendedData>${d}</ExtendedData><MultiGeometry>${polys}</MultiGeometry></Placemark>`;
  });
  const fold = (k, t) => { const l = items.map((it, i) => it.kind === k ? pm[i] : '').join(''); return l ? `<Folder><name>${t}</name>${l}</Folder>` : ''; };
  return `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>MBANI WebGIS — bâtiments 3D (${fmtDay(new Date())})</name>`
    + `<description>Bâtiments des permis de construire de Yaoundé élevés à leur hauteur (LoD1). Source : MBANI WebGIS.</description>${styles}`
    + fold('bld', 'Bâtiments des permis') + fold('dos', 'Dossiers déposés') + fold('parcel', 'Parcelles') + `</Document></kml>`;
}

// OBJ: local metres from an origin in UTM 32N (written in the note), Y = height (convention of Blender and most 3D viewers)
function v3dOBJ(items) {
  let mx = Infinity, my = Infinity;
  items.forEach(it => v3dRings(it.f).forEach(r => r.utm.forEach(p => { mx = Math.min(mx, p[0]); my = Math.min(my, p[1]); })));
  const ox = Math.floor(mx / 100) * 100, oy = Math.floor(my / 100) * 100;
  const v = [], f = [], o = [`# MBANI WebGIS — bâtiments 3D (LoD1) — ${fmtDay(new Date())}`, `# Origine (0,0,0) = UTM 32N (EPSG:32632) X ${ox} m, Y ${oy} m ; axe Y = hauteur (m) ; axe -Z = nord`, 'mtllib batiments_3d.mtl'];
  let n = 0;
  const V = (x, y, h) => { v.push(`v ${(x - ox).toFixed(3)} ${(+h).toFixed(3)} ${(-(y - oy)).toFixed(3)}`); return ++n; };
  items.forEach((it, i) => {
    const p = v3dDlProps(it);
    f.push(`o ${(p.type + '_' + (p.numero || i)).replace(/[^\w.-]+/g, '_')}_${i + 1}`, `usemtl ${it.col}`);
    v3dRings(it.f).forEach(r => {
      const h = it.kind === 'parcel' ? 0.05 : Math.max(0.1, +it.h);
      const bot = r.utm.map(q => V(q[0], q[1], it.kind === 'parcel' ? 0.02 : 0)), top = r.utm.map(q => V(q[0], q[1], h));
      f.push('f ' + top.join(' '));                                   // roof (seen from above)
      if (it.kind === 'parcel') return;
      f.push('f ' + bot.slice().reverse().join(' '));                 // floor
      for (let k = 0; k < r.utm.length; k++) { const k2 = (k + 1) % r.utm.length; f.push(`f ${bot[k]} ${bot[k2]} ${top[k2]} ${top[k]}`); }   // walls
    });
  });
  const mtl = Object.entries(V3D_COL).map(([k, c]) => `newmtl ${k}\n# ${V3D_COLNAME[k]}\nKd ${c.map(x => (x / 255).toFixed(3)).join(' ')}\nKa 0.1 0.1 0.1\nd ${k === 'parcel' ? 0.5 : 1}\nillum 1\n`).join('\n');
  const note = `MBANI WebGIS — bâtiments 3D (LoD1)\r\nDate : ${fmtDay(new Date())}\r\n\r\nFichiers : batiments_3d.obj (géométrie) et batiments_3d.mtl (couleurs). Gardez-les dans le même dossier.\r\n`
    + `Unités : mètres. Axe Y = hauteur ; axe X = est ; axe -Z = nord.\r\nOrigine (0,0,0) = WGS 84 / UTM zone 32N (EPSG:32632) : X = ${ox} m, Y = ${oy} m.\r\n`
    + `Hauteur : hauteur du permis, ou niveaux x 3 m quand elle n'est pas donnée. Le sol est plat (z = 0) : le relief n'est pas inclus.\r\n\r\n`
    + `Couleurs : vert = permis conforme ; rouge = non conforme ; orange = dossier en attente ; rouge foncé = dossier refusé ; bleu clair = parcelle.\r\n\r\n`
    + `Ouvrir : Blender (Fichier > Importer > Wavefront .obj), SketchUp (Fichier > Importer, version Pro ou extension OBJ), Visionneuse 3D de Windows, MeshLab.\r\n`;
  return v3dZip([['batiments_3d.obj', o.concat(v, f).join('\n') + '\n'], ['batiments_3d.mtl', mtl], ['LISEZ-MOI.txt', note]]);
}

// CityJSON 1.1, LoD1 solids in UTM 32N, coordinates in millimetres (transform)
function v3dCityJSON(items) {
  let mx = Infinity, my = Infinity;
  items.forEach(it => v3dRings(it.f).forEach(r => r.utm.forEach(p => { mx = Math.min(mx, p[0]); my = Math.min(my, p[1]); })));
  const tx = Math.floor(mx), ty = Math.floor(my), verts = [], idx = new Map(), objs = {};
  const V = (x, y, z) => { const a = [Math.round((x - tx) * 1000), Math.round((y - ty) * 1000), Math.round(z * 1000)], k = a.join(','); if (!idx.has(k)) { idx.set(k, verts.length); verts.push(a); } return idx.get(k); };
  items.forEach((it, i) => {
    const p = v3dDlProps(it), id = `${p.type}_${String(p.numero || i).replace(/[^\w.-]+/g, '_')}_${i + 1}`;
    const rings = v3dRings(it.f);
    if (it.kind === 'parcel') {
      objs[id] = { type: 'LandUse', attributes: p, geometry: [{ type: 'MultiSurface', lod: '1', boundaries: rings.map(r => [r.utm.map(q => V(q[0], q[1], 0))]) }] };
      return;
    }
    const h = Math.max(0.1, +it.h);
    const solids = rings.map(r => {
      const b = r.utm.map(q => V(q[0], q[1], 0)), t = r.utm.map(q => V(q[0], q[1], h)), shell = [[b.slice().reverse()], [t]];
      for (let k = 0; k < b.length; k++) { const k2 = (k + 1) % b.length; shell.push([[b[k], b[k2], t[k2], t[k]]]); }
      return [shell];
    });
    objs[id] = { type: 'Building', attributes: { ...p, measuredHeight: +h.toFixed(2), storeysAboveGround: p.niveaux || undefined },
      geometry: solids.length === 1 ? [{ type: 'Solid', lod: '1', boundaries: solids[0] }] : [{ type: 'MultiSolid', lod: '1', boundaries: solids }] };
  });
  return JSON.stringify({ type: 'CityJSON', version: '1.1', transform: { scale: [0.001, 0.001, 0.001], translate: [tx, ty, 0] },
    metadata: { referenceSystem: 'https://www.opengis.net/def/crs/EPSG/0/32632', title: 'MBANI WebGIS — bâtiments des permis de construire, Yaoundé (LoD1)', referenceDate: new Date().toISOString().slice(0, 10) },
    CityObjects: objs, vertices: verts });
}

function v3dGeoJSON(items) {
  return JSON.stringify({ type: 'FeatureCollection', name: 'mbani_batiments_3d',
    features: items.map(it => ({ type: 'Feature', properties: { ...v3dDlProps(it), base_m: 0, couleur: V3D_COLNAME[it.col] },
      geometry: it.f.geometry })) });
}

// Image of the current 3D view, with a title band, the date and the north
function v3dPNG() {
  const m = V3D.map; if (!m) return;
  setHTML('v3d-dl-st', '⏳ Capture de la vue…');
  m.once('render', () => {
    const src = m.getCanvas(), W = src.width, H = src.height, band = Math.round(H * 0.07), c = document.createElement('canvas');
    c.width = W; c.height = H + band; const g = c.getContext('2d');
    g.drawImage(src, 0, 0);
    g.fillStyle = '#0f172a'; g.fillRect(0, H, W, band);
    g.fillStyle = '#fff'; g.font = `700 ${Math.round(band * 0.36)}px system-ui, sans-serif`; g.textBaseline = 'middle';
    g.fillText('MBANI WebGIS — Bâtiments des permis de construire en 3D, Yaoundé', band * 0.4, H + band / 2);
    g.font = `${Math.round(band * 0.28)}px system-ui, sans-serif`; g.textAlign = 'right';
    g.fillText(`${fmtDay(new Date())} · Imagerie © Google · © OpenStreetMap`, W - band * 0.4, H + band / 2);
    const r = band * 0.55, cx = W - r * 1.6, cy = r * 1.6;                          // north arrow turned with the camera
    g.save(); g.translate(cx, cy); g.fillStyle = 'rgba(255,255,255,.9)'; g.beginPath(); g.arc(0, 0, r, 0, 7); g.fill();
    g.rotate(-m.getBearing() * Math.PI / 180); g.fillStyle = '#b91c1c'; g.beginPath(); g.moveTo(0, -r * 0.8); g.lineTo(r * 0.3, r * 0.3); g.lineTo(-r * 0.3, r * 0.3); g.fill();
    g.fillStyle = '#0f172a'; g.textAlign = 'center'; g.font = `700 ${Math.round(r * 0.5)}px system-ui`; g.fillText('N', 0, r * 0.55); g.restore();
    try { c.toBlob(b => { v3dSave(`mbani_vue_3d_${new Date().toISOString().slice(0, 10)}.png`, b); setHTML('v3d-dl-st', '<span style="color:#15803d">✅ Image enregistrée.</span>'); }, 'image/png'); }
    catch (e) { setHTML('v3d-dl-st', '❌ Capture impossible : ' + esc(e.message)); }
  });
  m.triggerRepaint();
}

function v3dExport(fmt) {
  if (fmt === 'png') return v3dPNG();
  const items = v3dDlItems();
  if (!items.some(x => x.kind !== 'parcel') && !items.length) { setHTML('v3d-dl-st', '<span style="color:#b91c1c">Rien à exporter : changez le choix « Quels bâtiments ? ».</span>'); return; }
  const day = new Date().toISOString().slice(0, 10), base = `mbani_batiments_3d_${day}`;
  try {
    if (fmt === 'kml') v3dSave(base + '.kml', v3dKML(items), 'application/vnd.google-earth.kml+xml');
    else if (fmt === 'obj') v3dSave(base + '_obj.zip', v3dOBJ(items));
    else if (fmt === 'cityjson') v3dSave(base + '.city.json', v3dCityJSON(items), 'application/json');
    else if (fmt === 'geojson') v3dSave(base + '.geojson', v3dGeoJSON(items), 'application/geo+json');
    const tip = { kml: 'ouvrez-le dans Google Earth : les bâtiments s\'élèvent à leur hauteur.', obj: 'décompressez, puis importez le .obj dans Blender ou SketchUp.',
      cityjson: 'ouvrez-le dans QGIS (extension CityJSON Loader) ou sur ninja.cityjson.org.', geojson: 'dans QGIS : Propriétés > Vue 3D > Extrusion = champ « hauteur_m ».' }[fmt];
    setHTML('v3d-dl-st', `<span style="color:#15803d">✅ ${items.length} objet(s) exporté(s) — ${tip}</span>`);
  } catch (e) { setHTML('v3d-dl-st', '❌ Export impossible : ' + esc(e.message)); }
}

function v3dLegend() {
  setHTML('v3d-legend', V3D.colorBy === 'height'
    ? '<div class="ramp"></div><div class="rampl"><span>3 m</span><span>9 m</span><span>15 m</span><span>30 m +</span></div>'
    : '<div class="lg"><span class="sw" style="background:#22c55e"></span>Conforme aux règles de la zone</div><div class="lg"><span class="sw" style="background:#ef4444"></span>Non conforme</div><div class="lg"><span class="sw" style="background:rgba(0,210,255,.35);border:2px solid #00d2ff"></span>Parcelle du permis</div>');
}
function v3dBase() {
  const m = V3D.map; if (!m) return;
  m.setLayoutProperty('sat', 'visibility', V3D.base === 'sat' ? 'visible' : 'none');
  m.setLayoutProperty('osm', 'visibility', V3D.base === 'osm' ? 'visible' : 'none');
}
// Buildings of the whole city from OpenStreetMap (OpenFreeMap vector tiles), in light grey, for context
function v3dOsm() {
  const m = V3D.map; if (!m || !m.isStyleLoaded()) return;
  if (V3D.osm && !m.getSource('ofm')) {
    try {
      m.addSource('ofm', { type: 'vector', url: 'https://tiles.openfreemap.org/planet' });
      m.addLayer({ id: 'osm-bld', type: 'fill-extrusion', source: 'ofm', 'source-layer': 'building', minzoom: 14,
        paint: { 'fill-extrusion-color': '#e7e5e4', 'fill-extrusion-opacity': 0.6,
          'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 6], 'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0] } }, 'p-parcel-fill');
    } catch (e) { console.warn('MBANI 3D: OSM buildings unavailable', e); }
  }
  if (m.getLayer('osm-bld')) m.setLayoutProperty('osm-bld', 'visibility', V3D.osm ? 'visible' : 'none');
}
// Relief from a free elevation model (Terrarium tiles), slightly exaggerated so the hills read well
function v3dTerrain() {
  const m = V3D.map; if (!m || !m.isStyleLoaded()) return;
  try {
    if (V3D.terrain) {
      if (!m.getSource('dem')) m.addSource('dem', { type: 'raster-dem', tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'], encoding: 'terrarium', tileSize: 256, maxzoom: 14 });
      m.setTerrain({ source: 'dem', exaggeration: V3D.exag || 1.4 });
      // hill shading (light and shadow on the slopes) so the relief reads well from above too
      if (!m.getSource('dem-hs')) m.addSource('dem-hs', { type: 'raster-dem', tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'], encoding: 'terrarium', tileSize: 256, maxzoom: 14 });
      if (!m.getLayer('hillshade')) m.addLayer({ id: 'hillshade', type: 'hillshade', source: 'dem-hs', paint: { 'hillshade-exaggeration': 0.55, 'hillshade-shadow-color': '#1e293b', 'hillshade-highlight-color': '#ffffff' } }, m.getLayer('osm-bld') ? 'osm-bld' : 'p-parcel-fill');
      m.setLayoutProperty('hillshade', 'visibility', 'visible');
    } else { m.setTerrain(null); if (m.getLayer('hillshade')) m.setLayoutProperty('hillshade', 'visibility', 'none'); }
  } catch (e) { console.warn('MBANI 3D: relief unavailable', e); }
}
function v3dFly(features, maxZoom) {
  const m = V3D.map; if (!m || !features.length) return;
  let w = 180, s = 90, e = -180, n = -90;
  const walk = (c) => typeof c[0] === 'number' ? (w = Math.min(w, c[0]), e = Math.max(e, c[0]), s = Math.min(s, c[1]), n = Math.max(n, c[1])) : c.forEach(walk);
  features.forEach(f => walk(f.geometry.coordinates));
  m.fitBounds([[w, s], [e, n]], { padding: 80, maxZoom, pitch: 60, bearing: -20, duration: 1800 });
}
// Slow turn around the centre of the view (stops as soon as the user touches the map)
function v3dRotate(on) {
  if (V3D.rot) cancelAnimationFrame(V3D.rot);
  V3D.rot = null;
  const b = $('v3d-rotate'); if (b) b.classList.toggle('on', !!on);
  if (!on || !V3D.map) return;
  const step = () => { V3D.map.setBearing(V3D.map.getBearing() + 0.15); V3D.rot = requestAnimationFrame(step); };
  V3D.rot = requestAnimationFrame(step);
}

// ---- Search in the 3D view: type a name, a permit or file number, or a quartier, then Enter ----
function v3dHighlight(keys) {
  const m = V3D.map; if (!m || !m.getLayer('hl-bld')) return;
  ['hl-parcel', 'hl-bld', 'hl-dos'].forEach(id => m.setFilter(id, ['in', ['get', 'key'], ['literal', keys]]));
}
function v3dSearch(q) {
  const t = normTxt(q);
  if (!t) { V3D.hits = []; v3dHighlight([]); setHTML('v3d-found', ''); return; }
  const parts = t.split(/\s+/);
  const hits = V3D.all.filter(e => e.text && parts.every(p => e.text.includes(p)) && (V3D.dossiers || !e.dossier));
  V3D.hits = hits;
  v3dHighlight(hits.map(h => h.key));
  if (!hits.length) { setHTML('v3d-found', `<span style="color:#b91c1c">Aucun permis ni dossier trouvé pour « ${esc(q.trim())} ».</span>`); return; }
  setHTML('v3d-found', hits.length === 1 ? `📍 ${esc(hits[0].label)}`
    : `${hits.length} résultats : ` + hits.slice(0, 6).map((h, i) => `<a onclick="v3dGoHit(${i})">${esc(h.label)}</a>`).join(' · ') + (hits.length > 6 ? ' …' : ''));
  v3dFly(hits.flatMap(h => h.feats), hits.length === 1 ? 18.3 : 17);
  if (hits.length === 1) setTimeout(() => v3dOpenHit(hits[0]), 1900);
}
function v3dGoHit(i) { const h = V3D.hits[i]; if (!h) return; v3dHighlight([h.key]); v3dFly(h.feats, 18.3); setTimeout(() => v3dOpenHit(h), 1900); }
function v3dOpenHit(h) {
  const f = h.feats.find(x => x.properties.holder !== undefined) || h.feats[0]; if (!f) return;
  let w = 180, s = 90, e = -180, n = -90;
  const walk = (c) => typeof c[0] === 'number' ? (w = Math.min(w, c[0]), e = Math.max(e, c[0]), s = Math.min(s, c[1]), n = Math.max(n, c[1])) : c.forEach(walk);
  walk(f.geometry.coordinates);
  const at = { lng: (w + e) / 2, lat: (s + n) / 2 };
  if (f.properties.did) v3dDossierPopup(f.properties, at); else if (f.properties.lv) v3dPermitPopup(f.properties, at);
}
function v3dPermitPopup(p, at) {
  if (V3D.pop) V3D.pop.remove();
  V3D.pop = new maplibregl.Popup({ maxWidth: '380px', className: 'v3d-big' }).setLngLat(at).setHTML(`<div class="v3d-pop"><b class="t">Permis ${esc(p.num)}</b><br>${esc(p.holder)}<br>
      ${p.arr ? esc(p.arr) : ''}${p.q ? ' · ' + esc(p.q) : ''}<br>
      🏢 ${p.lv} niveau(x) · <b>${p.h} m</b>${p.given === true || p.given === 'true' ? '' : ' <small>(estimée : 3 m par niveau)</small>'}<br>
      ${p.ok === true || p.ok === 'true' ? '<span style="color:#15803d;font-weight:700">✔ Conforme</span>' : '<span style="color:#b91c1c;font-weight:700">✖ Non conforme</span>'}<br>
      <button type="button" onclick="open3D(false); showDetails(${+p.idx})">Détails du permis</button></div>`).addTo(V3D.map);
}
// File not yet accepted: its details, and for the administrator the permit number and "Accorder" (-> Supabase)
function v3dDossierPopup(p, at) {
  if (V3D.pop) V3D.pop.remove();
  const did = +p.did;
  V3D.pop = new maplibregl.Popup({ maxWidth: '380px', className: 'v3d-big' }).setLngLat(at).setHTML(`<div class="v3d-pop"><b class="t">Dossier ${esc(p.num)}</b>
      ${decisionBadge({ _dossier: true, decision: p.dec })}<br>${esc(p.holder)}<br>
      ${p.arr ? esc(p.arr) : ''}${p.q ? ' · ' + esc(p.q) : ''}${p.dep ? `<br>Déposé le ${esc(p.dep)}` : ''}${p.works ? `<br>${esc(p.works)}` : ''}
      <br>🏗️ Volume demandé : ${p.lv} niveau(x) ≈ ${p.h} m${p.zone ? `<br>🗺️ Zone ${esc(p.zone)}` : ''}
      ${p.dec === 'Refusé' && p.motif ? `<br><span style="color:#b91c1c">Motif : ${esc(p.motif)}</span>` : ''}
      ${isAdmin() ? `<div class="acc"><input id="v3a-num" placeholder="N° du permis (ex. 245/PC/CUY/Y4/2026)"><button type="button" onclick="v3dAccord(${did})">✔ Accorder</button></div>
        <div class="st" id="v3a-st">Le permis, le propriétaire et la parcelle seront enregistrés dans Supabase.</div>` : ''}
      <button type="button" style="background:#475569" onclick="open3D(false); openDossiers(${did})">Ouvrir le dossier</button></div>`).addTo(V3D.map);
}
// "Accorder" from the 3D view: the same server route as the file window (POST /api/dossiers/:id/accorder -> Supabase)
async function v3dAccord(id) {
  const st = $('v3a-st'), num = ($('v3a-num').value || '').trim();
  if (!num) { st.innerHTML = '<span style="color:#b91c1c">❌ Tapez d\'abord le N° du permis.</span>'; $('v3a-num').focus(); return; }
  st.innerHTML = '⏳ Enregistrement dans Supabase…';
  try {
    const j = await apiJSON(`/api/dossiers/${id}/accorder`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ numero_permis: num }) });
    const i = DOS.list.findIndex(x => x.dossier_id === id); if (i >= 0) DOS.list[i] = j.dossier;
    renderDossierLayer(); updateDossierCount();
    st.innerHTML = `<span style="color:#15803d">✅ Permis ${esc(num)} accordé et enregistré dans Supabase${j.parcel_created ? ' avec sa parcelle' : ''}${j.saved_local ? ' (et en local)' : ''}.</span>`;
    await loadBuildingPermit();                            // the new permit joins the register, the 2D map and the 3D view
    const { blds, parcels, dos } = v3dBuildData();
    V3D.map.getSource('p-bld').setData(blds); V3D.map.getSource('p-parcel').setData(parcels); V3D.map.getSource('d-plot').setData(dos);
    const h = V3D.all.find(e => !e.dossier && e.label.startsWith('Permis ' + num));
    if (h) { v3dHighlight([h.key]); v3dFly(h.feats, 18.3); }
  } catch (e) { st.innerHTML = `<span style="color:#b91c1c">❌ ${esc(e.message)}</span>`; }
}
function v3dDossierVis() {
  const m = V3D.map; if (!m || !m.getLayer('d-vol')) return;
  ['d-plot-fill', 'd-plot-line', 'd-vol', 'hl-dos'].forEach(id => m.setLayoutProperty(id, 'visibility', V3D.dossiers && isStaffUser() ? 'visible' : 'none'));
}

// Phones: the ⋮ menu scrolls when it is taller than the screen
(function () { const st = document.createElement('style'); st.textContent = '@media (max-width: 768px) { .tools-menu { max-height: calc(100vh - var(--top) - var(--nav) - 90px); overflow-y: auto; } }'; document.head.appendChild(st); })();
// Button in the ⋮ tools menu, just before "Imprimer / PDF"
(function add3DButton() {
  const menu = document.querySelector('.tools-menu');
  if (!menu || document.getElementById('fab-3d')) return;
  const b = document.createElement('button');
  b.id = 'fab-3d'; b.type = 'button'; b.innerHTML = '<span>🏙️</span>Bâtiments en 3D';
  b.addEventListener('click', () => open3D(true));
  menu.insertBefore(b, menu.querySelector('[data-print]'));
})();


// ---------- 18. Distance from the building to the roads (OpenStreetMap) ----------
// For a permit (or a deposited file), the shortest distance from the building (else the parcel)
// to the nearest road and to the nearest main road (trunk / primary / secondary / tertiary),
// measured in metres in UTM 32N. Roads come from OpenStreetMap through the Overpass API
// (read from the browser, nothing stored on the server). The distance is measured to the AXIS of
// the road as drawn in OSM: the edge of the road is about half the road width closer.
const ROAD = { cache: {}, layer: L.layerGroup(), servers: ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter'] };
const MAIN_RX = /^(motorway|trunk|primary|secondary|tertiary)(_link)?$/;
const ROAD_TYPE = { motorway: 'autoroute', trunk: 'route nationale', primary: 'route primaire', secondary: 'route secondaire', tertiary: 'route tertiaire',
  unclassified: 'route non classée', residential: 'rue de quartier', living_street: 'rue résidentielle', road: 'route', track: 'piste' };
const roadType = (t) => ROAD_TYPE[String(t || '').replace('_link', '')] || t || 'route';
const fmtDist = (m) => m >= 1000 ? (m / 1000).toLocaleString('fr-FR', { maximumFractionDigits: 2 }) + ' km' : Math.round(m) + ' m';

// shortest distance between segment AB and segment CD (UTM metres), with the two closest points
function segDist(a, b, c, d) {
  const cross = (o, p, q) => (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
  const d1 = cross(c, d, a), d2 = cross(c, d, b), d3 = cross(a, b, c), d4 = cross(a, b, d);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    const t = d1 / (d1 - d2), p = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
    return { d: 0, p, q: p };
  }
  const near = (p, s, e) => {                                  // point p to segment s-e
    const dx = e[0] - s[0], dy = e[1] - s[1], L2 = dx * dx + dy * dy;
    const t = L2 ? Math.max(0, Math.min(1, ((p[0] - s[0]) * dx + (p[1] - s[1]) * dy) / L2)) : 0;
    const q = [s[0] + t * dx, s[1] + t * dy];
    return { d: Math.hypot(p[0] - q[0], p[1] - q[1]), q };
  };
  let best = null;
  for (const [p, s, e, flip] of [[a, c, d, false], [b, c, d, false], [c, a, b, true], [d, a, b, true]]) {
    const r = near(p, s, e);
    if (!best || r.d < best.d) best = flip ? { d: r.d, p: r.q, q: p } : { d: r.d, p, q: r.q };
  }
  return best;
}
// outer rings of the building (else the parcel) of a record, in UTM
function roadShape(r) {
  let polys = typeof v3dPolys === 'function' ? v3dPolys(r.building_geom) : [];
  let from = 'bâtiment';
  if (!polys.length) { polys = typeof v3dPolys === 'function' ? v3dPolys(r.parcel_geom || (r.parcelle_geojson && JSON.parse(r.parcelle_geojson))) : []; from = 'parcelle'; }
  const rings = [];
  polys.forEach(g => (g.type === 'Polygon' ? [g.coordinates] : g.coordinates).forEach(p => p[0] && rings.push(p[0].map(([x, y]) => toUTM(x, y)))));
  return rings.length ? { rings, from } : null;
}
async function overpass(q) {
  let last;
  for (const url of ROAD.servers) {
    try {
      const res = await _fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      if (res.ok) return await res.json();
      last = new Error('HTTP ' + res.status);
    } catch (e) { last = e; }
  }
  throw last || new Error('service des routes injoignable');
}
// { from, near: {d, name, type, p, q}, main: {...} } — p on the building, q on the road (UTM)
async function roadDistance(key, r) {
  if (ROAD.cache[key]) return ROAD.cache[key];
  const shape = roadShape(r);
  if (!shape) throw new Error('pas de géométrie (bâtiment ou parcelle) pour mesurer');
  const all = shape.rings.flat(), cx = all.reduce((t, p) => t + p[0], 0) / all.length, cy = all.reduce((t, p) => t + p[1], 0) / all.length;
  const [lng, lat] = toWGS(cx, cy);
  const q = `[out:json][timeout:25];(way(around:500,${lat},${lng})["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|road|track)(_link)?$"];` +
            `way(around:4000,${lat},${lng})["highway"~"^(motorway|trunk|primary|secondary|tertiary)(_link)?$"];);out geom;`;
  const j = await overpass(q);
  const out = { from: shape.from, near: null, main: null };
  (j.elements || []).forEach(w => {
    if (!w.geometry || w.geometry.length < 2) return;
    const pts = w.geometry.map(g => toUTM(g.lon, g.lat)), t = (w.tags || {}).highway, name = (w.tags || {}).name || (w.tags || {}).ref || '';
    let best = null;
    shape.rings.forEach(ring => {
      for (let i = 0; i < ring.length - 1; i++) for (let k = 0; k < pts.length - 1; k++) {
        const s = segDist(ring[i], ring[i + 1], pts[k], pts[k + 1]);
        if (!best || s.d < best.d) best = s;
      }
    });
    if (!best) return;
    const hit = { d: best.d, p: best.p, q: best.q, name, type: t };
    if (!out.near || hit.d < out.near.d) out.near = hit;
    if (MAIN_RX.test(t) && (!out.main || hit.d < out.main.d)) out.main = hit;
  });
  ROAD.cache[key] = out;
  return out;
}
// text block: distances, road names, and the setback of the urban certificate / of the permit
function roadHTML(o, r, compact) {
  const line = (lbl, h, col) => h
    ? `<div><b style="color:${col}">${lbl} :</b> <b>${fmtDist(h.d)}</b> — ${esc(h.name || 'sans nom')} <small>(${esc(roadType(h.type))})</small></div>`
    : `<div><b style="color:${col}">${lbl} :</b> ${lbl.startsWith('Route primaire') ? 'aucune à moins de 4 km' : 'aucune à moins de 500 m'}</div>`;
  let html = line('Route la plus proche', o.near, '#0284c7') + line('Route primaire', o.main, '#ea580c');
  const need = parseFloat(r && r.retrait_minimal_m), decl = parseFloat(r && r.recul_voies_publiques);
  if (!compact && (need > 0 || decl > 0)) {
    html += `<div style="margin-top:4px">${decl > 0 ? `Recul déclaré dans le permis : <b>${decl} m</b>. ` : ''}${need > 0 ? `Recul minimal exigé (certificat d'urbanisme) : <b>${need} m</b>.` : ''}</div>`;
    if (need > 0 && o.near) html += o.near.d >= need
      ? `<div style="color:#15803d;font-weight:700">✔ Le ${o.from} est à plus de ${need} m de l'axe de la route.</div>`
      : `<div style="color:#b91c1c;font-weight:700">⚠️ Le ${o.from} est à moins de ${need} m de l'axe de la route : à vérifier sur le terrain.</div>`;
  }
  html += `<div class="doc-muted" style="font-size:11.5px;margin-top:3px">Mesuré depuis le ${o.from} jusqu'à l'axe de la route (OpenStreetMap, UTM 32N). Le bord de la chaussée est plus proche d'environ la moitié de sa largeur.</div>`;
  return html;
}
// dashed lines on the 2D map: building -> nearest road (blue) and -> main road (orange)
function drawRoadLines2D(o) {
  ROAD.layer.clearLayers();
  if (!map.hasLayer(ROAD.layer)) ROAD.layer.addTo(map);
  const ll = (p) => { const [lng, lat] = toWGS(p[0], p[1]); return [lat, lng]; };
  const b = L.latLngBounds([]);
  [[o.near, '#0284c7', 'Route la plus proche'], [o.main, '#ea580c', 'Route primaire']].forEach(([h, col, lbl]) => {
    if (!h) return;
    const a = ll(h.p), z = ll(h.q);
    L.polyline([a, z], { color: col, weight: 4, dashArray: '8 6' }).bindTooltip(`${lbl} : ${fmtDist(h.d)}`, { permanent: true, direction: 'center', className: 'dist-label' }).addTo(ROAD.layer);
    L.circleMarker(z, { radius: 6, color: '#fff', weight: 2, fillColor: col, fillOpacity: 1 }).bindPopup(`<b>${lbl}</b><br>${esc(h.name || 'sans nom')} (${esc(roadType(h.type))})<br>${fmtDist(h.d)}`).addTo(ROAD.layer);
    b.extend(a).extend(z);
  });
  if (b.isValid()) map.fitBounds(b, { padding: [60, 60], maxZoom: 19 });
}
ROAD.clearBtn = L.control({ position: 'topright' });
ROAD.clearBtn.onAdd = () => { const d = L.DomUtil.create('button', 'btn-details'); d.type = 'button'; d.textContent = '✕ Effacer les distances'; d.style.boxShadow = 'var(--shadow)'; d.onclick = () => { ROAD.layer.clearLayers(); map.removeControl(ROAD.clearBtn); }; return d; };
function showRoadOnMap(key) {
  const o = ROAD.cache[key]; if (!o) return;
  closeModal(); drawRoadLines2D(o);
  try { map.removeControl(ROAD.clearBtn); } catch (e) {} ROAD.clearBtn.addTo(map);
}

// Details window: a "Distance à la route" section under the compliance diagnosis (the window itself is not changed)
const _showDetailsNoRoad = showDetails;
showDetails = function (index) {
  _showDetailsNoRoad(index);
  const r = globalPermitData[index], body = $('modal-body');
  if (!r || !body || !roadShape(r)) return;
  const key = 'P' + (r.permis_id || r.numero_permis || index);
  const box = document.createElement('div');
  box.innerHTML = section('🛣️ Distance à la route (depuis le bâtiment)', `<div id="road-box" class="details-item" style="grid-column:span 2;line-height:1.6">⏳ Recherche des routes autour du bâtiment…</div>`, true);
  const first = body.firstElementChild;
  first ? first.after(box.firstElementChild) : body.prepend(box.firstElementChild);
  roadDistance(key, r).then(o => {
    if (!$('road-box')) return;
    setHTML('road-box', roadHTML(o, r) + ((o.near || o.main) ? `<button class="btn-details" type="button" style="margin-top:6px" onclick="showRoadOnMap('${key}')">🗺️ Voir les distances sur la carte</button>` : ''));
  }).catch(e => setHTML('road-box', `<span style="color:#b91c1c">❌ Mesure impossible : ${esc(e.message)}</span> <span class="doc-muted">(il faut une connexion Internet)</span>`));
};

// 3D view: distance in the card of a permit or of a file, and the dashed lines in 3D
function v3dRoadLines(o) {
  const m = V3D.map; if (!m) return;
  const ll = (p) => toWGS(p[0], p[1]);
  const feats = [];
  [[o && o.near, '#38bdf8'], [o && o.main, '#fb923c']].forEach(([h, col]) => {
    if (!h) return;
    feats.push({ type: 'Feature', properties: { col }, geometry: { type: 'LineString', coordinates: [ll(h.p), ll(h.q)] } });
    feats.push({ type: 'Feature', properties: { col }, geometry: { type: 'Point', coordinates: ll(h.q) } });
  });
  const data = { type: 'FeatureCollection', features: feats };
  if (m.getSource('road-d')) { m.getSource('road-d').setData(data); return; }
  m.addSource('road-d', { type: 'geojson', data });
  // drawn on the ground, UNDER the 3D buildings (never across them)
  m.addLayer({ id: 'road-d-line', type: 'line', source: 'road-d', filter: ['==', ['geometry-type'], 'LineString'], layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': ['get', 'col'], 'line-width': 5 } }, m.getLayer('p-parcel-fill') ? 'p-parcel-fill' : undefined);
  m.addLayer({ id: 'road-d-pt', type: 'circle', source: 'road-d', filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-color': ['get', 'col'], 'circle-radius': 6, 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } });
}
function v3dRoadFill(key, r) {
  const el = () => $('v3d-road');
  if (!el()) return;
  roadDistance(key, r).then(o => { if (el()) { setHTML('v3d-road', roadHTML(o, r, true).replace(/<div class="doc-muted"[\s\S]*<\/div>$/, '<small style="color:#64748b">jusqu\'à l\'axe de la route (OSM)</small>')); v3dRoadLines(o); } })
    .catch(e => { if (el()) setHTML('v3d-road', `<small style="color:#b91c1c">Distance à la route indisponible (${esc(e.message)})</small>`); });
}
const _v3dPermitPopup = v3dPermitPopup;
v3dPermitPopup = function (p, at) {
  _v3dPermitPopup(p, at);
  const el = V3D.pop && V3D.pop.getElement && V3D.pop.getElement().querySelector('.v3d-pop');
  if (!el) return;
  el.insertAdjacentHTML('beforeend', '<div id="v3d-road" style="margin-top:6px;border-top:1px solid #e2e8f0;padding-top:5px;font-size:12px">⏳ Distance à la route…</div>');
  const r = globalPermitData[+p.idx]; if (r) v3dRoadFill('P' + (r.permis_id || r.numero_permis || p.idx), r);
};
const _v3dDossierPopup = v3dDossierPopup;
v3dDossierPopup = function (p, at) {
  _v3dDossierPopup(p, at);
  const el = V3D.pop && V3D.pop.getElement && V3D.pop.getElement().querySelector('.v3d-pop');
  const d = DOS.list.find(x => x.dossier_id === +p.did);
  if (!el || !d) return;
  el.insertAdjacentHTML('beforeend', '<div id="v3d-road" style="margin-top:6px;border-top:1px solid #e2e8f0;padding-top:5px;font-size:12px">⏳ Distance à la route…</div>');
  v3dRoadFill('D' + d.dossier_id, { parcelle_geojson: typeof d.parcelle_geojson === 'string' ? d.parcelle_geojson : JSON.stringify(d.parcelle_geojson),
    building_geom: d.batiment_geojson ? (typeof d.batiment_geojson === 'string' ? JSON.parse(d.batiment_geojson) : d.batiment_geojson) : null });
};


// ---------- 19. Navigation pad of the 3D view (compass ring, joystick, tilt, zoom, relief) ----------
// Ring: drag around to turn the view (the N always shows north). Joystick: hold and push
// up / down to tilt (see the hills), left / right to turn. Buttons: tilt, zoom, walker view, full screen.
const PAD_CSS = `
  #v3d-pad { position: absolute; right: 14px; bottom: 30px; z-index: 3; width: 170px; user-select: none; -webkit-user-select: none; font: 12px system-ui, sans-serif; color: #0f172a; }
  #v3d-pad .ptop { display: flex; justify-content: space-between; margin-bottom: 6px; }
  #v3d-pad .pb { width: 32px; height: 32px; border: 0; border-radius: 9px; background: rgba(255,255,255,.93); box-shadow: 0 3px 10px rgba(0,0,0,.35); font-size: 16px; font-weight: 700; cursor: pointer; display: grid; place-items: center; color: #0f172a; padding: 0; }
  #v3d-pad .pb:active { background: #0f172a; color: #fff; }
  #v3d-pad .wheel { position: relative; width: 170px; height: 170px; touch-action: none; }
  #v3d-pad .wheel svg { position: absolute; inset: 0; filter: drop-shadow(0 3px 8px rgba(0,0,0,.45)); }
  #v3d-pad .ring { cursor: grab; } #v3d-pad .ring:active { cursor: grabbing; }
  #v3d-pad .corner { position: absolute; }
  #v3d-pad .tl { left: 0; top: 0; } #v3d-pad .bl { left: 0; bottom: 0; } #v3d-pad .tr { right: 0; top: 0; } #v3d-pad .br { right: 0; bottom: 0; }
  #v3d-pad .pinfo { margin-top: 6px; background: rgba(255,255,255,.93); border-radius: 9px; padding: 5px 8px; box-shadow: 0 3px 10px rgba(0,0,0,.3); }
  #v3d-pad .pinfo label { display: flex; align-items: center; gap: 6px; margin-top: 3px; font-weight: 600; }
  #v3d-pad .pinfo input { flex: 1; min-width: 0; }
  #v3d-pad.folded .wheel, #v3d-pad.folded .pinfo { display: none; }
  #v3d-tools { bottom: 300px !important; }
  #v3d-pad.folded ~ #v3d-tools { bottom: 80px !important; }
  @media (max-width: 768px) { #v3d-pad { transform: scale(.78); transform-origin: right bottom; right: 8px; bottom: 18px; } }`;

function v3dPad() {
  if ($('v3d-pad') || !$('view3d')) return;
  const st = document.createElement('style'); st.textContent = PAD_CSS; document.head.appendChild(st);
  const C = 85;                                                     // centre of the wheel (px)
  const pad = document.createElement('div'); pad.id = 'v3d-pad';
  pad.innerHTML = `
    <div class="ptop">
      <button class="pb" type="button" data-a="fold" title="Réduire / afficher le pavé">▾</button>
      <button class="pb" type="button" data-a="full" title="Plein écran">⛶</button>
      <button class="pb" type="button" data-a="walk" title="Vue piéton (au niveau de la rue)">🚶</button>
      <button class="pb" type="button" data-a="top" title="Vue du dessus (2D)">⊡</button>
    </div>
    <div class="wheel">
      <svg viewBox="0 0 170 170" width="170" height="170">
        <defs><radialGradient id="knobG" cx="40%" cy="35%" r="70%"><stop offset="0" stop-color="#ffffff"/><stop offset=".7" stop-color="#e2e8f0"/><stop offset="1" stop-color="#94a3b8"/></radialGradient></defs>
        <g class="ring">
          <circle cx="${C}" cy="${C}" r="70" fill="rgba(15,23,42,.25)" stroke="#ffffff" stroke-width="16" opacity=".95"/>
          <g id="pad-compass">
            <polygon points="${C},6 ${C - 9},24 ${C + 9},24" fill="#dc2626"/>
            <text x="${C}" y="40" text-anchor="middle" font-size="11" font-weight="800" fill="#dc2626">N</text>
            <polygon points="${C},164 ${C - 7},150 ${C + 7},150" fill="#475569"/>
            <polygon points="6,${C} 20,${C - 7} 20,${C + 7}" fill="#475569"/>
            <polygon points="164,${C} 150,${C - 7} 150,${C + 7}" fill="#475569"/>
          </g>
        </g>
        <circle cx="${C}" cy="${C}" r="44" fill="none" stroke="#ffffff" stroke-width="7" opacity=".9"/>
        <circle id="pad-knob" cx="${C}" cy="${C}" r="26" fill="url(#knobG)" stroke="#cbd5e1" stroke-width="1.5" style="cursor:pointer"/>
      </svg>
      <button class="pb corner tl" type="button" data-a="tiltup" title="Incliner davantage (voir le relief)">↑</button>
      <button class="pb corner bl" type="button" data-a="tiltdown" title="Redresser la vue">↓</button>
      <button class="pb corner tr" type="button" data-a="zin" title="Zoom avant">＋</button>
      <button class="pb corner br" type="button" data-a="zout" title="Zoom arrière">－</button>
    </div>
    <div class="pinfo">
      <div id="pad-read">Cap 0° · Inclinaison 60°</div>
      <label title="0 = sans relief">⛰️ Relief <input id="pad-relief" type="range" min="0" max="3" step="0.1" value="${V3D.terrain ? (V3D.exag || 1.4) : 0}"> <span id="pad-relief-v">${V3D.terrain ? '×' + (V3D.exag || 1.4) : 'off'}</span></label>
    </div>`;
  $('view3d').insertBefore(pad, $('v3d-tools'));
  if (isMobile()) { pad.classList.add('folded'); pad.querySelector('[data-a="fold"]').textContent = '▴'; }
  const m = () => V3D.map;
  const stop = () => v3dRotate(false);
  // readout and compass follow the camera
  const sync = () => {
    const M = m(); if (!M) return;
    const b = (M.getBearing() % 360 + 360) % 360;
    const g = $('pad-compass'); if (g) g.setAttribute('transform', `rotate(${-b} ${C} ${C})`);
    setHTML('pad-read', `Cap ${Math.round(b)}° · Inclinaison ${Math.round(M.getPitch())}° · Zoom ${M.getZoom().toFixed(1)}`);
  };
  const bind = () => { const M = m(); if (!M || M._padBound) return; M._padBound = true; M.on('rotate', sync); M.on('pitch', sync); M.on('zoom', sync); sync(); };
  bind(); V3D.padSync = () => { bind(); sync(); };
  // buttons
  pad.querySelectorAll('[data-a]').forEach(b => b.addEventListener('click', () => {
    const M = m(); if (!M && b.dataset.a !== 'fold') return; stop();
    switch (b.dataset.a) {
      case 'fold': pad.classList.toggle('folded'); b.textContent = pad.classList.contains('folded') ? '▴' : '▾'; break;
      case 'full': document.fullscreenElement ? document.exitFullscreen() : $('view3d').requestFullscreen && $('view3d').requestFullscreen().then(() => setTimeout(() => M.resize(), 200)); break;
      case 'walk': M.easeTo({ pitch: 78, zoom: Math.max(M.getZoom(), 18.2), duration: 1200 }); break;
      case 'top': M.easeTo({ pitch: 0, bearing: 0, duration: 900 }); break;
      case 'tiltup': M.easeTo({ pitch: Math.min(80, M.getPitch() + 10), duration: 350 }); break;
      case 'tiltdown': M.easeTo({ pitch: Math.max(0, M.getPitch() - 10), duration: 350 }); break;
      case 'zin': M.zoomIn({ duration: 350 }); break;
      case 'zout': M.zoomOut({ duration: 350 }); break;
    }
  }));
  document.addEventListener('fullscreenchange', () => setTimeout(() => m() && m().resize(), 150));
  // ring and joystick
  const wheel = pad.querySelector('.wheel'), knob = $('pad-knob');
  let mode = null, a0 = 0, b0 = 0, vx = 0, vy = 0, raf = null;
  const at = (e) => { const r = wheel.getBoundingClientRect(), k = r.width / 170; return [(e.clientX - r.left) / k - C, (e.clientY - r.top) / k - C]; };
  const loop = () => {
    const M = m(); if (!M || mode !== 'stick') { raf = null; return; }
    if (Math.abs(vx) > 2) M.setBearing(M.getBearing() + vx * 0.06);
    if (Math.abs(vy) > 2) M.setPitch(Math.max(0, Math.min(80, M.getPitch() - vy * 0.045)));
    raf = requestAnimationFrame(loop);
  };
  wheel.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button') || !m()) return;
    const [x, y] = at(e), d = Math.hypot(x, y);
    if (d > 88) return;
    stop(); wheel.setPointerCapture(e.pointerId); e.preventDefault();
    if (d >= 50) { mode = 'ring'; a0 = Math.atan2(y, x) * 180 / Math.PI; b0 = m().getBearing(); }
    else { mode = 'stick'; vx = x; vy = y; if (!raf) raf = requestAnimationFrame(loop); }
  });
  wheel.addEventListener('pointermove', (e) => {
    if (!mode) return;
    const [x, y] = at(e);
    if (mode === 'ring') { const a = Math.atan2(y, x) * 180 / Math.PI; m().setBearing(b0 - (a - a0)); }
    else { const d = Math.hypot(x, y), k = d > 30 ? 30 / d : 1; vx = x * k; vy = y * k; knob.setAttribute('cx', C + vx); knob.setAttribute('cy', C + vy); }
  });
  const end = () => { mode = null; vx = vy = 0; knob.setAttribute('cx', C); knob.setAttribute('cy', C); };
  wheel.addEventListener('pointerup', end); wheel.addEventListener('pointercancel', end); wheel.addEventListener('lostpointercapture', end);
  // relief: 0 = flat, then the hills exaggerated up to ×3 (with hill shading)
  $('pad-relief').addEventListener('input', (e) => {
    const v = +e.target.value;
    V3D.exag = v || 1.4; V3D.terrain = v > 0;
    const ck = $('v3d-terrain'); if (ck) ck.checked = V3D.terrain;
    setHTML('pad-relief-v', v > 0 ? '×' + v.toFixed(1) : 'off');
    v3dTerrain();
  });
  // the "Relief" box of the panel moves the slider too
  const ck = $('v3d-terrain');
  if (ck) ck.addEventListener('change', () => { const s = $('pad-relief'); if (s) { s.value = ck.checked ? (V3D.exag || 1.4) : 0; setHTML('pad-relief-v', ck.checked ? '×' + (+s.value).toFixed(1) : 'off'); } });
}
const _open3DNoPad = open3D;
open3D = async function (open) {
  await _open3DNoPad(open);
  if (open && V3D.map) { v3dPad(); if (V3D.padSync) V3D.padSync(); }
};


// ---------- 20. Scanned documents beside the map (for inspectors in the field) ----------
// Tapping a building (2D popup or 3D card) -> "📎 Documents scannés" opens a side panel next to the map:
// the 3D view / map stays visible. Pages: thumbnails, large view, zoom, rotate, previous / next (or swipe).
// Same archive and same rules as the Details window: staff see every file; the public sees the documents
// of a permit only after the owner's NUI was typed in Détails (rows not "_public").
const DSIDE = { list: [], i: 0, z: 1, rot: 0, t: null };
const DSIDE_CSS = `
  #doc-side { position: fixed; top: 0; right: 0; bottom: 0; width: min(470px, 46vw); z-index: 2700; background: #0f172a; color: #fff; display: none; flex-direction: column; box-shadow: -8px 0 30px rgba(0,0,0,.45); font: 13px system-ui, sans-serif; }
  #doc-side.open { display: flex; }
  #doc-side .dh { display: flex; align-items: center; gap: 8px; padding: 10px 12px; background: #1e293b; }
  #doc-side .dh b { font-size: 14px; } #doc-side .dh small { display: block; color: #cbd5e1; font-size: 12px; }
  #doc-side .dh > div { flex: 1; min-width: 0; }
  #doc-side .x { border: 0; background: #334155; color: #fff; border-radius: 9px; width: 36px; height: 36px; font-size: 17px; cursor: pointer; }
  #doc-side .thumbs { display: flex; gap: 6px; overflow-x: auto; padding: 8px 10px; background: #111827; min-height: 74px; }
  #doc-side .th { flex: none; width: 56px; height: 58px; border: 2px solid transparent; border-radius: 6px; background: #fff; overflow: hidden; cursor: pointer; display: grid; place-items: center; color: #b91c1c; font-weight: 800; font-size: 12px; padding: 0; }
  #doc-side .th.on { border-color: #facc15; } #doc-side .th img { width: 100%; height: 100%; object-fit: cover; }
  #doc-side .view { flex: 1; position: relative; overflow: auto; background: #020617; touch-action: pan-x pan-y pinch-zoom; }
  #doc-side .view img { display: block; margin: auto; transform-origin: center center; transition: transform .2s; max-width: 100%; }
  #doc-side .view iframe { width: 100%; height: 100%; border: 0; background: #fff; }
  #doc-side .nav { position: absolute; top: 50%; transform: translateY(-50%); border: 0; background: rgba(15,23,42,.7); color: #fff; width: 40px; height: 56px; font-size: 24px; cursor: pointer; z-index: 2; }
  #doc-side .nav.l { left: 0; border-radius: 0 10px 10px 0; } #doc-side .nav.r { right: 0; border-radius: 10px 0 0 10px; }
  #doc-side .bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; padding: 8px 10px; background: #1e293b; }
  #doc-side .bar button, #doc-side .bar a { border: 0; background: #334155; color: #fff; border-radius: 8px; padding: 7px 10px; font-weight: 700; cursor: pointer; text-decoration: none; font-size: 13px; }
  #doc-side .cap { flex: 1 1 100%; color: #cbd5e1; font-size: 12px; }
  #doc-side .msg { padding: 18px; color: #e2e8f0; line-height: 1.5; }
  body.docside-open #view3d #v3d-pad, body.docside-open #view3d #v3d-tools, body.docside-open #view3d #v3d-close { right: calc(min(470px, 46vw) + 14px) !important; }
  body.docside-open:not(:has(#view3d.open)) .fabs, body.docside-open:not(:has(#view3d.open)) .leaflet-right { margin-right: min(470px, 46vw); }
  .v3d-pop .docbtn { background: #1d4ed8 !important; margin-right: 4px; }
  @media (max-width: 768px) { #doc-side { top: auto; left: 0; width: auto; height: 62vh; border-radius: 16px 16px 0 0; }
    body.docside-open #view3d #v3d-pad, body.docside-open #view3d #v3d-tools { display: none; } }`;
function docSideSetup() {
  if ($('doc-side')) return;
  const st = document.createElement('style'); st.textContent = DSIDE_CSS; document.head.appendChild(st);
  const el = document.createElement('aside'); el.id = 'doc-side'; el.setAttribute('aria-label', 'Documents scannés');
  el.innerHTML = `<div class="dh"><div><b id="ds-title">Documents scannés</b><small id="ds-sub"></small></div><button class="x" type="button" title="Fermer">✕</button></div>
    <div class="thumbs" id="ds-thumbs"></div>
    <div class="view" id="ds-view"></div>
    <div class="bar"><button type="button" data-z="1.25" title="Agrandir">＋</button><button type="button" data-z="0.8" title="Réduire">－</button>
      <button type="button" data-r="1" title="Tourner la page">⟳</button><button type="button" data-fit title="Page entière">⤢ Ajuster</button>
      <a id="ds-open" target="_blank" rel="noopener">↗ Ouvrir</a><a id="ds-dl">⬇</a><span class="cap" id="ds-cap"></span></div>`;
  document.body.appendChild(el);
  el.querySelector('.x').onclick = () => closeDocSide();
  el.querySelectorAll('[data-z]').forEach(b => b.onclick = () => { DSIDE.z = Math.max(0.4, Math.min(6, DSIDE.z * +b.dataset.z)); dsTransform(); });
  el.querySelector('[data-r]').onclick = () => { DSIDE.rot = (DSIDE.rot + 90) % 360; dsTransform(); };
  el.querySelector('[data-fit]').onclick = () => { DSIDE.z = 1; DSIDE.rot = 0; dsTransform(); };
  document.addEventListener('keydown', (e) => {
    if (!el.classList.contains('open')) return;
    if (e.key === 'ArrowRight') dsShow(DSIDE.i + 1); else if (e.key === 'ArrowLeft') dsShow(DSIDE.i - 1);
  });
  // swipe left / right to change page (when the page is not zoomed)
  let x0 = null;
  const v = $('ds-view');
  v.addEventListener('pointerdown', (e) => { x0 = DSIDE.z === 1 ? e.clientX : null; });
  v.addEventListener('pointerup', (e) => { if (x0 !== null && Math.abs(e.clientX - x0) > 60) dsShow(DSIDE.i + (e.clientX < x0 ? 1 : -1)); x0 = null; });
}
function dsTransform() { const img = $('ds-view') && $('ds-view').querySelector('img'); if (img) { img.style.transform = `rotate(${DSIDE.rot}deg) scale(${DSIDE.z})`; img.style.maxWidth = DSIDE.z === 1 && !DSIDE.rot ? '100%' : 'none'; } }
function dsShow(i) {
  const L0 = DSIDE.list; if (!L0.length) return;
  DSIDE.i = (i + L0.length) % L0.length; DSIDE.z = 1; DSIDE.rot = 0;
  const d = L0[DSIDE.i], img = d.mime_type.startsWith('image/') && d.mime_type !== 'image/tiff';
  const nav = L0.length > 1 ? '<button class="nav l" type="button" onclick="dsShow(DSIDE.i - 1)">‹</button><button class="nav r" type="button" onclick="dsShow(DSIDE.i + 1)">›</button>' : '';
  setHTML('ds-view', nav + (img ? `<img src="${docUrl(d)}" alt="${esc(d.type_document)}" draggable="false">`
    : d.mime_type === 'application/pdf' ? `<iframe src="${docUrl(d)}#view=FitH" title="${esc(d.nom_fichier)}"></iframe>`
    : `<div class="msg">Ce format (${esc(d.mime_type)}) ne s'affiche pas ici : utilisez ↗ Ouvrir.</div>`));
  $('ds-open').href = docUrl(d); $('ds-dl').href = docUrl(d, true);
  setHTML('ds-cap', `${DSIDE.i + 1} / ${L0.length} · <b>${esc(d.type_document)}</b> · ${esc(d.nom_fichier)}${d.date_scan ? ' · ' + new Date(d.date_scan).toLocaleDateString('fr-FR') : ''}${d.commentaire ? ' · <em>' + esc(d.commentaire) + '</em>' : ''}`);
  document.querySelectorAll('#ds-thumbs .th').forEach((t, k) => t.classList.toggle('on', k === DSIDE.i));
  const on = document.querySelector('#ds-thumbs .th.on'); if (on) on.scrollIntoView({ inline: 'center', block: 'nearest' });
}
function closeDocSide() { const el = $('doc-side'); if (el) el.classList.remove('open'); document.body.classList.remove('docside-open'); setTimeout(() => { map.invalidateSize(); if (V3D.map) V3D.map.resize(); }, 50); }
// t = { kind: 'permis' | 'dossier', id, title, sub, locked }
async function docSide(t) {
  docSideSetup();
  DSIDE.t = t; DSIDE.list = [];
  $('doc-side').classList.add('open'); document.body.classList.add('docside-open');
  setHTML('ds-title', esc(t.title)); setHTML('ds-sub', esc(t.sub || '')); setHTML('ds-thumbs', ''); setHTML('ds-cap', '');
  if (t.locked) { setHTML('ds-view', `<div class="msg">🔒 Les documents de ce permis sont protégés.<br>Connectez-vous (administration) ou ouvrez <b>Détails</b> et saisissez le <b>NUI du propriétaire</b>.</div>`); return; }
  if (!t.id) { setHTML('ds-view', '<div class="msg">Ce bâtiment n\'a pas de numéro de permis dans la base : aucun document ne peut y être attaché.</div>'); return; }
  setHTML('ds-view', '<div class="msg">⏳ Chargement des documents scannés…</div>');
  try {
    const res = await fetch(`${API_BASE}/api/${t.kind === 'dossier' ? 'dossiers' : 'permits'}/${t.id}/documents`);
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? 'accès réservé : connectez-vous (administration) ou saisissez le NUI du propriétaire dans Détails' : (j.error || 'erreur ' + res.status));
    DSIDE.list = j.documents || [];
    if (!DSIDE.list.length) { setHTML('ds-view', `<div class="msg">Aucun document scanné pour ce ${t.kind === 'dossier' ? 'dossier' : 'permis'}.${isStaffUser() ? '<br>Ajoutez-les dans <b>Détails → Documents scannés</b> (📷 caméra ou fichier).' : ''}</div>`); return; }
    setHTML('ds-thumbs', DSIDE.list.map((d, k) => {
      const img = d.mime_type.startsWith('image/') && d.mime_type !== 'image/tiff';
      return `<button class="th" type="button" title="${esc(d.type_document)}" onclick="dsShow(${k})">${img ? `<img src="${docUrl(d)}" loading="lazy" alt="">` : (d.mime_type === 'application/pdf' ? 'PDF' : 'DOC')}</button>`;
    }).join(''));
    if (t.kind === 'permis') DOCS.counts[t.id] = DSIDE.list.length;
    dsShow(0);
  } catch (e) { setHTML('ds-view', `<div class="msg" style="color:#fecaca">❌ ${esc(e.message)}</div>`); }
}
// from a permit of the register (2D popup, details…)
function openDocSide(idx) {
  const r = globalPermitData[idx]; if (!r) return;
  map.closePopup();
  docSide({ kind: 'permis', id: r.permis_id, title: `📎 Permis ${na(r.numero_permis)}`, sub: `${holderOf(r)}${r.map_quartier ? ' · ' + r.map_quartier : ''}${r.map_commune ? ' · ' + r.map_commune : ''}`, locked: !!r._public && !isStaffUser() });
}
// from a file of the register (stand-by / refused)
function openDocSideDossier(id) {
  const d = DOS.list.find(x => x.dossier_id === id); if (!d) return;
  docSide({ kind: 'dossier', id, title: `📎 Dossier ${d.numero_dossier || ''}`, sub: `${d.proprietaire_nom || ''}${d.quartier ? ' · ' + d.quartier : ''}` });
}
// 2D: link in the building popup
const _popupHTMLNoDocs = popupHTML;
popupHTML = function (title, color, r, comp, raw, idx) {
  const n = DOCS.counts[r.permis_id];
  return _popupHTMLNoDocs(title, color, r, comp, raw, idx).replace(/<\/div>\s*$/,
    ` · <a href="#" onclick="openDocSide(${idx}); return false;">📎 Documents scannés${n ? ' (' + n + ')' : ''}</a></div>`);
};
// 3D: button in the card of a permit and of a deposited file
const _v3dPermitPopupNoDocs = v3dPermitPopup;
v3dPermitPopup = function (p, at) {
  _v3dPermitPopupNoDocs(p, at);
  const el = V3D.pop && V3D.pop.getElement && V3D.pop.getElement().querySelector('.v3d-pop button');
  const r = globalPermitData[+p.idx];
  if (!el || !r) return;
  const n = DOCS.counts[r.permis_id];
  el.insertAdjacentHTML('beforebegin', `<button type="button" class="docbtn" onclick="openDocSide(${+p.idx})">📎 Documents scannés${n ? ' (' + n + ')' : ''}</button>`);
};
const _v3dDossierPopupNoDocs = v3dDossierPopup;
v3dDossierPopup = function (p, at) {
  _v3dDossierPopupNoDocs(p, at);
  const box = V3D.pop && V3D.pop.getElement && V3D.pop.getElement().querySelector('.v3d-pop');
  const d = DOS.list.find(x => x.dossier_id === +p.did);
  if (!box || !d) return;
  const last = [...box.querySelectorAll(':scope > button')].pop();
  const html = `<button type="button" class="docbtn" onclick="openDocSideDossier(${d.dossier_id})">📎 Documents du dossier${d.nb_docs ? ' (' + d.nb_docs + ')' : ''}</button>`;
  last ? last.insertAdjacentHTML('beforebegin', html) : box.insertAdjacentHTML('beforeend', html);
};
// the panel closes with the 3D view only if the user closes it himself; Escape closes the panel first
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('doc-side') && $('doc-side').classList.contains('open')) { e.stopImmediatePropagation(); closeDocSide(); } }, true);


// ---------- 21. QR codes: scan to open the WebGIS, or one permit directly ----------
// ⋮ menu > "📱 QR code": QR of the address of this page (scan with a phone camera -> the WebGIS opens),
// or of one permit (?permis=N°) that opens the map on that building, optionally in 3D (&vue=3d).
// The QR is made in the browser (qrcode-generator, from the CDN); fallback: image from api.qrserver.com.
// The link given to the QR is the address of THIS page, so it follows wherever the site is hosted.
const QR = { lib: null };
const pageLink = () => location.origin + location.pathname;
const permitLink = (num, in3d) => `${pageLink()}?permis=${encodeURIComponent(num)}${in3d ? '&vue=3d' : ''}`;
function qrLoad() {
  if (window.qrcode) return Promise.resolve(window.qrcode);
  if (QR.lib) return QR.lib;
  QR.lib = new Promise((ok, ko) => { const s = document.createElement('script'); s.src = 'https://cdnjs.cloudflare.com/ajax/libs/qrcode-generator/1.4.4/qrcode.min.js';
    s.onload = () => ok(window.qrcode); s.onerror = () => { QR.lib = null; ko(new Error('qr')); }; document.head.appendChild(s); });
  return QR.lib;
}
async function qrImage(text, size = 8) {
  try { const q = (await qrLoad())(0, 'M'); q.addData(text); q.make(); return q.createDataURL(size, 4); }
  catch (e) { return `https://api.qrserver.com/v1/create-qr-code/?size=360x360&margin=12&data=${encodeURIComponent(text)}`; }
}
function qrSetup() {
  if ($('qr-dialog')) return;
  const st = document.createElement('style');
  st.textContent = `#qr-dialog { position: fixed; inset: 0; z-index: 3600; background: rgba(15,23,42,.55); display: none; align-items: center; justify-content: center; padding: 16px; }
    #qr-dialog.open { display: flex; } #qr-dialog .pd-card { text-align: center; width: min(420px, 100%); }
    #qr-img { width: 260px; height: 260px; image-rendering: pixelated; margin: 8px auto; display: block; border: 1px solid #e2e8f0; border-radius: 8px; background: #fff; }
    #qr-link { font: 12px ui-monospace, Consolas, monospace; word-break: break-all; background: #f1f5f9; border-radius: 8px; padding: 6px 8px; margin: 6px 0; }
    #qr-dialog .seg2 { justify-content: center; margin: 4px auto 8px; width: fit-content; }
    #qr-permit-row { display: flex; gap: 6px; margin: 6px 0; } #qr-permit-row input { flex: 1; min-width: 0; padding: 8px 10px; border: 1px solid #cbd5e1; border-radius: 8px; }
    #qr-warn { background: #fef3c7; color: #78350f; border-radius: 8px; padding: 6px 8px; font-size: 12.5px; margin: 6px 0; text-align: left; }
    #qr-dialog .pd-actions { justify-content: center; flex-wrap: wrap; }`;
  document.head.appendChild(st);
  const d = document.createElement('div'); d.id = 'qr-dialog'; d.setAttribute('role', 'dialog');
  d.innerHTML = `<div class="pd-card">
    <h3>📱 QR code — accès direct</h3>
    <div class="seg2" id="qr-kind"><button type="button" data-k="site" class="on">La plateforme</button><button type="button" data-k="permit">Un permis</button></div>
    <div id="qr-permit-box" style="display:none">
      <div id="qr-permit-row"><input id="qr-num" list="qr-nums" placeholder="N° du permis (ex. 245/PC/CUY/Y4/2026)" autocomplete="off"><datalist id="qr-nums"></datalist></div>
      <label class="pd-chk" style="justify-content:center"><input type="checkbox" id="qr-3d"> Ouvrir directement en 3D</label>
    </div>
    <div id="qr-warn" style="display:none"></div>
    <img id="qr-img" alt="QR code">
    <div id="qr-link"></div>
    <p class="muted" id="qr-help">Scannez avec l'appareil photo d'un téléphone : la page s'ouvre directement.</p>
    <div class="pd-actions">
      <button type="button" id="qr-copy">📋 Copier le lien</button>
      <button type="button" id="qr-dl">⬇ Télécharger</button>
      <button type="button" id="qr-print">🖨️ Imprimer</button>
      <button type="button" id="qr-close">Fermer</button>
    </div></div>`;
  document.body.appendChild(d);
  d.addEventListener('click', (e) => { if (e.target === d) d.classList.remove('open'); });
  $('qr-close').onclick = () => d.classList.remove('open');
  d.querySelectorAll('#qr-kind button').forEach(b => b.onclick = () => { QR.kind = b.dataset.k; d.querySelectorAll('#qr-kind button').forEach(x => x.classList.toggle('on', x === b)); qrRender(); });
  $('qr-num').oninput = () => qrRender(); $('qr-3d').onchange = () => qrRender();
  $('qr-copy').onclick = async () => { try { await navigator.clipboard.writeText(QR.text); $('qr-copy').textContent = '✅ Copié'; } catch (e) { prompt('Copiez le lien :', QR.text); } setTimeout(() => $('qr-copy').textContent = '📋 Copier le lien', 1500); };
  $('qr-dl').onclick = async () => {
    const big = await qrImage(QR.text, 14), a = document.createElement('a');
    if (big.startsWith('data:')) { a.href = big; a.download = QR.file + '.gif'; } else { a.href = big.replace('360x360', '1000x1000'); a.target = '_blank'; }
    document.body.appendChild(a); a.click(); a.remove();
  };
  $('qr-print').onclick = async () => {
    const img = await qrImage(QR.text, 12), w = window.open('', '_blank');
    if (!w) return alert('Autorisez les fenêtres pop-up pour imprimer.');
    w.document.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(QR.title)}</title><style>body{font-family:Arial,sans-serif;text-align:center;padding:30px}img{width:9cm;height:9cm;image-rendering:pixelated}h1{font-size:20px;margin:0 0 4px}p{margin:4px 0;font-size:13px;color:#334155}.u{font-family:monospace;font-size:11px;word-break:break-all}</style></head>
      <body><h1>${esc(QR.title)}</h1><p>MBANI WebGIS · Hôtel de Ville de Yaoundé</p><img src="${img}" onload="setTimeout(()=>print(),300)"><p>Scannez avec l'appareil photo du téléphone</p><p class="u">${esc(QR.text)}</p></body></html>`);
    w.document.close();
  };
}
async function qrRender() {
  const k = QR.kind || 'site';
  $('qr-permit-box').style.display = k === 'permit' ? '' : 'none';
  let text = pageLink(), title = 'MBANI WebGIS — Permis de construire de Yaoundé', file = 'QR_MBANI_WebGIS';
  if (k === 'permit') {
    const num = $('qr-num').value.trim();
    if (!num) { $('qr-img').style.opacity = .15; setHTML('qr-link', 'Tapez ou choisissez un N° de permis.'); return; }
    text = permitLink(num, $('qr-3d').checked); title = `Permis de construire N° ${num}`; file = 'QR_permis_' + num.replace(/[^\w-]+/g, '_');
  }
  // a link to "localhost" or to a file only works on this computer, not on a phone
  const h = location.hostname, local = location.protocol === 'file:' || h === 'localhost' || h === '127.0.0.1';
  $('qr-warn').style.display = local ? '' : 'none';
  if (local) setHTML('qr-warn', '⚠️ Cette page est ouverte sur cet ordinateur (localhost / fichier) : un téléphone ne pourra pas ouvrir ce lien. Ouvrez d\'abord la plateforme par son adresse en ligne (https://…), puis refaites le QR code.');
  Object.assign(QR, { text, title, file });
  setHTML('qr-link', esc(text));
  $('qr-img').style.opacity = 1;
  $('qr-img').src = await qrImage(text);
}
function openQR(num) {
  qrSetup();
  $('qr-nums').innerHTML = [...new Set(globalPermitData.map(r => r.numero_permis).filter(Boolean))].map(n => `<option value="${esc(n)}">`).join('');
  QR.kind = num ? 'permit' : (QR.kind || 'site');
  document.querySelectorAll('#qr-kind button').forEach(x => x.classList.toggle('on', x.dataset.k === QR.kind));
  if (num) $('qr-num').value = num;
  $('qr-dialog').classList.add('open');
  qrRender();
}
// button in the ⋮ menu
(function () {
  const menu = document.querySelector('.tools-menu');
  if (!menu || $('fab-qr')) return;
  const b = document.createElement('button'); b.id = 'fab-qr'; b.type = 'button'; b.innerHTML = '<span>📱</span>QR code (accès direct)';
  b.addEventListener('click', () => { document.querySelector('.fabs').classList.remove('open'); openQR(); });
  menu.insertBefore(b, menu.querySelector('[data-print]'));
})();
// Details window: QR code of this permit (to print on the site panel or in the file)
const _showDetailsNoQR = showDetails;
showDetails = function (index) {
  _showDetailsNoQR(index);
  const r = globalPermitData[index], h = $('modal-title');
  if (!r || !r.numero_permis || !h) return;
  h.insertAdjacentHTML('beforeend', ` <button type="button" class="btn-details" style="font-size:12px;vertical-align:middle" onclick="openQR(${esc(JSON.stringify(String(r.numero_permis)))})">📱 QR code</button>`);
};

// Opening from a QR code: ?permis=N° (and &vue=3d) -> no welcome screen, the map goes to the building
const DEEP = { num: new URLSearchParams(location.search).get('permis'), in3d: /^3d$/i.test(new URLSearchParams(location.search).get('vue') || ''), done: false };
if (DEEP.num || new URLSearchParams(location.search).has('qr')) {
  try { applicantChosen = true; setOpenMode('public'); } catch (e) {}
  showWelcome(false);
}
const _loadBuildingPermitNoDeep = loadBuildingPermit;
loadBuildingPermit = async function () {
  await _loadBuildingPermitNoDeep();
  if (!DEEP.num || DEEP.done || !globalPermitData.length) return;
  DEEP.done = true;
  const want = normTxt(DEEP.num).replace(/[^a-z0-9]/g, '');
  const r = globalPermitData.find(x => normTxt(x.numero_permis).replace(/[^a-z0-9]/g, '') === want);
  if (!r) { setDataStatus(`⚠️ Permis « ${DEEP.num} » introuvable dans la base.`, 'error'); return; }
  setTimeout(() => {
    if (DEEP.in3d) { open3D(true).then(() => { const q = $('v3d-q'); if (q) { q.value = r.numero_permis; v3dSearch(r.numero_permis); } }); }
    else { focusOnPermit(r.__key); setDataStatus(`📍 Permis ${r.numero_permis} — ${holderOf(r)}`, 'ok'); setTimeout(() => setDataStatus(''), 5000); }
  }, 600);
};


// ---------- 22. Roads from the database (primary / secondary / tertiary) and distance to them ----------
// The road layers imported from QGIS are read through the server (/api/roads). One small "🛣️ Routes"
// panel (⋮ menu) shows or hides each class. In the details window and in the 3D card, the distance
// from the building (or the parcel) to the nearest road is given for the classes you choose.
// When no road table is found on the server, the OpenStreetMap measure of section 18 is kept.
const RD = {
  cls: {
    primary:   { label: 'Routes primaires', one: 'Route primaire', core: '#f6c945', casing: '#7a5a00', w: 5.5, line: '#d49b00', minZ: 10 },
    secondary: { label: 'Routes secondaires', one: 'Route secondaire', core: '#e5e7eb', casing: '#374151', w: 4,   line: '#4b5563', minZ: 12 },
    tertiary:  { label: 'Routes tertiaires',  one: 'Route tertiaire',  core: '#ef4444', casing: '#ffffff', w: 2.4, line: '#dc2626', minZ: 14 }
  },
  info: null, layers: {}, last: {}, ctrl: {}, ctx: {}, err: {}, timer: null,
  show: { primary: true, secondary: true, tertiary: false },        // drawn on the map
  measure: { primary: true, secondary: true, tertiary: true },      // distances asked
  from: 'bâtiment',
  osm: true,                                                        // also the roads of the map (OpenStreetMap) missing from the database
  mode: 'car'                                                       // 'air' straight line, 'car' by the road, 'foot' on foot (paths)
};
try { const s = JSON.parse(localStorage.getItem('mbani-roads') || 'null'); if (s) { Object.assign(RD.show, s.show || {}); Object.assign(RD.measure, s.measure || {}); if (s.from) RD.from = s.from; if (typeof s.osm === 'boolean') RD.osm = s.osm; if (s.mode && s.mode !== 'air') RD.mode = s.mode; } } catch (e) {}
const rdSave = () => { try { localStorage.setItem('mbani-roads', JSON.stringify({ show: RD.show, measure: RD.measure, from: RD.from, mode: RD.mode, osm: RD.osm })); } catch (e) {} };
const RD_KEYS = Object.keys(RD.cls);
const rdHas = (k) => !!(RD.info && ((RD.info.classes && RD.info.classes[k]) || (RD.info.added && RD.info.added[k])));
const rdAny = () => RD_KEYS.some(rdHas);

// which road classes exist in the database (asked once)
RD.ver = 0;
RD.ready = (window.SERVER_READY || Promise.resolve()).then(() => fetch(`${API_BASE}/api/roads/info`)).then(r => r.ok ? r.json() : null).catch(() => null).then(j => { RD.info = j; rdPanel(); rdLegend(); rdRefreshMap(); return j; });

// ---- map layers: a road pane under the parcels, one canvas, casing + core line per class ----
map.createPane('roads');
map.getPane('roads').style.zIndex = 380;
RD.renderer = L.canvas({ pane: 'roads', padding: 0.4 });
const rdScale = () => { const z = map.getZoom(); return z >= 18 ? 1.5 : z >= 16 ? 1.15 : z >= 14 ? 1 : z >= 13 ? 0.7 : z >= 12 ? 0.5 : 0.35; };
RD_KEYS.forEach(k => {
  const c = RD.cls[k];
  const casing = L.geoJSON(null, { pane: 'roads', renderer: RD.renderer, interactive: false,
    style: () => ({ color: c.casing, weight: (c.w + 2.5) * rdScale(), opacity: k === 'tertiary' ? 0.8 : 0.9, lineCap: 'round', lineJoin: 'round' }) });
  const core = L.geoJSON(null, { pane: 'roads', renderer: RD.renderer,
    style: () => ({ color: c.core, weight: c.w * rdScale(), opacity: 1, lineCap: 'round', lineJoin: 'round' }),
    onEachFeature: (f, l) => {
      const p = f.properties;
      l.bindTooltip(`<b>${esc(p.name || 'Sans nom')}</b><br><small>${c.one}${p.added ? ' · ajoutée dans MBANI' : ''}</small>`, { sticky: true, direction: 'top', opacity: 0.95 });
      if (p.added) l.bindPopup(() => `<b>${esc(p.name || 'Route sans nom')}</b><br>${c.one} dessinée dans MBANI${p.by ? ' par ' + esc(p.by) : ''}${p.on ? ' le ' + esc(p.on) : ''}.` +
        (AUTH.role === 'admin' ? `<br><button type="button" class="btn-details" style="margin-top:6px" onclick="rdDelAdded(${+p.id})">🗑️ Supprimer cette route</button>` : ''));
    } });
  RD.layers[k] = { casing, core, group: L.layerGroup([casing, core]) };
});
map.on('zoomend', () => RD_KEYS.forEach(k => { RD.layers[k].casing.setStyle(RD.layers[k].casing.options.style); RD.layers[k].core.setStyle(RD.layers[k].core.options.style); }));

async function rdLoad(k) {
  const c = RD.cls[k], L_ = RD.layers[k], z = Math.round(map.getZoom());
  const on = RD.show[k] && rdHas(k) && z >= c.minZ;
  if (!on) { if (map.hasLayer(L_.group)) map.removeLayer(L_.group); rdPanelState(); return; }
  if (!map.hasLayer(L_.group)) L_.group.addTo(map);
  const b = map.getBounds(), zb = z >= 17 ? 17 : z >= 15 ? 15 : z >= 13 ? 13 : z >= 11 ? 11 : 10;
  if (RD.last[k] && RD.last[k].zb === zb && RD.last[k].b.contains(b)) { rdPanelState(); return; }   // already loaded
  // the area asked is snapped to a grid: neighbouring views ask the SAME area, which the server keeps in memory
  const gs = zb >= 17 ? 0.005 : zb >= 15 ? 0.01 : zb >= 13 ? 0.02 : 0.05, b0 = b.pad(0.25);
  const sn = (v, up) => +((up ? Math.ceil(v / gs) : Math.floor(v / gs)) * gs).toFixed(4);
  const pb = L.latLngBounds([sn(b0.getSouth()), sn(b0.getWest())], [sn(b0.getNorth(), true), sn(b0.getEast(), true)]);
  try { RD.ctrl[k] && RD.ctrl[k].abort(); } catch (e) {}
  RD.ctrl[k] = new AbortController();
  try {
    const res = await fetch(`${API_BASE}/api/roads?class=${k}&v=${RD.ver}&z=${zb}&minLng=${pb.getWest()}&minLat=${pb.getSouth()}&maxLng=${pb.getEast()}&maxLat=${pb.getNorth()}`, { signal: RD.ctrl[k].signal });
    const gj = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((gj.details || gj.error || 'HTTP ' + res.status));
    RD.err[k] = gj.features && !gj.features.length ? 'vide' : null;
    L_.casing.clearLayers().addData(gj); L_.core.clearLayers().addData(gj);
    RD.last[k] = { zb, b: pb };
  } catch (e) { if (e.name !== 'AbortError') { RD.err[k] = e.message; console.warn('MBANI routes:', e.message); } }
  rdPanelState();
}
function rdRefreshMap() { RD_KEYS.forEach(rdLoad); rd3dRefresh(); }
map.on('moveend', () => { clearTimeout(RD.timer); RD.timer = setTimeout(rdRefreshMap, 250); });

// ---- the "🛣️ Routes" panel (hidden until opened from the ⋮ menu) ----
(function () {
  const st = document.createElement('style');
  st.textContent = `
    .rd-panel { background: #fff; border-radius: 12px; box-shadow: var(--shadow); padding: 10px 12px 8px; width: 236px; font-size: 13px; display: none; }
    .rd-panel.open { display: block; }
    .rd-head { display: flex; align-items: center; justify-content: space-between; font-weight: 700; margin-bottom: 6px; }
    .rd-head button { border: 0; background: #f1f5f9; border-radius: 8px; width: 26px; height: 26px; }
    .rd-row { display: flex; align-items: center; gap: 8px; padding: 5px 4px; border-radius: 8px; cursor: pointer; user-select: none; }
    .rd-row:hover { background: #f8fafc; }
    .rd-row input { margin: 0; }
    .rd-row.off { opacity: .45; cursor: default; }
    .rd-sw { width: 30px; height: 8px; border-radius: 4px; flex: none; }
    .rd-row small { margin-left: auto; color: #64748b; font-size: 11px; }
    .rd-note { color: #64748b; font-size: 11.5px; margin: 6px 2px 0; line-height: 1.35; }
    .rd-chips { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; margin: 2px 0 6px; }
    .rd-chips span { font-size: 11.5px; color: #64748b; margin-right: 2px; }
    .rd-chip { border: 1px solid #cbd5e1; background: #fff; border-radius: 999px; padding: 3px 9px; font-size: 12px; font-weight: 600; color: #475569; display: inline-flex; align-items: center; gap: 5px; }
    .rd-chip i { width: 14px; height: 5px; border-radius: 3px; display: inline-block; }
    .rd-chip.on { background: #0f172a; border-color: #0f172a; color: #fff; }
    .rd-res { display: grid; grid-template-columns: auto 1fr; gap: 2px 10px; align-items: baseline; }
    .rd-res b.v { font-size: 15px; }
    .rd-res .zero { color: #b91c1c; }
    @media (max-width: 768px) { .rd-panel { width: 214px; margin-top: 52px !important; } }
    @media (min-width: 769px) { body.drawer-open .leaflet-left { left: min(780px, 62vw); } }`;
  document.head.appendChild(st);
})();
RD.ctl = L.control({ position: 'topleft' });
RD.ctl.onAdd = () => {
  const d = L.DomUtil.create('div', 'rd-panel');
  d.id = 'rd-panel';
  L.DomEvent.disableClickPropagation(d); L.DomEvent.disableScrollPropagation(d);
  return d;
};
RD.ctl.addTo(map);
function rdPanel() {
  const d = $('rd-panel'); if (!d) return;
  if (!RD.info) { d.innerHTML = `<div class="rd-head">🛣️ Routes<button type="button" onclick="rdToggle(false)">✕</button></div><div class="rd-note">Serveur injoignable ou ancien server.js (il faut la version 41).</div>`; return; }
  d.innerHTML = `<div class="rd-head">🛣️ Routes<button type="button" title="Fermer" onclick="rdToggle(false)">✕</button></div>` +
    RD_KEYS.map(k => { const c = RD.cls[k], has = rdHas(k);
      return `<label class="rd-row${has ? '' : ' off'}" data-k="${k}"><input type="checkbox" ${RD.show[k] && has ? 'checked' : ''} ${has ? '' : 'disabled'} onchange="rdShow('${k}', this.checked)">
        <span class="rd-sw" style="background:${c.core};box-shadow:0 0 0 1.5px ${c.casing}"></span>${c.label}<small></small></label>`; }).join('') +
    (isStaffUser() ? `<button type="button" class="rd-add" onclick="rdDrawStart()">✏️ Ajouter une route manquante</button>` : '') +
    `<div id="rd-err" class="rd-note" style="display:none;color:#b91c1c;word-break:break-word"></div><div class="rd-note">${rdAny() ? (RD.info.limited_to && !/aucune/.test(RD.info.limited_to) ? 'Routes de la ville de Yaoundé seulement. ' : '') + 'Survolez une route pour voir son nom. Les tertiaires apparaissent en zoomant.' : 'Aucune table de routes trouvée dans la base : ' + esc((RD.info && RD.info.message) || '')}</div>`;
  rdPanelState();
}
// ---- DRAW A MISSING ROAD (staff): click its axis on the satellite image, choose its type, confirm,
// and it is saved in Supabase (table route_ajoutee). It is then drawn and measured like the other roads.
// The first and last points stick to a road already on the map (within 14 px), so the new road joins the network.
const RDD = { on: false, pts: [], layer: null, step: 'draw', cls: null };
function rdDrawStart() {
  if (!isStaffUser()) return;
  rdToggle(false);
  Object.assign(RDD, { on: true, pts: [], step: 'draw', cls: null });
  RDD.layer = RDD.layer || L.layerGroup();
  RDD.layer.clearLayers().addTo(map);
  map.on('click', rdDrawClick); map.doubleClickZoom.disable();
  document.body.classList.add('picking-point');
  let bar = $('rdd-bar');
  if (!bar) { bar = document.createElement('div'); bar.id = 'rdd-bar'; document.body.appendChild(bar); }
  bar.style.display = 'block';
  if (map.getZoom() < 17) setDataStatus('Zoomez sur l\'image satellite (niveau 17 ou plus) pour suivre la route précisément.');
  rdDrawUI();
}
function rdDrawStop() {
  RDD.on = false; map.off('click', rdDrawClick); map.doubleClickZoom.enable();
  document.body.classList.remove('picking-point'); setDataStatus('');
  if (RDD.layer) RDD.layer.clearLayers();
  const bar = $('rdd-bar'); if (bar) bar.style.display = 'none';
}
// stick a click to the nearest road already drawn (database layers), within 14 pixels
function rdSnap(ll) {
  const P = map.latLngToContainerPoint(ll); let best = null;
  RD_KEYS.forEach(k => RD.layers[k].core.eachLayer(l => {
    const segs = l.getLatLngs(), lines = Array.isArray(segs[0]) ? segs : [segs];
    lines.forEach(line => { for (let i = 1; i < line.length; i++) {
      const A = map.latLngToContainerPoint(line[i - 1]), B = map.latLngToContainerPoint(line[i]);
      const dx = B.x - A.x, dy = B.y - A.y, t = Math.max(0, Math.min(1, ((P.x - A.x) * dx + (P.y - A.y) * dy) / (dx * dx + dy * dy || 1)));
      const X = A.x + t * dx, Y = A.y + t * dy, d = Math.hypot(P.x - X, P.y - Y);
      if (d < 14 && (!best || d < best.d)) best = { d, ll: map.containerPointToLatLng([X, Y]) };
    } });
  }));
  return best ? best.ll : ll;
}
function rdDrawClick(e) {
  if (RDD.step !== 'draw') return;
  const ll = RDD.pts.length ? e.latlng : rdSnap(e.latlng);
  RDD.pts.push([ll.lng, ll.lat]); rdDrawRender(); rdDrawUI();
}
function rdDrawLen() { let d = 0; for (let i = 1; i < RDD.pts.length; i++) d += hav(RDD.pts[i - 1], RDD.pts[i]); return d; }
function rdDrawRender() {
  RDD.layer.clearLayers();
  const c = RD.cls[RDD.cls] || { casing: '#0f172a', core: '#38bdf8', w: 3 }, ll = RDD.pts.map(p => [p[1], p[0]]);
  if (ll.length > 1) {
    L.polyline(ll, { color: c.casing, weight: c.w * 1.5 + 4, opacity: 0.9, interactive: false }).addTo(RDD.layer);
    L.polyline(ll, { color: c.core, weight: c.w * 1.5, opacity: 1, interactive: false }).addTo(RDD.layer);
  }
  ll.forEach((p, i) => {
    const m = L.marker(p, { draggable: true, icon: L.divIcon({ className: 'rdd-pt', html: `<span>${i + 1}</span>`, iconSize: [18, 18] }) }).addTo(RDD.layer);
    m.on('dragend', () => { let q = m.getLatLng(); if (i === 0 || i === RDD.pts.length - 1) q = rdSnap(q); RDD.pts[i] = [q.lng, q.lat]; rdDrawRender(); rdDrawUI(); });
  });
}
function rdDrawUI() {
  const bar = $('rdd-bar'); if (!bar) return;
  const n = RDD.pts.length, len = rdDrawLen();
  if (RDD.step === 'type') {                        // the question: which kind of road?
    bar.innerHTML = `<b>🛣️ Quel type de route ?</b> <small>${n} points · ${fmtDist(len)}</small>
      <div class="rdd-types">${RD_KEYS.map(k => `<button type="button" class="${RDD.cls === k ? 'on' : ''}" onclick="RDD.cls='${k}';RDD.step='confirm';rdDrawRender();rdDrawUI()"><i style="background:${RD.cls[k].core};box-shadow:0 0 0 2px ${RD.cls[k].casing}"></i>${RD.cls[k].one}<small>${{ primary: 'grand axe, route nationale', secondary: 'relie les quartiers', tertiary: 'rue de quartier, desserte' }[k]}</small></button>`).join('')}</div>
      <label class="rdd-row">Nom <input id="rdd-nom" maxlength="120" placeholder="facultatif" value="${esc(RDD.nom || '')}" oninput="RDD.nom=this.value"></label>
      <div class="rdd-btns"><button type="button" onclick="RDD.step='draw';rdDrawUI()">↩ Revenir au dessin</button><button type="button" class="no" onclick="rdDrawStop()">✕ Quitter</button></div>`;
    return;
  }
  if (RDD.step === 'confirm') {
    bar.innerHTML = `<b>☁️ Enregistrer dans Supabase ?</b>
      <div class="rdd-sum">${RD.cls[RDD.cls].one}${RDD.nom ? ' « ' + esc(RDD.nom) + ' »' : ''} · ${n} points · <b>${fmtDist(len)}</b></div>
      <div class="rdd-btns"><button type="button" class="ok" onclick="rdDrawSave()">✅ Confirmer et enregistrer</button><button type="button" onclick="RDD.step='type';rdDrawUI()">↩ Changer le type</button><button type="button" onclick="RDD.step='draw';rdDrawUI()">✏️ Revenir au dessin</button></div><div id="rdd-msg"></div>`;
    return;
  }
  bar.innerHTML = `<b>✏️ Nouvelle route</b> <small>cliquez sur l'axe de la route, point après point ; les points se déplacent à la souris</small>
    <div class="rdd-sum">${n} point${n > 1 ? 's' : ''}${n > 1 ? ' · ' + fmtDist(len) : ''}</div>
    <div class="rdd-btns"><button type="button" ${n ? '' : 'disabled'} onclick="RDD.pts.pop();rdDrawRender();rdDrawUI()">↶ Annuler le point</button>
      <button type="button" class="ok" ${n >= 2 ? '' : 'disabled'} onclick="RDD.step='type';rdDrawUI()">Terminer ▶</button>
      <button type="button" class="no" onclick="rdDrawStop()">✕ Quitter</button></div>`;
}
async function rdDrawSave() {
  setHTML('rdd-msg', '⏳ Enregistrement…');
  try {
    const j = await apiJSON('/api/roads/added', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ classe: RDD.cls, nom: RDD.nom || null, coords: RDD.pts }) });
    RDD.nom = '';
    rdDrawStop();
    setDataStatus(`✅ ${RD.cls[j.classe].one} enregistrée (${fmtDist(+j.longueur_m)})${j.where === 'local' ? ' dans la base locale (Supabase injoignable)' : ' dans Supabase'}.`);
    setTimeout(() => setDataStatus(''), 6000);
    await rdReloadAll(j.classe);
  } catch (e) { setHTML('rdd-msg', '<span style="color:#fca5a5">❌ ' + esc(e.message) + '</span>'); }
}
async function rdReloadAll(k) {
  RD.ver = Date.now(); RD.last = {}; RD.cache = {}; ROAD.cache = {};
  try { RD.info = await (await fetch(`${API_BASE}/api/roads/info?v=${RD.ver}`)).json(); } catch (e) {}
  if (k) RD.show[k] = true;
  rdPanel(); rdLegend(); rdRefreshMap();
}
async function rdDelAdded(id) {
  try { await apiJSON('/api/roads/added/' + id, { method: 'DELETE' }); map.closePopup(); await rdReloadAll(); setDataStatus('🗑️ Route supprimée.'); setTimeout(() => setDataStatus(''), 4000); }
  catch (e) { setDataStatus('❌ ' + e.message); }
}
function rdPanelState() {
  const z = map.getZoom();
  RD_KEYS.forEach(k => {
    const s = document.querySelector(`#rd-panel .rd-row[data-k="${k}"] small`); if (!s) return;
    const err = RD.show[k] && RD.err[k];
    s.textContent = !rdHas(k) ? 'absente' : RD.show[k] && z < RD.cls[k].minZ ? `zoom ≥ ${RD.cls[k].minZ}` : err === 'vide' ? 'aucune ici' : err ? '⚠️ erreur' : '';
    s.title = err && err !== 'vide' ? err : '';
    s.style.color = err && err !== 'vide' ? '#b91c1c' : '';
    const note = $('rd-err');
    if (note) { const e = RD_KEYS.map(x => RD.show[x] && RD.err[x] && RD.err[x] !== 'vide' ? `${RD.cls[x].label} : ${RD.err[x]}` : '').filter(Boolean); note.textContent = e.join(' — '); note.style.display = e.length ? 'block' : 'none'; }
  });
}
function rdShow(k, on) { RD.show[k] = on; rdSave(); rdLegend(); rdLoad(k); rd3dRefresh(); }
function rdToggle(open) {
  const d = $('rd-panel'); if (!d) return;
  const willOpen = open === undefined ? !d.classList.contains('open') : open;
  if (willOpen && RD.info) rdPanel();               // the "add a road" button follows the login
  d.classList.toggle('open', willOpen);
  $('fab-roads') && $('fab-roads').classList.toggle('active', d.classList.contains('open'));
}
(function () {
  const menu = document.querySelector('.tools-menu');
  if (!menu || $('fab-roads')) return;
  const b = document.createElement('button'); b.id = 'fab-roads'; b.type = 'button'; b.innerHTML = '<span>🛣️</span>Routes';
  b.addEventListener('click', () => { document.querySelector('.fabs').classList.remove('open'); rdToggle(); });
  menu.insertBefore(b, menu.querySelector('[data-print]'));
})();
// legend: a "Routes" group only for the classes shown (also printed with the map)
function rdLegend() {
  const card = $('legend-card'); if (!card) return;
  card.querySelectorAll('.rd-lg').forEach(e => e.remove());
  const ks = RD_KEYS.filter(k => RD.show[k] && rdHas(k));
  if (!ks.length) return;
  card.insertAdjacentHTML('beforeend', `<h4 class="rd-lg">Routes</h4>` + ks.map(k => `<div class="lg rd-lg"><span class="sw" style="height:6px;background:${RD.cls[k].core};box-shadow:0 0 0 1.5px ${RD.cls[k].casing}"></span>${RD.cls[k].one}</div>`).join(''));
}

// ---- roads in the 3D view (same choice as the 2D map) ----
async function rd3dRefresh() {
  const m = V3D && V3D.map; if (!m || !V3D.open || !m.isStyleLoaded || !m.getLayer('p-parcel-fill')) return;
  const z = m.getZoom() + 1, b = m.getBounds();
  const ks = RD_KEYS.filter(k => RD.show[k] && rdHas(k) && z >= RD.cls[k].minZ);
  const feats = [];
  await Promise.all(ks.map(async k => {
    try {
      const r = await fetch(`${API_BASE}/api/roads?class=${k}&z=${Math.round(z)}&minLng=${b.getWest()}&minLat=${b.getSouth()}&maxLng=${b.getEast()}&maxLat=${b.getNorth()}`);
      if (r.ok) (await r.json()).features.forEach(f => feats.push(f));
    } catch (e) {}
  }));
  const data = { type: 'FeatureCollection', features: feats };
  if (m.getSource('roads3d')) { m.getSource('roads3d').setData(data); return; }
  m.addSource('roads3d', { type: 'geojson', data });
  const pick = (p) => ['match', ['get', 'cls'], 'primary', RD.cls.primary[p], 'secondary', RD.cls.secondary[p], RD.cls.tertiary[p]];
  const wid = (f) => ['interpolate', ['linear'], ['zoom'], 11, ['*', f * 0.5, ['match', ['get', 'cls'], 'primary', 5.5, 'secondary', 4, 2.4]], 17, ['*', f * 1.4, ['match', ['get', 'cls'], 'primary', 5.5, 'secondary', 4, 2.4]]];
  m.addLayer({ id: 'roads3d-casing', type: 'line', source: 'roads3d', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': pick('casing'), 'line-width': wid(1.5) } }, 'p-parcel-fill');
  m.addLayer({ id: 'roads3d-core', type: 'line', source: 'roads3d', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': pick('core'), 'line-width': wid(1) } }, 'p-parcel-fill');
}
const _open3DNoRoads = open3D;
open3D = async function (open) {
  await _open3DNoRoads(open);
  if (open && V3D.map && !V3D.roadsHooked) { V3D.roadsHooked = true; V3D.map.on('moveend', () => { clearTimeout(RD.t3); RD.t3 = setTimeout(rd3dRefresh, 350); }); }
  if (open) rd3dRefresh();
};

// ---- distance from the building / parcel to the roads of the classes chosen ----
const _roadDistanceOSM = roadDistance;
function rdShapeGeom(r, from) {
  const toMulti = (raw) => {
    const polys = typeof v3dPolys === 'function' ? v3dPolys(raw) : [];
    const coords = [];
    polys.forEach(g => (g.type === 'Polygon' ? [g.coordinates] : g.coordinates).forEach(p => p && p[0] && coords.push(p)));
    return coords.length ? { type: 'MultiPolygon', coordinates: coords } : null;
  };
  const bld = toMulti(r.building_geom);
  const par = toMulti(r.parcel_geom || (r.parcelle_geojson && (typeof r.parcelle_geojson === 'string' ? JSON.parse(r.parcelle_geojson) : r.parcelle_geojson)));
  const use = (from === 'parcelle' && par) || !bld ? 'parcelle' : 'bâtiment';
  return { geom: use === 'parcelle' ? par : bld, from: use, both: !!(bld && par) };
}
// ROADS OF THE MAP MISSING FROM THE DATABASE: the roads drawn on the base map come from OpenStreetMap (OSM).
// Around the building, OSM is read (Overpass) and its roads are sorted into the same three classes; for each
// class the nearest road is kept, whether it comes from the database or from OSM (marked "carte OSM").
//   primary   <- motorway, trunk, primary         secondary <- secondary
//   tertiary  <- tertiary, unclassified, residential, living_street (the streets of the quartiers)
const RD_OSM_CLASS = (t) => { t = String(t || '').replace('_link', ''); return /^(motorway|trunk|primary)$/.test(t) ? 'primary' : t === 'secondary' ? 'secondary' : /^(tertiary|unclassified|residential|living_street)$/.test(t) ? 'tertiary' : null; };
RD.osmCache = {};
async function rdOSM(geom) {
  const rings = [];
  (geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates).forEach(p => p && p[0] && rings.push(p[0].map(([x, y]) => toUTM(x, y))));
  if (!rings.length) return {};
  const all = rings.flat(), cx = all.reduce((t, p) => t + p[0], 0) / all.length, cy = all.reduce((t, p) => t + p[1], 0) / all.length;
  const ck = Math.round(cx / 50) + ',' + Math.round(cy / 50);
  if (RD.osmCache[ck]) return RD.osmCache[ck];
  const [lng, lat] = toWGS(cx, cy);
  const q = `[out:json][timeout:25];(way(around:600,${lat},${lng})["highway"~"^(tertiary|unclassified|residential|living_street)(_link)?$"];` +
            `way(around:3000,${lat},${lng})["highway"~"^(motorway|trunk|primary|secondary)(_link)?$"];);out geom;`;
  const j = await overpass(q);
  const per = {};
  (j.elements || []).forEach(w => {
    const k = RD_OSM_CLASS((w.tags || {}).highway);
    if (!k || !w.geometry || w.geometry.length < 2) return;
    const ll = w.geometry.map(g => [g.lon, g.lat]), pts = ll.map(p => toUTM(p[0], p[1]));
    let best = null;
    rings.forEach(ring => { for (let i = 0; i < ring.length - 1; i++) for (let m = 0; m < pts.length - 1; m++) { const x = segDist(ring[i], ring[i + 1], pts[m], pts[m + 1]); if (!best || x.d < best.d) best = x; } });
    if (!best) return;
    const name = (w.tags || {}).name || (w.tags || {}).ref || '';
    const P = per[k] || (per[k] = { lines: [], c: [] });
    P.lines.push(ll);
    P.c.push({ d: best.d, name, from: toWGS(best.p[0], best.p[1]), at: toWGS(best.q[0], best.q[1]), type: w.tags.highway });
  });
  const out = {};
  Object.entries(per).forEach(([k, P]) => {
    P.c.sort((a, b) => a.d - b.d);
    const h = P.c[0];
    out[k] = { cls: k, label: RD.cls[k].one, d: h.d, name: h.name, line: [h.from, h.at], p: h.from, q: h.at, cands: P.c.slice(0, 6), lines: P.lines, src: 'osm', osmType: h.type };
  });
  RD.osmCache[ck] = out;
  return out;
}
function rdOsm(key) { RD.osm = !RD.osm; rdSave(); RD.cache = {}; rdRedraw(key); }
roadDistance = async function (key, r) {
  RD.ctx[key] = r;
  await RD.ready;
  if (!rdAny()) { const o = await _roadDistanceOSM(key, r); o.src = 'osm'; return o; }     // no road table: OpenStreetMap as before
  const sh = rdShapeGeom(r, RD.from);
  if (!sh.geom) throw new Error('pas de géométrie (bâtiment ou parcelle) pour mesurer');
  const ck = key + '|' + sh.from + '|' + (RD.osm ? 'osm' : 'db');
  if (!RD.cache) RD.cache = {};
  if (!RD.cache[ck]) {
    // the database and the map (OSM) are asked at the same time
    const [dbr, osm] = await Promise.all([
      fetch(`${API_BASE}/api/roads/distance`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ geometry: sh.geom }) })
        .then(async res => { const j = await res.json().catch(() => ({})); if (!res.ok) throw new Error(j.error || 'HTTP ' + res.status); return j; })
        .catch(e => ({ err: e.message })),
      RD.osm ? rdOSM(sh.geom).catch(e => ({ _err: e.message })) : Promise.resolve({})
    ]);
    const j = dbr || {};
    let hits = RD_KEYS.filter(k => j.roads && j.roads[k] && j.roads[k].line).map(k => ({ cls: k, ...j.roads[k], p: j.roads[k].line[0], q: j.roads[k].line[j.roads[k].line.length - 1], src: 'db' }));
    // for each class, the road of the map wins when it is clearly nearer than the road of the database
    let osmUsed = 0;
    RD_KEYS.forEach(k => {
      const o2 = osm && osm[k]; if (!o2) return;
      const i = hits.findIndex(h => h.cls === k);
      if (i < 0) { hits.push(o2); osmUsed++; }
      else if (o2.d < hits[i].d - 2) { hits[i] = { ...o2, dbD: hits[i].d, dbName: hits[i].name }; osmUsed++; }
    });
    if (!hits.length) throw new Error(j.err ? 'routes de la base : ' + j.err + (osm && osm._err ? ' ; carte OSM : ' + osm._err : '') : 'aucune route trouvée autour (' + ((j.available || []).length ? 'tables : ' + j.available.join(', ') : 'tables des routes introuvables') + ')');
    RD.cache[ck] = { src: 'db', from: sh.from, both: sh.both, hits, osmUsed, osmErr: osm && osm._err, dbErr: j.err };     // only a real result is kept
  }
  if (RD.mode !== 'air') await rdNetwork(RD.cache[ck], RD.mode);
  const o = { ...RD.cache[ck], key, mode: RD.mode };
  const sel = o.hits.filter(h => RD.measure[h.cls]);
  o.near = sel.reduce((a, h) => (!a || h.d < a.d ? h : a), null);        // keeps the "see on the map" button of section 18
  o.main = null;
  ROAD.cache[key] = o;
  return o;
};
// ---- distance BY THE ROAD NETWORK (not as the crow flies) ----
// The road map of OpenStreetMap is followed with the free OSRM routing service (routing.openstreetmap.de):
//  🚗 "par la route": the streets a car can use;  🚶 "à pied": also the paths and short cuts.
// For each class, the closest roads of that class (sent by the server) are tried and the one reached by
// the shortest route is kept. The route is drawn on the map. Without Internet, the straight line stays.
const OSRM = {
  car: [['https://routing.openstreetmap.de/routed-car', 'driving'], ['https://router.project-osrm.org', 'driving']],
  foot: [['https://routing.openstreetmap.de/routed-foot', 'foot']]
};
async function osrm(url, ms = 12000) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, { signal: ac.signal });
    const txt = await r.text();
    let j; try { j = JSON.parse(txt); } catch (e) { throw new Error(r.status === 429 ? 'service d\'itinéraire saturé, réessayez' : 'service d\'itinéraire indisponible (' + r.status + ')'); }
    if (j.code !== 'Ok') throw new Error(j.message || j.code);
    return j;
  } finally { clearTimeout(t); }
}
// one route, trying the servers in turn
async function osrmRoute(mode, a, b) {
  const f = (p) => `${(+p[0]).toFixed(6)},${(+p[1]).toFixed(6)}`;
  let last;
  for (const [base, prof] of OSRM[mode] || OSRM.car) {
    try { return await osrm(`${base}/route/v1/${prof}/${f(a)};${f(b)}?overview=full&geometries=geojson`); } catch (e) { last = e; }
  }
  throw last || new Error('service d\'itinéraire indisponible');
}
// ---- route on OUR OWN road layers (the roads drawn on the map), when the OSM service cannot answer ----
// The roads around the building and the target are read from the database, joined into a network
// (ends closer than ~2 m are joined) and the shortest path is found (Dijkstra). No straight line is drawn.
const hav = (a, b) => { const R = 6371008.8, r = Math.PI / 180, dLa = (b[1] - a[1]) * r, dLo = (b[0] - a[0]) * r;
  const x = Math.sin(dLa / 2) ** 2 + Math.cos(a[1] * r) * Math.cos(b[1] * r) * Math.sin(dLo / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(x)); };
async function ownGraph(a, b) {
  const pad = Math.max(0.004, Math.abs(a[0] - b[0]) * 0.35, Math.abs(a[1] - b[1]) * 0.35);
  const bb = { w: Math.min(a[0], b[0]) - pad, s: Math.min(a[1], b[1]) - pad, e: Math.max(a[0], b[0]) + pad, n: Math.max(a[1], b[1]) + pad };
  const key = [bb.w, bb.s, bb.e, bb.n].map(v => v.toFixed(3)).join(',');
  RD.graphs = RD.graphs || {};
  if (RD.graphs[key]) return RD.graphs[key];
  const feats = [];
  await Promise.all(RD_KEYS.filter(rdHas).map(async k => {
    try { const r = await fetch(`${API_BASE}/api/roads?class=${k}&z=17&minLng=${bb.w.toFixed(3)}&minLat=${bb.s.toFixed(3)}&maxLng=${bb.e.toFixed(3)}&maxLat=${bb.n.toFixed(3)}`); if (r.ok) (await r.json()).features.forEach(f => { f.cls = k; feats.push(f); }); } catch (e) {}
  }));
  const G = new Map(), P = new Map(), cell = 0.00002;            // ~2 m grid: road ends that nearly touch are joined
  const id = (p) => { const k = Math.round(p[0] / cell) + ':' + Math.round(p[1] / cell); if (!P.has(k)) { P.set(k, p); G.set(k, []); } return k; };
  const lines = (g) => !g ? [] : g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
  const L2 = {}, C = new Map();                                 // lines of each class, classes of each node
  feats.forEach(f => lines(f.geometry).forEach(l => {
    (L2[f.cls] = L2[f.cls] || []).push(l);
    for (let i = 0; i < l.length; i++) { const u = id(l[i]); if (!C.has(u)) C.set(u, new Set()); C.get(u).add(f.cls);
      if (i) { const v = id(l[i - 1]); if (u === v) continue; const w = hav(l[i - 1], l[i]); G.get(u).push([v, w]); G.get(v).push([u, w]); } }
  }));
  return (RD.graphs[key] = { G, P, L: L2, C, bb });
}
function ownNearest(g, p) { let best = null, bd = Infinity; g.P.forEach((q, k) => { const d = hav(p, q); if (d < bd) { bd = d; best = k; } }); return best && { k: best, d: bd }; }
async function ownRoute(a, b, cls) {
  const g = await ownGraph(a, b);
  if (!g.P.size) return null;
  const s = ownNearest(g, a), t0 = ownNearest(g, b);
  if (!s || !t0) return null;
  // with a class: the path ends at the first point where it reaches ANY road of that class
  const isT = cls ? (k) => g.C.has(k) && g.C.get(k).has(cls) : (k) => k === t0.k;
  let t = cls ? null : t0;
  // Dijkstra with a small binary heap
  const dist = new Map([[s.k, 0]]), prev = new Map(), H = [[0, s.k]];
  const push = (x) => { H.push(x); let i = H.length - 1; while (i) { const p = (i - 1) >> 1; if (H[p][0] <= H[i][0]) break; [H[p], H[i]] = [H[i], H[p]]; i = p; } };
  const pop = () => { const top = H[0], last = H.pop(); if (H.length) { H[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < H.length && H[l][0] < H[m][0]) m = l; if (r < H.length && H[r][0] < H[m][0]) m = r; if (m === i) break; [H[m], H[i]] = [H[i], H[m]]; i = m; } } return top; };
  while (H.length) {
    const [d, u] = pop();
    if (d > (dist.get(u) ?? Infinity)) continue;
    if (isT(u)) { t = { k: u, d: 0 }; break; }
    if (d > (dist.get(u) ?? Infinity)) continue;
    for (const [v, w] of g.G.get(u)) { const nd = d + w; if (nd < (dist.get(v) ?? Infinity)) { dist.set(v, nd); prev.set(v, u); push([nd, v]); } }
  }
  if (!t || !dist.has(t.k)) return null;
  const path = []; for (let u = t.k; u; u = prev.get(u)) { path.push(g.P.get(u)); if (u === s.k) break; }
  path.reverse();
  return { d: dist.get(t.k) + s.d + t.d, geom: path };
}
// a route stops where it FIRST touches a road of the class asked (it must not run along that road
// to reach one particular point: that would add distance)
function mxy(p, lat0) { return [p[0] * 111320 * Math.cos(lat0 * Math.PI / 180), p[1] * 110540]; }
function distToLines(p, lines, lat0) {
  const P = mxy(p, lat0); let best = { d: Infinity, q: null };
  lines.forEach(l => { for (let i = 1; i < l.length; i++) {
    const A = mxy(l[i - 1], lat0), B = mxy(l[i], lat0), dx = B[0] - A[0], dy = B[1] - A[1], L2 = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((P[0] - A[0]) * dx + (P[1] - A[1]) * dy) / L2)), X = A[0] + t * dx, Y = A[1] + t * dy, d = Math.hypot(P[0] - X, P[1] - Y);
    if (d < best.d) best = { d, q: [l[i - 1][0] + t * (l[i][0] - l[i - 1][0]), l[i - 1][1] + t * (l[i][1] - l[i - 1][1])] };
  } });
  return best;
}
function trimRoute(geom, lines, tol = 8) {
  if (!geom || geom.length < 2 || !lines || !lines.length) return null;
  const lat0 = geom[0][1];
  for (let i = 0; i < geom.length; i++) {
    const h = distToLines(geom[i], lines, lat0);
    if (h.d <= tol) {
      const g = geom.slice(0, i + 1); if (h.q) g.push(h.q);
      let d = 0; for (let k = 1; k < g.length; k++) d += hav(g[k - 1], g[k]);
      return { geom: g, d };
    }
  }
  return null;
}
async function rdNetwork(c, mode) {
  c.net = c.net || {};
  if (c.net[mode]) return;
  const res = {};
  delete c.netErr;
  await Promise.all(c.hits.map(async (h) => {
    if (h.d < 0.5) { res[h.cls] = { d: 0, geom: null, name: h.name, from: h.p, at: h.q, air: 0 }; return; }      // the road touches it
    // the 3 closest roads of this class are tried; the one reached by the shortest route is kept
    const cands = (h.cands && h.cands.length ? h.cands : [{ d: h.d, name: h.name, from: h.p, at: h.q }]).slice(0, 3);
    const o = cands[0].from;     // start: the point of the building / parcel nearest to the roads
    const tries = await Promise.all(cands.map(x => osrmRoute(mode, o, x.at).then(rt => ({ x, rt })).catch(e => { c.netErr = e.name === 'AbortError' ? 'service d\'itinéraire trop lent' : e.message; return null; })));
    let best = null;
    tries.filter(Boolean).forEach(({ x, rt }) => {
      const r0 = rt.routes[0], w = rt.waypoints;
      // the short walks between the building and the street, and between the street and the road layer, are counted too
      const d = r0.distance + (w[0].distance || 0) + (w[w.length - 1].distance || 0);
      if (!best || d < best.d) best = { d, geom: r0.geometry.coordinates, name: x.name, from: o, at: x.at, air: x.d, via: (r0.legs[0] && r0.legs[0].summary) || '' };
    });
    if (best) {
      // cut the route at its first contact with a road of this class
      try {
        const tr = trimRoute(best.geom, h.src === 'osm' ? h.lines : (await ownGraph(o, best.at)).L[h.cls]);
        if (tr) { const w0 = hav(o, best.geom[0]); best = { ...best, d: tr.d + w0, geom: tr.geom, at: tr.geom[tr.geom.length - 1] }; }
      } catch (e) { /* keep the whole route */ }
    }
    // the OSM service did not answer: route on the roads of the database itself, to the nearest road of the class
    if (!best) {
      const far = cands[cands.length - 1].at;
      const own = await ownRoute(o, far, h.cls).catch(() => null);
      if (own) best = { d: own.d, geom: own.geom, name: h.name, from: o, at: own.geom[own.geom.length - 1], air: h.d, via: '', own: true };
    }
    if (best) res[h.cls] = best;
    else res[h.cls] = { none: true, air: h.d, name: h.name, from: h.p, at: h.q };
  }));
  if (Object.values(res).some(r => !r.none)) { c.net[mode] = res; delete c.netErr; }
}
function rdRetry(key) { Object.values(RD.cache || {}).forEach(c => { if (c.net) delete c.net[RD.mode]; }); rdRedraw(key); }
function rdMode(key, m) { RD.mode = m; rdSave(); rdRedraw(key); }
// the hit as shown: by the network when known, else straight
const rdShown = (o, h) => {
  const n = o.mode && o.mode !== 'air' && o.net && o.net[o.mode] && o.net[o.mode][h.cls];
  if (n && n.none) return { ...h, air: h.d, net: false, none: true };
  return n ? { ...h, d: n.d, name: n.name || h.name, geom: n.geom, p: n.from || h.p, q: n.at || h.q, air: h.d, net: true, via: n.via, own: n.own } : { ...h, net: false };
};
const _roadHTMLOSM = roadHTML;
roadHTML = function (o, r, compact) {
  if (!o || o.src !== 'db') return _roadHTMLOSM(o, r, compact);
  const chip = (on, act, inner, title) => `<button type="button" class="rd-chip${on ? ' on' : ''}" title="${title || ''}" onclick="${act}">${inner}</button>`;
  let html = `<div class="rd-chips"><span>Distance à :</span>` +
    RD_KEYS.filter(rdHas).map(k => chip(RD.measure[k], `rdPick('${o.key}','${k}')`, `<i style="background:${RD.cls[k].line}"></i>${RD.cls[k].one.replace('Route ', '').replace(/^./, c => c.toUpperCase())}`, 'Afficher / masquer cette distance')).join('') + `</div>`;
  if (o.both) html += `<div class="rd-chips"><span>Depuis :</span>` + chip(o.from === 'bâtiment', `rdFrom('${o.key}','bâtiment')`, '🏠 Bâtiment') + chip(o.from === 'parcelle', `rdFrom('${o.key}','parcelle')`, '▭ Parcelle') + `</div>`;
  html += `<div class="rd-chips"><span>Routes :</span>` + chip(true, '', '🗄️ Base', 'Routes importées dans Supabase') + chip(RD.osm, `rdOsm('${o.key}')`, '🗺️ + carte (OSM)', 'Ajouter les routes visibles sur la carte (OpenStreetMap) qui manquent dans la base') + `</div>`;
  html += `<div class="rd-chips"><span>Itinéraire :</span>` + chip(o.mode === 'car', `rdMode('${o.key}','car')`, '🛣️ Par la route', 'En suivant les rues (voiture)') + chip(o.mode === 'foot', `rdMode('${o.key}','foot')`, '🚶 À pied', 'Rues, sentiers et raccourcis') + `</div>`;
  const sel = o.hits.filter(h => RD.measure[h.cls]).map(h => rdShown(o, h)).sort((a, b) => a.d - b.d);
  if (!RD_KEYS.some(k => RD.measure[k])) html += `<div class="doc-muted">Choisissez au moins un type de route.</div>`;
  else if (!sel.length) html += `<div class="doc-muted">Aucune route de ce type dans la base.</div>`;
  else html += `<div class="rd-res">` + sel.map(h => `<b style="color:${RD.cls[h.cls].line}">${RD.cls[h.cls].one}</b>
      <span>${h.d < 0.5 ? `<b class="v zero">0 m</b> — la route touche le ${o.from}` : h.none ? `<small style="color:#b45309">aucun chemin trouvé par les routes</small>` : `<b class="v">${fmtDist(h.d)}</b>${h.net ? ` <small>${o.mode === 'foot' ? 'à pied' : 'par la route'}${h.own ? ' (réseau de la base)' : ''}</small>` : ''}`}${h.name ? ` · ${esc(h.name)}` : ''}${h.via ? ` <small>via ${esc(h.via)}</small>` : ''}${h.src === 'osm' ? ` <small class="rd-osm" title="Route visible sur la carte mais absente de la base Supabase${h.dbD ? ' (route de la base la plus proche : ' + fmtDist(h.dbD) + ')' : ''}">carte OSM</small>` : ''}</span>`).join('') + `</div>`;
  if (o.osmUsed) html += `<div class="doc-muted" style="font-size:11.5px">🗺️ ${o.osmUsed} route(s) prise(s) sur la carte (OpenStreetMap) car absentes ou plus loin dans la base : pensez à les ajouter à la couche des routes dans QGIS.</div>`;
  if (RD.osm && o.osmErr) html += `<div class="doc-muted" style="font-size:11.5px;color:#b45309">Routes de la carte (OSM) non lues : ${esc(o.osmErr)} — seules les routes de la base sont utilisées.</div>`;
  if (o.mode !== 'air' && !(o.net && o.net[o.mode])) html += `<div class="doc-muted" style="color:#b45309">Itinéraire indisponible pour l'instant${o.netErr ? ' (' + esc(o.netErr) + ')' : ''} : distance en ligne droite indiquée, sans tracé. <a href="#" onclick="rdRetry('${o.key}'); return false;">Réessayer</a></div>`;
  const need = parseFloat(r && r.retrait_minimal_m), decl = parseFloat(r && r.recul_voies_publiques);
  if (!compact && sel.length && (need > 0 || decl > 0)) {
    const n = sel.map(h => ({ ...h, d: h.net ? h.air : h.d })).sort((a, b) => a.d - b.d)[0];      // the setback is a straight distance
    html += `<div style="margin-top:4px">${decl > 0 ? `Recul déclaré dans le permis : <b>${decl} m</b>. ` : ''}${need > 0 ? `Recul minimal exigé (certificat d'urbanisme) : <b>${need} m</b>.` : ''}</div>`;
    if (need > 0) html += n.d >= need
      ? `<div style="color:#15803d;font-weight:700">✔ Le ${o.from} est à plus de ${need} m de la ${RD.cls[n.cls].one.toLowerCase()} la plus proche.</div>`
      : `<div style="color:#b91c1c;font-weight:700">⚠️ Le ${o.from} est à moins de ${need} m de la ${RD.cls[n.cls].one.toLowerCase()} : à vérifier sur le terrain.</div>`;
  }
  if (!compact) html += `<div class="doc-muted" style="font-size:11.5px;margin-top:3px">${o.mode === 'air' ? `Plus courte distance en ligne droite du ${o.from} à l'axe de la route (couches routes de la base, UTM 32N).` : `Chemin le plus court du ${o.from} jusqu'à la route, en suivant ${o.mode === 'foot' ? 'les rues et les sentiers (raccourcis)' : 'les rues'} d'OpenStreetMap (OSRM). Le recul réglementaire se contrôle, lui, en ligne droite.`}</div>`;
  return html;
};
// re-draw the box(es) after a choice
function rdRedraw(key) {
  const r = RD.ctx[key]; if (!r) return;
  roadDistance(key, r).then(o => {
    if ($('road-box')) setHTML('road-box', roadHTML(o, r) + (o.near ? `<button class="btn-details" type="button" style="margin-top:6px" onclick="showRoadOnMap('${key}')">🗺️ Voir les distances sur la carte</button>` : ''));
    if ($('v3d-road')) { setHTML('v3d-road', roadHTML(o, r, true)); v3dRoadLines(o); }
    if (ROAD.layer.getLayers().length && ROAD.shown === key) drawRoadLines2D(o);
  }).catch(e => { if ($('road-box')) setHTML('road-box', `<span style="color:#b91c1c">❌ ${esc(e.message)}</span>`); });
}
function rdPick(key, k) { RD.measure[k] = !RD.measure[k]; rdSave(); rdRedraw(key); }
function rdFrom(key, f) { RD.from = f; rdSave(); rdRedraw(key); }

// dashed lines from the building / parcel to each road chosen (2D), with the distance written on them
const _drawRoadLines2DOSM = drawRoadLines2D;
drawRoadLines2D = function (o) {
  if (!o || o.src !== 'db') return _drawRoadLines2DOSM(o);
  ROAD.shown = o.key;
  ROAD.layer.clearLayers();
  if (!map.hasLayer(ROAD.layer)) ROAD.layer.addTo(map);
  const b = L.latLngBounds([]);
  o.hits.filter(h => RD.measure[h.cls]).map(h => rdShown(o, h)).forEach(h => {
    const c = RD.cls[h.cls], a = [h.p[1], h.p[0]], z = [h.q[1], h.q[0]];
    if (h.geom && h.geom.length > 1) {
      // the route followed: solid line on the streets, dotted links to the building and to the road
      const ll = h.geom.map(p => [p[1], p[0]]);
      L.polyline([a, ll[0]], { color: c.line, weight: 2.5, dashArray: '3 5' }).addTo(ROAD.layer);
      L.polyline([ll[ll.length - 1], z], { color: c.line, weight: 2.5, dashArray: '3 5' }).addTo(ROAD.layer);
      L.polyline(ll, { color: '#fff', weight: 8, opacity: 0.9 }).addTo(ROAD.layer);
      L.polyline(ll, { color: c.line, weight: 5 }).addTo(ROAD.layer);
      // label on the route itself, at a different place for each road type (they never cover each other)
      const fi = { primary: 0.3, secondary: 0.55, tertiary: 0.8 }[h.cls] || 0.5, at = ll[Math.min(ll.length - 1, Math.floor(ll.length * fi))];
      L.tooltip({ permanent: true, direction: 'right', offset: [8, 0], className: 'dist-label' }).setLatLng(at).setContent(`${c.one} : ${fmtDist(h.d)} ${o.mode === 'foot' ? 'à pied' : 'par la route'}`).addTo(ROAD.layer);
      ll.forEach(p => b.extend(p));
    } else if (o.mode !== 'air' && h.d >= 0.5) {
      // no route known (yet): only the road reached is marked, no straight line across the buildings
    } else {
    L.polyline([a, z], { color: '#fff', weight: 7, opacity: 0.9 }).addTo(ROAD.layer);
    L.polyline([a, z], { color: c.line, weight: 4, dashArray: '8 6' }).bindTooltip(`${c.one} : ${fmtDist(h.d)}`, { permanent: true, direction: 'center', className: 'dist-label' }).addTo(ROAD.layer);
    }
    L.circleMarker(z, { radius: 6, color: '#fff', weight: 2, fillColor: c.line, fillOpacity: 1 }).bindPopup(`<b>${c.one}</b><br>${esc(h.name || 'sans nom')}<br>${fmtDist(h.d)} depuis le ${o.from}`).addTo(ROAD.layer);
    b.extend(a).extend(z);
  });
  if (b.isValid()) map.fitBounds(b, { padding: [70, 70], maxZoom: 19 });
};
const _v3dRoadLinesOSM = v3dRoadLines;
v3dRoadLines = function (o) {
  if (!o || o.src !== 'db') return _v3dRoadLinesOSM(o);
  const m = V3D.map; if (!m) return;
  const feats = [];
  o.hits.filter(h => RD.measure[h.cls]).map(h => rdShown(o, h)).forEach(h => {
    if (h.geom && h.geom.length > 1) feats.push({ type: 'Feature', properties: { col: RD.cls[h.cls].line }, geometry: { type: 'LineString', coordinates: [h.p, ...h.geom, h.q] } });
    else if (o.mode === 'air' || h.d < 0.5) feats.push({ type: 'Feature', properties: { col: RD.cls[h.cls].line }, geometry: { type: 'LineString', coordinates: [h.p, h.q] } });
    feats.push({ type: 'Feature', properties: { col: RD.cls[h.cls].line }, geometry: { type: 'Point', coordinates: h.q } });
  });
  const data = { type: 'FeatureCollection', features: feats };
  if (m.getSource('road-d')) { m.getSource('road-d').setData(data); return; }
  _v3dRoadLinesOSM(null);                                       // creates the source and its two layers
  m.getSource('road-d') && m.getSource('road-d').setData(data);
};
// the 3D card: the compact text, with the same choices
v3dRoadFill = function (key, r) {
  if (!$('v3d-road')) return;
  roadDistance(key, r).then(o => { if ($('v3d-road')) { setHTML('v3d-road', o.src === 'db' ? roadHTML(o, r, true) : roadHTML(o, r, true).replace(/<div class="doc-muted"[\s\S]*<\/div>$/, '')); v3dRoadLines(o); } })
    .catch(e => { if ($('v3d-road')) setHTML('v3d-road', `<small style="color:#b91c1c">Distance à la route indisponible (${esc(e.message)})</small>`); });
};

// ======================================================================================
// 23. SATELLITE IMAGES: the latest free images (Sentinel-2) and the dated past ones (Esri Wayback)
// ======================================================================================
// • Sentinel-2 (Copernicus, ESA): a new image every ~5 days, 10 m, free. The newest clear images over
//   the map are found automatically (Microsoft Planetary Computer catalogue, no key needed).
// • Esri Wayback: every version of the very sharp Esri images since 2014, with its date: to compare
//   years and see when a house appeared.
// • "Date de l'image": click on the map to know when the sharp Esri photo was taken, and by which satellite.
const IMG = { s2: L.layerGroup(), wb: null, scenes: [], releases: [], open: false, opacity: 1, maxCloud: 20, sharpZoom: true,
  auto: (() => { try { return localStorage.getItem('mbani-s2-auto') === '1'; } catch (e) { return false; } })() };
const PC = 'https://planetarycomputer.microsoft.com/api';
baseLayers['Esri Satellite (date connue)'] = tiles('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', 'Imagery © Esri, Maxar, Earthstar Geographics', { maxNativeZoom: 19 });
layersCtl.addBaseLayer(baseLayers['Esri Satellite (date connue)'], 'Esri Satellite (date connue)');
IMG.ctl = L.control({ position: 'topright' });
IMG.ctl.onAdd = () => { const d = L.DomUtil.create('div', 'img-panel'); d.id = 'img-panel'; L.DomEvent.disableClickPropagation(d); L.DomEvent.disableScrollPropagation(d); return d; };
IMG.ctl.addTo(map);
const dmy = (s) => { const d = new Date(s); return isNaN(d) ? String(s) : d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' }); };
function imgPanel() {
  const d = $('img-panel'); if (!d) return;
  if (!IMG.open) { d.innerHTML = `<button type="button" class="img-btn" onclick="imgToggle(true)" title="Images satellite récentes et anciennes">🛰️ Images satellite</button>`; return; }
  const sc = IMG.scenes, wb = IMG.releases;
  d.innerHTML = `<div class="img-box">
    <div class="rd-head">🛰️ Images satellite<button type="button" onclick="imgToggle(false)" title="Fermer">✕</button></div>
    <div class="img-sec"><b>Récentes · Sentinel-2</b> <small>(gratuit, 10 m, tous les ~5 jours)</small>
      ${IMG.s2err ? `<div class="rd-note" style="color:#b91c1c">${esc(IMG.s2err)}</div>` : ''}
      ${sc.length || IMG.s2sel === 'cf' ? `<select id="img-s2" onchange="imgShowS2(this.value)"><option value="">— ne pas afficher —</option><option value="cf"${IMG.s2sel === 'cf' ? ' selected' : ''}>✨ Récente SANS NUAGES (3 derniers mois)</option>${IMG.s2sel === 'item' || IMG.s2sel === 'year' ? `<option selected>${esc(IMG.label || '')}</option>` : ''}${sc.map((x, i) => `<option value="${i}"${IMG.s2sel === i ? ' selected' : ''}>${dmy(x.date)} · nuages ${Math.round(x.cloud)} %${x.cloud < 20 ? ' ☀️' : x.cloud > 60 ? ' ☁️' : ''}</option>`).join('')}</select>`
        : `<div class="rd-note">${IMG.s2busy ? '⏳ Recherche des dernières images…' : 'Aucune image chargée.'}</div>`}
      <div class="img-row"><button type="button" class="btn-details" onclick="imgLoadS2(true)">🔄 Chercher les dernières images ici</button></div>
      <label class="img-row">Nuages au plus <select onchange="IMG.maxCloud=+this.value;imgLoadS2(true)">${[5, 10, 20, 40, 80].map(v => `<option value="${v}"${IMG.maxCloud === v ? ' selected' : ''}>${v} %</option>`).join('')}</select></label>
      <label class="img-row"><input type="checkbox" ${IMG.auto ? 'checked' : ''} onchange="imgAuto(this.checked)"> Afficher automatiquement la meilleure image récente</label>
      <label class="img-row"><input type="checkbox" ${IMG.sharpZoom ? 'checked' : ''} onchange="IMG.sharpZoom=this.checked;imgZoomSwap()"> Image nette (Google / Esri) quand on zoome près des maisons</label>
      <label class="img-row">Transparence <input type="range" min="20" max="100" value="${Math.round(IMG.opacity * 100)}" oninput="imgOpacity(this.value)"></label>
      <div id="img-zoomnote" class="rd-note" style="display:none;color:#1d4ed8">🔎 Zoom proche : l'image nette est affichée. Dézoomez pour revoir Sentinel-2.</div>
      <div class="rd-note">Une image Sentinel-2 couvre la ville entière mais à 10 m : on voit les nouveaux quartiers, routes et terrains dégagés, pas le détail d'une maison. Saison des pluies : choisissez une date ☀️.</div>
    </div>
    <div class="img-sec"><b>Meilleure image de chaque année</b> <small>(Sentinel-2, depuis 2017)</small>
      <div class="img-row"><button type="button" class="btn-details" onclick="imgYearsPick()">📍 Choisir un endroit sur la carte</button></div>
      <div id="img-years" class="rd-note">${IMG.yearsHTML || ''}</div>
      <label class="img-row">Calcul « sans nuages » <select onchange="IMG.pix=this.value; if (IMG.s2sel === 'cf') imgCloudFree()"><option value="median"${IMG.pix !== 'first' ? ' selected' : ''}>médiane (efface les nuages)</option><option value="first"${IMG.pix === 'first' ? ' selected' : ''}>image la moins nuageuse d'abord</option></select></label>
    </div>
    <div class="img-sec"><b>Anciennes · Esri Wayback</b> <small>(très net, daté)</small>
      ${wb.length ? `<select id="img-wb" onchange="imgShowWB(this.value)"><option value="">— image actuelle —</option>${wb.map(r => `<option value="${r.num}"${IMG.wbsel === r.num ? ' selected' : ''}>Version du ${dmy(r.date)}</option>`).join('')}</select>`
        : `<div class="rd-note">${IMG.wbbusy ? '⏳ Chargement des versions…' : IMG.wberr ? esc(IMG.wberr) : ''}</div>`}
      <div class="rd-note">Chaque version est la mosaïque Esri publiée à cette date ; changez de version pour voir l'évolution d'une parcelle.</div>
    </div>
    <div class="img-sec"><button type="button" class="btn-details" onclick="imgDatePick()">📅 Date de l'image : cliquer sur la carte</button>
      <div id="img-date" class="rd-note">${IMG.dateHTML || ''}</div></div>
  </div>`;
}
function imgToggle(open) { IMG.open = open; imgPanel(); if (open) { if (!IMG.scenes.length && !IMG.s2busy) imgLoadS2(false); if (!IMG.releases.length && !IMG.wbbusy) imgLoadWB(); } }
function imgAuto(on) { IMG.auto = on; try { localStorage.setItem('mbani-s2-auto', on ? '1' : '0'); } catch (e) {} if (on) imgLoadS2(true); }
function imgOpacity(v) { IMG.opacity = v / 100; IMG.s2.eachLayer(l => l.setOpacity(IMG.opacity)); if (IMG.wb) IMG.wb.setOpacity(IMG.opacity); }
// newest Sentinel-2 scenes over the map view (last 4 months), grouped by day
async function imgLoadS2(show) {
  IMG.s2busy = true; IMG.s2err = ''; imgPanel();
  try {
    const b = map.getBounds(), c = map.getCenter();
    const bbox = map.getZoom() < 10 ? [c.lng - 0.1, c.lat - 0.1, c.lng + 0.1, c.lat + 0.1] : [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
    // the last 12 months, only images with little cloud (Yaoundé is often cloudy)
    const end = new Date(), start = new Date(end - 365 * 864e5);
    const r = await fetch(`${PC}/stac/v1/search`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      collections: ['sentinel-2-l2a'], bbox, datetime: `${start.toISOString()}/${end.toISOString()}`, limit: 200,
      query: { 'eo:cloud_cover': { lt: IMG.maxCloud } },
      sortby: [{ field: 'properties.datetime', direction: 'desc' }] }) });
    if (!r.ok) throw new Error('catalogue Sentinel-2 indisponible (' + r.status + ')');
    const j = await r.json(), days = new Map();
    (j.features || []).forEach(f => { const day = String(f.properties.datetime).slice(0, 10);
      if (!days.has(day)) days.set(day, { date: day, cloud: 0, ids: [] });
      const d = days.get(day); d.ids.push(f.id); d.cloud = Math.max(d.cloud, +f.properties['eo:cloud_cover'] || 0); });
    IMG.scenes = [...days.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 30);
    if (!IMG.scenes.length) IMG.s2err = `Aucune image avec moins de ${IMG.maxCloud} % de nuages ces 12 derniers mois : augmentez le seuil.`;
    // shown first: the newest image with almost no cloud (< 5 %), else the least cloudy of the 3 last months, else the newest
    if (show && IMG.prefCF !== false) { IMG.s2busy = false; await imgCloudFree(); return; }
    if (show && IMG.scenes.length) {
      const recent = IMG.scenes.filter(x => new Date(x.date) > new Date(Date.now() - 92 * 864e5));
      let i = IMG.scenes.findIndex(x => x.cloud < 5);
      if (i < 0 || (recent.length && new Date(IMG.scenes[i].date) < new Date(Date.now() - 92 * 864e5))) {
        const best = (recent.length ? recent : IMG.scenes).reduce((a, b) => (b.cloud < a.cloud ? b : a));
        i = IMG.scenes.indexOf(best);
      }
      imgShowS2(String(i));
    }
  } catch (e) { IMG.s2err = '❌ ' + e.message; }
  IMG.s2busy = false; imgPanel();
}
// Sentinel-2 is 10 m: close to the houses (zoom 16 and more) the sharp image is shown instead
function imgZoomSwap() {
  if (IMG.s2sel === null || IMG.s2sel === undefined) return;
  const close = IMG.sharpZoom && map.getZoom() >= 16;
  if (close && map.hasLayer(IMG.s2)) map.removeLayer(IMG.s2);
  else if (!close && !map.hasLayer(IMG.s2)) IMG.s2.addTo(map);
  const n = $('img-zoomnote'); if (n) n.style.display = close ? '' : 'none';
}
map.on('zoomend', imgZoomSwap);
// ---- cloud-free images: for each pixel, the MEDIAN of all the images of the period (clouds and their
// shadows change from one image to the next, the ground does not: they disappear). Done by the
// Planetary Computer mosaic service, free, no key.
const S2Q = 'collection=sentinel-2-l2a&assets=visual&asset_bidx=visual%7C1%2C2%2C3&nodata=0&format=png';
function imgSetLayers(urls, label) {
  IMG.s2.clearLayers();
  urls.forEach(u => L.tileLayer(u, { maxZoom: 22, maxNativeZoom: 14, minZoom: 8, opacity: IMG.opacity, className: 's2-tiles', attribution: label + ' · Copernicus Sentinel-2 (ESA) via Microsoft Planetary Computer' }).addTo(IMG.s2));
  if (!map.hasLayer(IMG.s2)) IMG.s2.addTo(map);
  IMG.label = label; imgZoomSwap();
}
async function imgComposite(start, end, label, maxCloud = 60) {
  const c = map.getCenter();
  const bbox = [c.lng - 0.25, c.lat - 0.25, c.lng + 0.25, c.lat + 0.25];
  const r = await fetch(`${PC}/data/v1/mosaic/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
    collections: ['sentinel-2-l2a'], bbox, datetime: `${start}/${end}`, query: { 'eo:cloud_cover': { lt: maxCloud } },
    sortby: [{ field: 'eo:cloud_cover', direction: 'asc' }] }) });
  if (!r.ok) throw new Error('service de mosaïque indisponible (' + r.status + ')');
  const sid = (await r.json()).searchid;
  const how = IMG.pix === 'first' ? '' : '&pixel_selection=median';
  imgSetLayers([`${PC}/data/v1/mosaic/tiles/${sid}/WebMercatorQuad/{z}/{x}/{y}@1x?${S2Q}${how}`], label);
}
async function imgCloudFree() {
  IMG.s2sel = 'cf'; IMG.s2err = ''; imgPanel();
  const end = new Date(), start = new Date(end - 92 * 864e5);
  try { await imgComposite(start.toISOString(), end.toISOString(), `Sans nuages : ${dmy(start)} → ${dmy(end)}`); }
  catch (e) { IMG.s2err = '❌ ' + e.message; }
  imgPanel();
}
// best image of each year at a place clicked (the least cloudy), and the cloud-free image of each year
function imgYearsMsg(h) { IMG.yearsHTML = h; setHTML('img-years', h); }
function imgYearsPick() {
  imgYearsMsg('👆 Cliquez sur la carte, à l\'endroit à étudier…');
  map.getContainer().style.cursor = 'crosshair';
  map.once('click', async (e) => {
    map.getContainer().style.cursor = '';
    const p = e.latlng; IMG.yearAt = [p.lng, p.lat];
    imgYearsMsg('⏳ Recherche de la meilleure image de chaque année…');
    const y1 = new Date().getFullYear(), years = []; for (let y = y1; y >= 2017; y--) years.push(y);
    const found = await Promise.all(years.map(async y => {
      try {
        const r = await fetch(`${PC}/stac/v1/search`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          collections: ['sentinel-2-l2a'], intersects: { type: 'Point', coordinates: [p.lng, p.lat] }, datetime: `${y}-01-01T00:00:00Z/${y}-12-31T23:59:59Z`,
          sortby: [{ field: 'eo:cloud_cover', direction: 'asc' }], limit: 1 }) });
        const f = ((await r.json()).features || [])[0];
        return f && { y, id: f.id, date: String(f.properties.datetime).slice(0, 10), cloud: +f.properties['eo:cloud_cover'] || 0 };
      } catch (err) { return null; }
    }));
    IMG.years = found.filter(Boolean);
    imgYearsMsg(IMG.years.length ? `<table class="bh-tab"><thead><tr><th>Année</th><th>Image la plus claire</th><th>Sans nuages</th></tr></thead><tbody>${IMG.years.map(x => `<tr>
        <td><b>${x.y}</b></td>
        <td><a href="#" onclick="imgShowItem('${x.id}', '${x.date}', ${x.cloud}); return false;">${dmy(x.date)}</a> <small>${x.cloud < 1 ? '☀️ 0 %' : Math.round(x.cloud) + ' %'}</small></td>
        <td><a href="#" onclick="imgYearComposite(${x.y}); return false;">✨ ${x.y}</a></td></tr>`).join('')}</tbody></table>
        <div class="rd-note">« Sans nuages » : médiane de toutes les images de l'année (nuages et ombres effacés).</div>` : 'Aucune image trouvée ici.');
  });
}
function imgShowItem(id, date, cloud) {
  IMG.s2sel = 'item';
  imgSetLayers([`${PC}/data/v1/item/tiles/WebMercatorQuad/{z}/{x}/{y}@1x?item=${encodeURIComponent(id)}&${S2Q}`], `Sentinel-2 du ${dmy(date)} (nuages ${Math.round(cloud)} %)`);
  imgPanel();
}
async function imgYearComposite(y) {
  IMG.s2sel = 'year'; imgPanel();
  try { await imgComposite(`${y}-01-01T00:00:00Z`, `${y}-12-31T23:59:59Z`, `Sans nuages ${y}`, 40); } catch (e) { IMG.s2err = '❌ ' + e.message; }
  imgPanel();
}
function imgShowS2(v) {
  if (v === 'cf') { imgCloudFree(); return; }
  IMG.s2.clearLayers();
  if (v === '' || v === undefined) { IMG.s2sel = null; if (map.hasLayer(IMG.s2)) map.removeLayer(IMG.s2); imgPanel(); return; }
  const x = IMG.scenes[+v]; if (!x) return;
  IMG.s2sel = +v; IMG.label = `Sentinel-2 du ${dmy(x.date)}`;
  x.ids.forEach(id => L.tileLayer(`${PC}/data/v1/item/tiles/WebMercatorQuad/{z}/{x}/{y}@1x?collection=sentinel-2-l2a&item=${encodeURIComponent(id)}&assets=visual&asset_bidx=visual%7C1%2C2%2C3&nodata=0&format=png`,
    { maxZoom: 22, maxNativeZoom: 14, minZoom: 8, opacity: IMG.opacity, className: 's2-tiles', attribution: `Sentinel-2 du ${dmy(x.date)} · Copernicus (ESA) via Microsoft Planetary Computer` }).addTo(IMG.s2));
  if (!map.hasLayer(IMG.s2)) IMG.s2.addTo(map);
  imgPanel(); imgZoomSwap();
}
// dated versions of the Esri images
async function imgLoadWB() {
  IMG.wbbusy = true; imgPanel();
  try {
    const r = await fetch('https://s3-us-west-2.amazonaws.com/config.maptiles.arcgis.com/waybackconfig.json');
    const j = await r.json();
    // the date is written in the title, e.g. "World Imagery (Wayback 2025-07-31)"
    IMG.releases = Object.entries(j).map(([num, v]) => ({ num: +num, date: v.releaseDateLabel || ((String(v.itemTitle || '').match(/\d{4}-\d{2}-\d{2}/) || [])[0]), url: v.itemURL, meta: v.metadataLayerUrl }))
      .filter(x => x.url && x.date).sort((a, b) => String(b.date).localeCompare(String(a.date)));
  } catch (e) { IMG.wberr = 'Versions Esri indisponibles (connexion ?)'; }
  IMG.wbbusy = false; imgPanel();
}
function imgShowWB(v) {
  if (IMG.wb) { map.removeLayer(IMG.wb); IMG.wb = null; }
  IMG.wbsel = v ? +v : null;
  const r = IMG.releases.find(x => x.num === +v);
  if (r) {
    IMG.wb = L.tileLayer(r.url.replace('{level}', '{z}').replace('{row}', '{y}').replace('{col}', '{x}'), { maxZoom: 22, maxNativeZoom: 19, opacity: IMG.opacity, attribution: `Esri World Imagery, version du ${dmy(r.date)}` }).addTo(map);
    IMG.wb.bringToFront();
    if (map.hasLayer(IMG.s2)) IMG.s2.eachLayer(l => l.bringToFront());
  }
  imgPanel();
}
// when was the sharp Esri photo taken here? (metadata of the version shown, or of the newest one)
function imgDateMsg(h) { IMG.dateHTML = h; setHTML('img-date', h); }
function imgDatePick() {
  imgDateMsg('👆 Cliquez sur la carte…');
  map.getContainer().style.cursor = 'crosshair';
  map.once('click', async (e) => {
    map.getContainer().style.cursor = '';
    const rel = IMG.releases.find(x => x.num === IMG.wbsel) || IMG.releases[0];
    if (!rel || !rel.meta) { imgDateMsg('Versions Esri pas encore chargées : réessayez.'); return; }
    imgDateMsg('⏳ Recherche de la date…');
    try {
      const b = map.getBounds(), sz = map.getSize();
      const q = `${rel.meta}/identify?f=json&geometry=${e.latlng.lng},${e.latlng.lat}&geometryType=esriGeometryPoint&sr=4326&layers=all&tolerance=0&returnGeometry=false` +
        `&mapExtent=${b.getWest()},${b.getSouth()},${b.getEast()},${b.getNorth()}&imageDisplay=${sz.x},${sz.y},96`;
      const j = await (await fetch(q)).json();
      const rs = (j.results || []).map(x => x.attributes || {}).filter(a => a.SRC_DATE2 || a.SRC_DATE);
      if (!rs.length) { imgDateMsg('Date inconnue à cet endroit.'); return; }
      const a = rs.sort((p, q2) => (parseFloat(p.SRC_RES) || 99) - (parseFloat(q2.SRC_RES) || 99))[0];
      const raw = a.SRC_DATE2 || a.SRC_DATE, s = String(raw);
      const when = /^\d{8}$/.test(s) ? `${s.slice(6, 8)}/${s.slice(4, 6)}/${s.slice(0, 4)}` : dmy(+raw || raw);
      imgDateMsg(`📅 Photo prise le <b>${esc(when)}</b>${a.NICE_DESC || a.SRC_DESC ? ' · ' + esc(a.NICE_DESC || a.SRC_DESC) : ''}${a.SRC_RES ? ` · ${esc(String(a.SRC_RES))} m` : ''}<br><small>(image Esri ${IMG.wbsel ? 'version du ' + dmy(rel.date) : 'la plus récente'} ; Google ne publie pas ses dates)</small>`);
    } catch (err) { imgDateMsg('❌ Date indisponible (connexion ?)'); }
  });
}
imgPanel();
if (IMG.auto) setTimeout(() => { IMG.open = false; imgLoadS2(true); }, 2500);

// =====================================================================
// 🏗️ BUILDINGS BY YEAR: every building coloured by the year it appeared (Google Open Buildings, 2016-2023).
// Click a year: only the buildings of that year stay on the map. "Sans permis": those not on a permit parcel.
// =====================================================================
const BT = { year: 'all', nop: false, stats: null, layer: null, req: null, open: false };
const BT_COL = { 2016: '#94a3b8', 2017: '#fde047', 2018: '#fbbf24', 2019: '#fb923c', 2020: '#f97316', 2021: '#ef4444', 2022: '#dc2626', 2023: '#9d174d', 2024: '#701a75', 2025: '#4c1d95', 2026: '#1e1b4b' };
const btCol = (a) => BT_COL[a] || '#64748b';
const btLab = (a) => +a <= 2016 ? 'avant 2017' : String(a);
(function () {
  const st = document.createElement('style');
  st.textContent = `.bt-panel { background: #fff; border-radius: 12px; box-shadow: var(--shadow); padding: 10px 12px 8px; width: 270px; font-size: 13px; display: none; max-height: calc(100vh - 120px); overflow: auto; }
    .bt-panel.open { display: block; } .bt-head { display: flex; justify-content: space-between; align-items: center; font-weight: 800; margin-bottom: 6px; }
    .bt-head button { border: 0; background: none; font-size: 16px; cursor: pointer; }
    .bt-years { display: flex; flex-wrap: wrap; gap: 4px; } .bt-y { border: 1.5px solid #cbd5e1; background: #fff; border-radius: 999px; padding: 3px 8px; font-size: 12px; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; }
    .bt-y i { width: 10px; height: 10px; border-radius: 3px; display: inline-block; } .bt-y.on { background: #0f172a; color: #fff; border-color: #0f172a; }
    .bt-y small { font-weight: 500; opacity: .75; } .bt-chart { margin-top: 8px; } .bt-chart svg { width: 100%; height: auto; }
    .bt-tab { width: 100%; border-collapse: collapse; margin-top: 6px; font-size: 12px; } .bt-tab td { padding: 2px 4px; border-bottom: 1px solid #f1f5f9; } .bt-tab td:last-child { text-align: right; font-weight: 700; }
    .bt-src { display: flex; gap: 4px; margin-bottom: 7px; } .bt-src button { flex: 1; border: 1.5px solid #cbd5e1; background: #fff; border-radius: 8px; padding: 4px; font-weight: 700; font-size: 12px; cursor: pointer; } .bt-src button.on { background: #0f172a; color: #fff; border-color: #0f172a; }
    .bt-zone { width: 100%; margin-top: 6px; padding: 4px; border-radius: 6px; border: 1px solid #cbd5e1; font-size: 12.5px; }
    .sat-tiles { image-rendering: pixelated; }
    .bt-note { color: #64748b; font-size: 11px; margin-top: 6px; line-height: 1.35; }
    @media (max-width: 768px) { .bt-panel { width: 240px; margin-top: 52px !important; } }`;
  document.head.appendChild(st);
})();
BT.ctl = L.control({ position: 'topleft' });
BT.ctl.onAdd = () => { const d = L.DomUtil.create('div', 'bt-panel'); d.id = 'bt-panel'; L.DomEvent.disableClickPropagation(d); L.DomEvent.disableScrollPropagation(d); return d; };
BT.ctl.addTo(map);
async function btToggle(open) {
  const d = $('bt-panel'); BT.open = open === undefined ? !d.classList.contains('open') : open;
  d.classList.toggle('open', BT.open);
  $('fab-bati') && $('fab-bati').classList.toggle('active', BT.open);
  if (!BT.open) { if (BT.layer) map.removeLayer(BT.layer); if (map.hasLayer(BSAT.group)) map.removeLayer(BSAT.group); return; }
  if (!BT.stats) { d.innerHTML = '<div class="bt-head">🏗️ Constructions par année</div>⏳ Chargement…';
    try { BT.stats = await (await fetch(`${API_BASE}/api/bati/annees`)).json(); } catch (e) { BT.stats = { available: false, message: 'Serveur injoignable.' }; } }
  // nothing imported in Supabase: the satellite mode works alone, nothing to install or store
  if (!BT.src) BT.src = BT.stats && BT.stats.available ? 'bat' : 'sat';
  btShow();
}
function btShow() {
  if (BT.src === 'sat') { if (BT.layer) map.removeLayer(BT.layer); satPanel(); satLayers(); if (!BSAT.stats && !BSAT.busy) satStats(); return; }
  if (map.hasLayer(BSAT.group)) map.removeLayer(BSAT.group);
  btPanel(); btLoad();
}
function btSrc(v) { BT.src = v; btShow(); }
const btSrcBar = () => BT.stats && BT.stats.available ? `<div class="bt-src"><button class="${BT.src === 'sat' ? 'on' : ''}" onclick="btSrc('sat')">🛰️ Satellite</button><button class="${BT.src === 'bat' ? 'on' : ''}" onclick="btSrc('bat')">🏠 Bâtiments</button></div>` : '';
function btPanel() {
  const d = $('bt-panel'), S = BT.stats || {};
  if (!S.available) { d.innerHTML = `<div class="bt-head">🏗️ Constructions par année<button onclick="btToggle(false)">✕</button></div><div class="bt-note">${esc(S.message || S.error || 'Données indisponibles.')}</div>`; return; }
  const Y = S.years || [], perm = Object.fromEntries((S.with_permit || []).map(x => [x.annee, x.n]));
  const news = Y.filter(y => y.annee > 2016), max = Math.max(1, ...news.map(y => y.n));
  const W = 250, H = 120, bw = news.length ? (W - 20) / news.length : 20;
  const chart = news.length ? `<svg viewBox="0 0 ${W} ${H + 26}">${news.map((y, i) => { const h = Math.round((H - 14) * y.n / max), x = 10 + i * bw;
      return `<g style="cursor:pointer" onclick="btSet(${y.annee})"><rect x="${x + 3}" y="${H - h}" width="${bw - 6}" height="${h}" rx="3" fill="${btCol(y.annee)}" ${BT.year == y.annee ? 'stroke="#0f172a" stroke-width="2"' : ''}><title>${y.annee} : ${y.n.toLocaleString('fr-FR')} nouveaux bâtiments</title></rect>
        <text x="${x + bw / 2}" y="${H - h - 3}" font-size="9" text-anchor="middle" fill="#334155">${y.n >= 1000 ? (y.n / 1000).toFixed(1) + 'k' : y.n}</text>
        <text x="${x + bw / 2}" y="${H + 12}" font-size="9.5" text-anchor="middle" fill="#475569">${y.annee}</text></g>`; }).join('')}
      <text x="${W / 2}" y="${H + 24}" font-size="9" text-anchor="middle" fill="#94a3b8">nouveaux bâtiments par année (cliquez une barre)</text></svg>` : '';
  const sel = BT.year === 'all' ? null : +BT.year;
  const arr = (S.by_arrondissement || []).filter(r => sel ? r.annee === sel : r.annee > 2016).reduce((o, r) => { o[r.arrondissement] = (o[r.arrondissement] || 0) + r.n; return o; }, {});
  const arrRows = Object.entries(arr).sort((a, b) => b[1] - a[1]);
  const tot = sel ? (Y.find(y => y.annee === sel) || {}).n || 0 : news.reduce((t, y) => t + y.n, 0);
  d.innerHTML = `<div class="bt-head">🏗️ Constructions par année<button title="Fermer" onclick="btToggle(false)">✕</button></div>${btSrcBar()}
    <div class="bt-years"><button class="bt-y ${BT.year === 'all' ? 'on' : ''}" onclick="btSet('all')">Toutes</button>${Y.map(y => `<button class="bt-y ${BT.year == y.annee ? 'on' : ''}" onclick="btSet(${y.annee})"><i style="background:${btCol(y.annee)}"></i>${btLab(y.annee)}</button>`).join('')}</div>
    <label style="display:flex;gap:6px;align-items:center;margin-top:7px;font-size:12.5px"><input type="checkbox" ${BT.nop ? 'checked' : ''} onchange="BT.nop=this.checked;btLoad()"> Seulement les bâtiments <b>sans permis</b></label>
    <div style="margin-top:6px"><b>${tot.toLocaleString('fr-FR')}</b> ${sel ? (sel <= 2016 ? 'bâtiments déjà présents en 2016' : `nouveaux bâtiments en ${sel}`) : 'nouveaux bâtiments de 2017 à ' + (news.length ? news[news.length - 1].annee : '…')}${sel && perm[sel] !== undefined ? ` · <span style="color:#15803d">${perm[sel]} avec permis</span>` : ''}</div>
    <div class="bt-chart">${chart}</div>
    ${arrRows.length ? `<table class="bt-tab">${arrRows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${v.toLocaleString('fr-FR')}</td></tr>`).join('')}</table>` : ''}
    <div class="bt-note" id="bt-msg"></div>
    <div class="bt-note">Année d'apparition estimée d'après les images satellite (Google Open Buildings, 2016-2023, précision ≈ 4 m) : « avant 2017 » = bâtiments déjà là en 2016. Les très petites constructions peuvent manquer.</div>`;
}
function btSet(y) { BT.year = y; btShow(); }
async function btLoad() {
  if (!BT.open || !BT.stats || !BT.stats.available) return;
  const b = map.getBounds(), z = map.getZoom();
  if (z < 13) { if (BT.layer) BT.layer.clearLayers(); setHTML('bt-msg', '🔍 Zoomez sur un quartier pour voir les bâtiments.'); return; }
  const q = `minLng=${b.getWest()}&minLat=${b.getSouth()}&maxLng=${b.getEast()}&maxLat=${b.getNorth()}&z=${z}&annee=${BT.year}${BT.nop ? '&sans_permis=1' : ''}`;
  if (BT.req) BT.req.abort(); BT.req = new AbortController();
  setHTML('bt-msg', '⏳ Chargement des bâtiments…');
  try {
    const j = await (await fetch(`${API_BASE}/api/bati/bbox?${q}`, { signal: BT.req.signal })).json();
    if (j.error) throw new Error(j.error);
    if (!BT.layer) BT.layer = L.geoJSON(null, {
      style: (f) => ({ color: f.properties.p === false && BT.nop ? '#0f172a' : btCol(f.properties.a), weight: 1, fillColor: btCol(f.properties.a), fillOpacity: .75 }),
      // light table (one point per building): close up, a disc of the building's floor area; further, a dot
      pointToLayer: (f, ll) => map.getZoom() >= 16 && f.properties.s
        ? L.circle(ll, { radius: Math.max(2.5, Math.sqrt(f.properties.s / Math.PI)), weight: 1, color: '#0f172a', opacity: .35, fillColor: btCol(f.properties.a), fillOpacity: .85 })
        : L.circleMarker(ll, { radius: map.getZoom() >= 15 ? 4 : 3, weight: 0, fillColor: btCol(f.properties.a), fillOpacity: .9 }),
      onEachFeature: (f, l) => { const p = f.properties;
        l.bindPopup(`<b>🏗️ Bâtiment ${+p.a <= 2016 ? 'déjà présent en 2016' : 'apparu en ' + p.a}</b>${p.h ? `<br>Hauteur ≈ ${p.h} m` : ''}${p.s ? `<br>Surface au sol ≈ ${p.s} m²` : ''}<br>${p.p === true ? '<span style="color:#15803d">✔ Sur une parcelle avec permis</span>' : p.p === false ? '<span style="color:#b91c1c">✖ Aucun permis connu à cet endroit</span>' : ''}`); } });
    BT.layer.clearLayers(); BT.layer.addData(j); if (!map.hasLayer(BT.layer)) BT.layer.addTo(map);
    setHTML('bt-msg', `${j.features.length.toLocaleString('fr-FR')} bâtiment(s) dans la vue${j.truncated ? ' (les plus récents ; zoomez pour tout voir)' : ''}.`);
  } catch (e) { if (e.name !== 'AbortError') setHTML('bt-msg', '❌ ' + esc(e.message)); }
}
map.on('moveend', () => { if (BT.open && BT.src === 'bat') btLoad(); });
(function () {
  const menu = document.querySelector('.tools-menu');
  if (!menu || $('fab-bati')) return;
  const b = document.createElement('button'); b.id = 'fab-bati'; b.type = 'button'; b.innerHTML = '<span>🏗️</span>Constructions par année';
  b.addEventListener('click', () => { document.querySelector('.fabs').classList.remove('open'); btToggle(); });
  menu.insertBefore(b, menu.querySelector('[data-print]'));
})();

// ---------------------------------------------------------------------
// 🛰️ SATELLITE MODE (nothing to install, nothing stored in Supabase):
// built-up land of every year 2017-2023, 10 m, from the Esri / Impact Observatory land cover maps
// (Sentinel-2), read live from Microsoft Planetary Computer, free, no key.
// Every year is drawn in its colour, the oldest on top: each spot keeps the colour of the FIRST year
// it was built. One year chosen: that year in colour, the land already built the year before in grey,
// so only what is new that year stays coloured.
// ---------------------------------------------------------------------
const BSAT = { group: L.layerGroup(), sid: {}, years: [2017, 2018, 2019, 2020, 2021, 2022, 2023], stats: null, busy: false, zone: 'view', err: '' };
const SAT_COL = 'io-lulc-annual-v02';
const hexRGB = (h) => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
async function satSearch(y) {
  if (BSAT.sid[y]) return BSAT.sid[y];
  const c = map.getCenter();
  const r = await fetch(`${PC}/data/v1/mosaic/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
    collections: [SAT_COL], bbox: [c.lng - 1, c.lat - 1, c.lng + 1, c.lat + 1], datetime: `${y}-01-01T00:00:00Z/${y}-12-31T23:59:59Z` }) });
  if (!r.ok) throw new Error('service satellite indisponible (' + r.status + ')');
  return (BSAT.sid[y] = (await r.json()).searchid);
}
function satTile(sid, hex, op) {
  const cm = encodeURIComponent(JSON.stringify({ 7: hexRGB(hex).concat(255) }));   // only class 7 "built area"; all the rest transparent
  return L.tileLayer(`${PC}/data/v1/mosaic/tiles/${sid}/WebMercatorQuad/{z}/{x}/{y}@1x?collection=${SAT_COL}&assets=data&nodata=0&format=png&colormap=${cm}`,
    { maxZoom: 22, maxNativeZoom: 15, minZoom: 9, opacity: op, className: 'sat-tiles', attribution: 'Bâti par année : Esri / Impact Observatory 10 m LULC (Sentinel-2) via Microsoft Planetary Computer' });
}
async function satLayers() {
  BSAT.group.clearLayers(); if (!map.hasLayer(BSAT.group)) BSAT.group.addTo(map);
  try {
    const sel = BT.year === 'all' ? null : +BT.year;
    if (sel && sel > 2017) {
      satTile(await satSearch(sel), btCol(sel), .85).addTo(BSAT.group);
      satTile(await satSearch(sel - 1), '#9ca3af', 1).addTo(BSAT.group);       // already built the year before: grey, on top
    } else if (sel === 2017) {
      satTile(await satSearch(2017), '#9ca3af', .85).addTo(BSAT.group);
    } else {
      const ids = await Promise.all(BSAT.years.map(satSearch));
      for (let i = BSAT.years.length - 1; i >= 0; i--) satTile(ids[i], i === 0 ? '#9ca3af' : btCol(BSAT.years[i]), .85).addTo(BSAT.group);
    }
  } catch (e) { BSAT.err = '❌ ' + e.message; satPanel(); }
}
// built area of the zone for each year: share of built pixels × area of the zone
async function satZoneGeom() {
  if (BSAT.zone === 'view') { const b = map.getBounds(); const w = b.getWest(), s = b.getSouth(), e = b.getEast(), n = b.getNorth();
    return { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] }; }
  const gj = await loadDistricts(); const f = gj && gj.features.find(x => String(x.properties.__n) === BSAT.zone);
  if (!f) throw new Error('limite de Yaoundé ' + BSAT.zone + ' introuvable');
  return f.geometry;
}
function satBuilt(st) {
  const o = st && (st.properties ? st.properties.statistics : st);
  const s = o && Object.values(o)[0]; if (!s) return null;
  let counts = [], vals = [];
  if (Array.isArray(s.histogram) && s.histogram.length === 2) { counts = s.histogram[0]; vals = s.histogram[1]; }
  let built = 0, tot = 0;
  vals.forEach((v, i) => { v = Math.round(+v); if (v === 0 || v === 10) return; tot += +counts[i] || 0; if (v === 7) built += +counts[i] || 0; });
  return { built, tot };
}
async function satStats() {
  BSAT.busy = true; BSAT.err = ''; BSAT.stats = null; satPanel();
  try {
    const geom = await satZoneGeom(), km2 = areaKm2(geom), feat = { type: 'Feature', properties: {}, geometry: geom };
    const out = await Promise.all(BSAT.years.map(async y => {
      const r = await fetch(`${PC}/stac/v1/search`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        collections: [SAT_COL], intersects: geom, datetime: `${y}-01-01T00:00:00Z/${y}-12-31T23:59:59Z`, limit: 10 }) });
      const items = ((await r.json()).features || []);
      let built = 0, tot = 0;
      for (const it of items) {
        const q = await fetch(`${PC}/data/v1/item/statistics?collection=${SAT_COL}&item=${encodeURIComponent(it.id)}&assets=data&categorical=true&nodata=0`,
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(feat) });
        if (!q.ok) continue;
        const b = satBuilt(await q.json()); if (b) { built += b.built; tot += b.tot; }
      }
      return { y, ha: tot ? built / tot * km2 * 100 : null };
    }));
    if (!out.some(x => x.ha !== null)) throw new Error('calcul impossible pour cette zone');
    BSAT.stats = out; BSAT.km2 = km2;
  } catch (e) { BSAT.err = '❌ ' + e.message; }
  BSAT.busy = false; satPanel();
}
function satZone(v) { BSAT.zone = v; satStats(); }
function satPanel() {
  const d = $('bt-panel'); if (!d || BT.src !== 'sat') return;
  const sel = BT.year === 'all' ? null : +BT.year, S = BSAT.stats;
  const nw = S ? S.map((x, i) => ({ y: x.y, ha: x.ha, add: i && x.ha !== null && S[i - 1].ha !== null ? x.ha - S[i - 1].ha : null })) : [];
  const bars = nw.filter(x => x.y > 2017), max = Math.max(0.1, ...bars.map(x => Math.max(0, x.add || 0)));
  const W = 250, H = 110, bw = bars.length ? (W - 20) / bars.length : 20;
  const chart = bars.length ? `<svg viewBox="0 0 ${W} ${H + 26}">${bars.map((x, i) => { const v = Math.max(0, x.add || 0), h = Math.round((H - 14) * v / max), X = 10 + i * bw;
      return `<g style="cursor:pointer" onclick="btSet(${x.y})"><rect x="${X + 3}" y="${H - h}" width="${bw - 6}" height="${Math.max(h, 1)}" rx="3" fill="${btCol(x.y)}" ${sel === x.y ? 'stroke="#0f172a" stroke-width="2"' : ''}><title>${x.y} : +${v.toFixed(1)} ha de nouveau bâti</title></rect>
        <text x="${X + bw / 2}" y="${H - h - 3}" font-size="9" text-anchor="middle" fill="#334155">${x.add === null ? '' : (x.add >= 0 ? '+' : '') + x.add.toFixed(0)}</text>
        <text x="${X + bw / 2}" y="${H + 12}" font-size="9.5" text-anchor="middle" fill="#475569">${x.y}</text></g>`; }).join('')}
      <text x="${W / 2}" y="${H + 24}" font-size="9" text-anchor="middle" fill="#94a3b8">nouveau bâti par année, en hectares (cliquez une barre)</text></svg>` : '';
  const last = nw.length ? nw[nw.length - 1] : null, first = nw.length ? nw[0] : null;
  const pick = sel && nw.find(x => x.y === sel);
  d.innerHTML = `<div class="bt-head">🏗️ Constructions par année<button title="Fermer" onclick="btToggle(false)">✕</button></div>${btSrcBar()}
    <div class="bt-years"><button class="bt-y ${BT.year === 'all' ? 'on' : ''}" onclick="btSet('all')">Toutes</button>${BSAT.years.map(y => `<button class="bt-y ${sel === y ? 'on' : ''}" onclick="btSet(${y})"><i style="background:${y === 2017 ? '#9ca3af' : btCol(y)}"></i>${y === 2017 ? 'avant 2018' : y}</button>`).join('')}</div>
    <select class="bt-zone" onchange="satZone(this.value)"><option value="view"${BSAT.zone === 'view' ? ' selected' : ''}>📐 Analyse : zone visible à l'écran</option>${[1, 2, 3, 4, 5, 6, 7].map(n => `<option value="${n}"${BSAT.zone === String(n) ? ' selected' : ''}>📐 Analyse : Yaoundé ${n}</option>`).join('')}</select>
    ${BSAT.zone === 'view' ? `<button class="bt-y" style="margin-top:5px" onclick="satStats()">🔄 Recalculer pour la vue actuelle</button>` : ''}
    ${BSAT.err ? `<div class="bt-note" style="color:#b91c1c">${esc(BSAT.err)}</div>` : ''}
    ${BSAT.busy ? '<div class="bt-note">⏳ Calcul des surfaces bâties (2017 → 2023)…</div>' : ''}
    ${S && first && last && first.ha !== null && last.ha !== null ? `<div style="margin-top:6px">Bâti : <b>${first.ha.toFixed(0)} ha</b> en 2017 → <b>${last.ha.toFixed(0)} ha</b> en 2023 (<b>+${(last.ha - first.ha).toFixed(0)} ha</b>, ${first.ha ? '+' + Math.round((last.ha / first.ha - 1) * 100) + ' %' : ''}) sur ${BSAT.km2.toFixed(1)} km²${pick && pick.add !== null ? `<br>${sel} : <b>${pick.add >= 0 ? '+' : ''}${pick.add.toFixed(1)} ha</b> de nouveau bâti` : ''}</div>` : ''}
    <div class="bt-chart">${chart}</div>
    <div class="bt-note">${sel && sel > 2017 ? `En couleur : terrain bâti nouveau en ${sel}. En gris : déjà bâti en ${sel - 1}.` : sel === 2017 ? 'En gris : terrain déjà bâti en 2017.' : 'Chaque couleur = année où le terrain est devenu bâti ; gris = déjà bâti en 2017.'}</div>
    <div class="bt-note">Source : cartes annuelles d'occupation du sol Esri / Impact Observatory (Sentinel-2, pixels de 10 m, 2017-2023), lues en direct : rien à installer ni à stocker. On voit les zones bâties, pas chaque maison ; une petite baisse d'une année à l'autre vient des erreurs de classification.</div>`;
}

// =====================================================================
// 🔗 SHARE THIS VIEW · 📍 LOCATION PLAN (WhatsApp, print) · 📏 MEASURE · 📣 CITIZEN REPORTS
// =====================================================================
const TL = { mode: null, layer: L.layerGroup().addTo(map), pts: [], kind: 'line', loc: null, sig: { list: [], layer: null, filter: 'nouveau', types: null, at: null, open: false } };
const SIG_COL = { nouveau: '#dc2626', en_cours: '#f59e0b', traite: '#16a34a', rejete: '#94a3b8' };
const SIG_LAB = { nouveau: 'Nouveau', en_cours: 'En cours', traite: 'Traité', rejete: 'Rejeté' };
const SIG_TYPES0 = ['Construction sans permis visible', 'Construction en zone à risque', 'Route ou caniveau dégradé', "Dépôt d'ordures / insalubrité", 'Idée de projet', 'Avis / suggestion', 'Autre'];
(function () {
  const st = document.createElement('style');
  st.textContent = `#tl-panel { position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%); z-index: 1200; background: #fff; border-radius: 14px; box-shadow: 0 10px 30px rgba(15,23,42,.25);
      width: min(420px, calc(100vw - 20px)); max-height: calc(100vh - 140px); overflow: auto; padding: 12px 14px; font-size: 13.5px; display: none; }
    #tl-panel.open { display: block; } .tl-head { display: flex; justify-content: space-between; align-items: center; font-weight: 800; font-size: 15px; margin-bottom: 8px; }
    .tl-head button { border: 0; background: none; font-size: 18px; cursor: pointer; }
    .tl-row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
    .tl-btn { border: 1.5px solid #cbd5e1; background: #fff; border-radius: 9px; padding: 7px 10px; font-weight: 700; font-size: 13px; cursor: pointer; display: inline-flex; gap: 5px; align-items: center; text-decoration: none; color: #0f172a; }
    .tl-btn.on, .tl-btn.dark { background: #0f172a; color: #fff; border-color: #0f172a; } .tl-btn.wa { background: #16a34a; border-color: #16a34a; color: #fff; }
    .tl-btn:disabled { opacity: .5; cursor: default; }
    .tl-in { width: 100%; box-sizing: border-box; border: 1px solid #cbd5e1; border-radius: 8px; padding: 7px 9px; font: inherit; margin-top: 6px; }
    .tl-note { color: #64748b; font-size: 12px; margin-top: 6px; line-height: 1.4; } .tl-big { font-size: 20px; font-weight: 800; margin-top: 4px; }
    .tl-lab { font-weight: 700; margin-top: 8px; display: block; } .tl-ok { color: #15803d; font-weight: 700; } .tl-err { color: #b91c1c; font-weight: 700; }
    .tl-list { margin-top: 8px; max-height: 240px; overflow: auto; } .tl-item { padding: 6px 4px; border-bottom: 1px solid #f1f5f9; cursor: pointer; display: flex; gap: 8px; }
    .tl-item:hover { background: #f8fafc; } .tl-dot { width: 10px; height: 10px; border-radius: 50%; flex: none; margin-top: 4px; }
    .tl-pop img { max-width: 230px; border-radius: 8px; margin-top: 6px; display: block; } .tl-pop select, .tl-pop textarea { width: 100%; box-sizing: border-box; margin-top: 4px; font: inherit; }
    .tl-lbl { background: #0f172a; color: #fff; border: 0; border-radius: 6px; font-weight: 700; padding: 2px 6px; box-shadow: none; }
    .tl-lbl::before { display: none; }
    @media (max-width: 640px) { #tl-panel { bottom: 8px; } }`;
  document.head.appendChild(st);
  const d = document.createElement('div'); d.id = 'tl-panel'; document.body.appendChild(d);
  L.DomEvent.disableClickPropagation(d); L.DomEvent.disableScrollPropagation(d);
})();
const tlBase = () => location.origin + location.pathname;
function tlShow(html) { const d = $('tl-panel'); d.innerHTML = html; d.classList.add('open'); }
function tlClose() {
  TL.mode = null; TL.pts = []; TL.layer.clearLayers(); map.off('click', tlClick);
  map.getContainer().style.cursor = ''; $('tl-panel').classList.remove('open');
}
function tlStart(mode) {
  tlClose(); TL.mode = mode; map.on('click', tlClick); map.getContainer().style.cursor = 'crosshair';
}
function tlClick(e) {
  setTimeout(() => map.closePopup(), 0);     // the click must not open the popup of the parcel underneath
  if (TL.mode === 'measure') { TL.pts.push(e.latlng); measRender(); }
  else if (TL.mode === 'loc') locSet(e.latlng);
  else if (TL.mode === 'sig') sigSet(e.latlng);
}
async function tlCopy(txt, btn) {
  try { await navigator.clipboard.writeText(txt); }
  catch (e) { const t = document.createElement('textarea'); t.value = txt; document.body.appendChild(t); t.select(); try { document.execCommand('copy'); } catch (er) {} t.remove(); }
  if (btn) { const o = btn.innerHTML; btn.innerHTML = '✅ Copié'; setTimeout(() => { btn.innerHTML = o; }, 1600); }
}
const waLink = (msg) => 'https://wa.me/?text=' + encodeURIComponent(msg);
// « my position »: several readings for up to 8 s, the most precise one is kept (the first one is often rough)
function tlHere(cb) {
  if (!navigator.geolocation) { alertNote('GPS indisponible sur cet appareil.'); return; }
  let best = null, done = false, id = null;
  const finish = () => { if (done) return; done = true; if (id !== null) navigator.geolocation.clearWatch(id);
    if (best) cb(L.latLng(best.latitude, best.longitude)); else alertNote('Position introuvable : autorisez la localisation ou cliquez sur la carte.'); };
  alertNote('⏳ Recherche de votre position…');
  id = navigator.geolocation.watchPosition(p => {
    if (!best || p.coords.accuracy < best.accuracy) best = p.coords;
    if (best.accuracy <= 15) finish();                     // precise enough: no need to wait
  }, (e) => { if (!best) { done = true; if (id !== null) navigator.geolocation.clearWatch(id); alertNote(e.code === 1 ? 'Localisation refusée : autorisez-la dans le navigateur, ou cliquez sur la carte.' : 'Position introuvable : cliquez sur la carte.'); } },
  { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 });
  setTimeout(finish, 8000);
}
function alertNote(m) { const n = $('tl-msg'); if (n) n.innerHTML = `<span class="tl-err">${esc(m)}</span>`; }
const fmtLen = (m) => m >= 1000 ? (m / 1000).toFixed(2).replace('.', ',') + ' km' : Math.round(m) + ' m';
const fmtArea = (a) => a >= 10000 ? (a / 10000).toFixed(2).replace('.', ',') + ' ha' : Math.round(a).toLocaleString('fr-FR') + ' m²';

// ---------------- 🔗 SHARE THIS VIEW ----------------
function shareView() {
  tlClose();
  const c = map.getCenter(), url = `${tlBase()}?v=${c.lat.toFixed(5)},${c.lng.toFixed(5)},${map.getZoom()}`;
  tlShow(`<div class="tl-head">🔗 Partager cette vue<button onclick="tlClose()" title="Fermer">✕</button></div>
    <div class="tl-note" style="margin-top:0">Ce lien rouvre la carte exactement à cet endroit et à ce zoom.</div>
    <input class="tl-in" readonly value="${esc(url)}" onclick="this.select()">
    <div class="tl-row"><button class="tl-btn dark" onclick="tlCopy('${url}', this)">📋 Copier le lien</button>
      <a class="tl-btn wa" target="_blank" rel="noopener" href="${waLink('Voir sur la carte MBANI : ' + url)}">🟢 WhatsApp</a>
      ${navigator.share ? `<button class="tl-btn" onclick="navigator.share({ title: 'MBANI WebGIS', url: '${url}' }).catch(() => {})">📤 Autre…</button>` : ''}</div>`);
}

// ---------------- 📏 MEASURE ----------------
function measStart(kind) { tlStart('measure'); TL.kind = kind || 'line'; measRender(); }
function measKind(k) { TL.kind = k; measRender(); }
function measUndo() { TL.pts.pop(); measRender(); }
function measClear() { TL.pts = []; measRender(); }
function measRender() {
  TL.layer.clearLayers();
  const P = TL.pts, xy = P.map(p => toUTM(p.lng, p.lat));
  let len = 0; for (let i = 1; i < xy.length; i++) len += Math.hypot(xy[i][0] - xy[i - 1][0], xy[i][1] - xy[i - 1][1]);
  const area = TL.kind === 'area' && P.length >= 3 ? ringArea(P.map(p => [p.lng, p.lat])) : 0;
  const per = TL.kind === 'area' && P.length >= 3 ? len + Math.hypot(xy[0][0] - xy[xy.length - 1][0], xy[0][1] - xy[xy.length - 1][1]) : 0;
  if (P.length >= 2) (TL.kind === 'area' && P.length >= 3 ? L.polygon(P, { color: '#7c3aed', weight: 2.5, fillOpacity: .15 }) : L.polyline(P, { color: '#7c3aed', weight: 3, dashArray: '6 5' })).addTo(TL.layer);
  P.forEach((p, i) => L.circleMarker(p, { radius: 5, color: '#fff', weight: 2, fillColor: '#7c3aed', fillOpacity: 1 }).addTo(TL.layer));
  if (P.length >= 2) L.tooltip({ permanent: true, direction: 'right', offset: [8, 0], className: 'tl-lbl' }).setLatLng(P[P.length - 1]).setContent(TL.kind === 'area' && area ? fmtArea(area) : fmtLen(len)).addTo(TL.layer);
  const res = TL.kind === 'area'
    ? (P.length >= 3 ? `<div class="tl-big">${fmtArea(area)}</div><div class="tl-note" style="margin-top:0">Périmètre : <b>${fmtLen(per)}</b> · ${(area / 10000).toFixed(4).replace('.', ',')} ha · ${Math.round(area).toLocaleString('fr-FR')} m²</div>` : '<div class="tl-note">Cliquez au moins 3 points autour de la zone.</div>')
    : (P.length >= 2 ? `<div class="tl-big">${fmtLen(len)}</div><div class="tl-note" style="margin-top:0">${P.length - 1} segment(s) · dernier : ${fmtLen(Math.hypot(xy[xy.length - 1][0] - xy[xy.length - 2][0], xy[xy.length - 1][1] - xy[xy.length - 2][1]))}</div>` : '<div class="tl-note">Cliquez sur la carte : chaque clic ajoute un point.</div>');
  tlShow(`<div class="tl-head">📏 Mesurer<button onclick="tlClose()" title="Fermer">✕</button></div>
    <div class="tl-row" style="margin-top:0"><button class="tl-btn ${TL.kind === 'line' ? 'on' : ''}" onclick="measKind('line')">📏 Distance</button><button class="tl-btn ${TL.kind === 'area' ? 'on' : ''}" onclick="measKind('area')">⬛ Surface</button></div>
    ${res}
    <div class="tl-row"><button class="tl-btn" onclick="measUndo()" ${P.length ? '' : 'disabled'}>↶ Annuler le dernier point</button><button class="tl-btn" onclick="measClear()" ${P.length ? '' : 'disabled'}>🗑️ Effacer</button></div>
    <div class="tl-note">Calcul en UTM 32N (mètres), précis à l'échelle d'une parcelle ou d'un quartier.</div>`);
}

// ---------------- 📍 LOCATION PLAN ----------------
function locStart() {
  tlStart('loc'); TL.loc = { note: '', title: '', place: '' };
  tlShow(`<div class="tl-head">📍 Plan de localisation<button onclick="tlClose()" title="Fermer">✕</button></div>
    <div>👆 <b>Cliquez sur la carte</b> à l'endroit à indiquer (parcelle, chantier, maison…), ou :</div>
    <div class="tl-row"><button class="tl-btn" onclick="tlHere(locSet)">🎯 Ma position actuelle</button></div>
    <div id="tl-msg" class="tl-note"></div>`);
}
async function locSet(ll) {
  const L0 = TL.loc || (TL.loc = { note: '', title: '', place: '' });
  L0.ll = ll; TL.layer.clearLayers();
  const mk = L.marker(ll, { draggable: true, title: 'Déplacez le repère si besoin' }).addTo(TL.layer);
  mk.on('dragend', () => locSet(mk.getLatLng()));
  if (!map.getBounds().contains(ll)) map.setView(ll, Math.max(map.getZoom(), 17));
  locPanel();
  try {
    const j = await (await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=17&lat=${ll.lat}&lon=${ll.lng}`)).json();
    L0.place = (j.display_name || '').split(',').slice(0, 3).join(',').trim();
  } catch (e) { L0.place = ''; }
  if (TL.mode === 'loc') locPanel();
}
function locLink() {
  const o = TL.loc, p = o.ll;
  let u = `${tlBase()}?loc=${p.lat.toFixed(6)},${p.lng.toFixed(6)}`;
  if (o.title) u += '&n=' + encodeURIComponent(o.title.slice(0, 80));
  if (o.note) u += '&t=' + encodeURIComponent(o.note.slice(0, 200));
  return u;
}
const gmapsDir = (p) => `https://www.google.com/maps/dir/?api=1&destination=${p.lat.toFixed(6)},${p.lng.toFixed(6)}`;
function locMsg() {
  const o = TL.loc, p = o.ll;
  return `📍 ${o.title || 'Plan de localisation'}\n${o.note ? o.note + '\n' : ''}${o.place ? 'Secteur : ' + o.place + '\n' : ''}🗺️ Ouvrir le plan : ${locLink()}\n🧭 Itinéraire : ${gmapsDir(p)}\nGPS : ${p.lat.toFixed(6)}, ${p.lng.toFixed(6)}`;
}
function locInput() { const o = TL.loc; o.title = ($('loc-title') || {}).value || ''; o.note = ($('loc-note') || {}).value || ''; const a = $('loc-wa'); if (a) a.href = waLink(locMsg()); }
function locPanel() {
  const o = TL.loc, p = o.ll, u = toUTM(p.lng, p.lat);
  tlShow(`<div class="tl-head">📍 Plan de localisation<button onclick="tlClose()" title="Fermer">✕</button></div>
    <div class="tl-note" style="margin-top:0">${o.place ? '📌 ' + esc(o.place) + '<br>' : ''}GPS : <b>${p.lat.toFixed(6)}, ${p.lng.toFixed(6)}</b> · UTM 32N : ${Math.round(u[0])} E, ${Math.round(u[1])} N<br>Vous pouvez faire glisser le repère rouge ou recliquer sur la carte.</div>
    <label class="tl-lab">Titre</label><input id="loc-title" class="tl-in" maxlength="80" placeholder="Ex. : Chantier de M. X, parcelle de Nkomo" value="${esc(o.title)}" oninput="locInput()">
    <label class="tl-lab">Indications pour trouver le lieu</label><textarea id="loc-note" class="tl-in" rows="2" maxlength="200" placeholder="Ex. : portail bleu, derrière l'école publique, après la boutique" oninput="locInput()">${esc(o.note)}</textarea>
    <div class="tl-row"><a id="loc-wa" class="tl-btn wa" target="_blank" rel="noopener" href="${waLink(locMsg())}">🟢 Envoyer par WhatsApp</a>
      <button class="tl-btn dark" onclick="locInput();tlCopy(locLink(), this)">📋 Copier le lien</button>
      <button class="tl-btn" onclick="locInput();locPrint()">🖨️ Imprimer / PDF</button>
      <a class="tl-btn" target="_blank" rel="noopener" href="${gmapsDir(p)}">🧭 Itinéraire</a></div>
    <div class="tl-note">La personne qui reçoit le lien voit ce repère sur la carte MBANI, sans compte, avec un bouton pour s'y rendre depuis sa position.</div>`);
}
function locPrint() {
  const o = TL.loc, p = o.ll, u = toUTM(p.lng, p.lat), w = window.open('', '_blank');
  if (!w) { alertNote('Autorisez les fenêtres pop-up pour imprimer.'); return; }
  const today = new Date().toLocaleDateString('fr-FR');
  w.document.write(`<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><title>Plan de localisation</title>
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"><script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"><\/script>
<style>body{font-family:Arial,sans-serif;margin:18px;color:#0f172a} h1{font-size:20px;margin:0 0 2px} .sub{color:#475569;font-size:12px}
#m{width:100%;height:560px;border:1.5px solid #0f172a;margin-top:10px} table{border-collapse:collapse;margin-top:10px;font-size:13px;width:100%} td{padding:4px 6px;border:1px solid #cbd5e1;vertical-align:top} td:first-child{font-weight:bold;width:150px;background:#f8fafc}
.ft{margin-top:10px;font-size:11px;color:#64748b} @page{size:A4 portrait;margin:12mm} @media print{body{margin:0}}</style></head><body>
<h1>PLAN DE LOCALISATION${o.title ? ' — ' + esc(o.title) : ''}</h1><div class="sub">MBANI WebGIS · Ville de Yaoundé · édité le ${today}</div>
<div id="m"></div>
<table><tr><td>Indications</td><td>${esc(o.note) || '—'}</td></tr><tr><td>Secteur</td><td>${esc(o.place) || '—'}</td></tr>
<tr><td>Coordonnées GPS</td><td>${p.lat.toFixed(6)}, ${p.lng.toFixed(6)} (WGS 84)</td></tr><tr><td>UTM zone 32N</td><td>X = ${u[0].toFixed(1)} m · Y = ${u[1].toFixed(1)} m</td></tr>
<tr><td>Lien de la carte</td><td style="word-break:break-all">${esc(locLink())}</td></tr></table>
<div class="ft">Fond de carte © contributeurs OpenStreetMap. Le repère rouge indique le lieu ; la flèche en haut à droite indique le nord.</div>
<script>
var m=L.map('m',{zoomControl:false,attributionControl:true}).setView([${p.lat},${p.lng}],17);
var t=L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'© OpenStreetMap'}).addTo(m);
L.circleMarker([${p.lat},${p.lng}],{radius:14,color:'#fff',weight:3,fillColor:'#dc2626',fillOpacity:1}).addTo(m);
L.circle([${p.lat},${p.lng}],{radius:60,color:'#dc2626',weight:2,fill:false,dashArray:'5 5'}).addTo(m);
L.control.scale({imperial:false,position:'bottomleft'}).addTo(m);
var n=L.control({position:'topright'});n.onAdd=function(){var d=L.DomUtil.create('div');d.innerHTML='<div style="background:#fff;border:1px solid #0f172a;border-radius:6px;padding:3px 7px;font:bold 14px Arial;text-align:center">▲<br>N</div>';return d;};n.addTo(m);
var done=false;function go(){if(done)return;done=true;setTimeout(function(){window.print();},400);}
t.on('load',go);setTimeout(go,4000);
<\/script></body></html>`);
  w.document.close();
}
// a location plan received by link: red marker, the note, and "go there"
function locReceived(lat, lng, title, note) {
  const p = L.latLng(lat, lng), mk = L.marker(p).addTo(map);
  mk.bindPopup(`<div style="min-width:200px"><b>📍 ${esc(title || 'Lieu indiqué')}</b>${note ? `<div style="margin-top:4px">${esc(note)}</div>` : ''}
    <div class="tl-note">GPS : ${p.lat.toFixed(6)}, ${p.lng.toFixed(6)}</div>
    <div class="tl-row"><button class="tl-btn wa" onclick="map.closePopup();startNav(${JSON.stringify(String(title || 'Lieu indiqué')).replace(/"/g, '&quot;')}, [${p.lat}, ${p.lng}])">🧭 M'y rendre (GPS)</button>
    <button class="tl-btn" onclick="map.setView([${p.lat},${p.lng}], 18)">🔍 Zoomer</button></div></div>`, { maxWidth: 280 });
  map.setView(p, 17); setTimeout(() => mk.openPopup(), 400);
}

// ---------------- 📣 CITIZEN REPORTS ----------------
async function sigTypes() {
  if (TL.sig.types) return TL.sig.types;
  try { const j = await (await fetch(`${API_BASE}/api/signalements/types`)).json(); TL.sig.types = j.types && j.types.length ? j.types : SIG_TYPES0; }
  catch (e) { TL.sig.types = SIG_TYPES0; }
  return TL.sig.types;
}
function sigStart(type) {
  tlStart('sig'); TL.sig.at = null; TL.sig.form = { type: type || '', description: '', contact: '', photo: null };
  sigTypes();
  tlShow(`<div class="tl-head">📣 Signaler un problème · donner un avis<button onclick="tlClose()" title="Fermer">✕</button></div>
    <div>👆 <b>Cliquez sur la carte</b> à l'endroit concerné, ou :</div>
    <div class="tl-row"><button class="tl-btn" onclick="tlHere(sigSet)">🎯 Je suis sur place (ma position)</button></div>
    <div id="tl-msg" class="tl-note">Exemples : construction sans panneau de permis, chantier en zone inondable, route ou caniveau dégradé, idée de projet pour le quartier.</div>`);
}
async function sigSet(ll) {
  TL.sig.at = ll; TL.layer.clearLayers();
  const mk = L.marker(ll, { draggable: true }).addTo(TL.layer); mk.on('dragend', () => { TL.sig.at = mk.getLatLng(); });
  if (!map.getBounds().contains(ll)) map.setView(ll, Math.max(map.getZoom(), 17));
  const types = await sigTypes(), f = TL.sig.form;
  tlShow(`<div class="tl-head">📣 Signalement<button onclick="tlClose()" title="Fermer">✕</button></div>
    <div class="tl-note" style="margin-top:0">📍 ${ll.lat.toFixed(6)}, ${ll.lng.toFixed(6)} · <span>faites glisser le repère pour corriger</span></div>
    <label class="tl-lab">Type</label><select id="sig-type" class="tl-in"><option value="">— choisir —</option>${types.map(t => `<option value="${esc(t)}"${t === f.type ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select>
    <label class="tl-lab">Description</label><textarea id="sig-desc" class="tl-in" rows="3" maxlength="1500" placeholder="Décrivez ce que vous voyez (depuis quand, quoi exactement…)">${esc(f.description)}</textarea>
    <label class="tl-lab">Photo <small style="font-weight:400">facultatif</small></label><input id="sig-photo" class="tl-in" type="file" accept="image/*" capture="environment" onchange="sigPhoto(this)">
    <div id="sig-prev"></div>
    <label class="tl-lab">Téléphone ou e-mail <small style="font-weight:400">facultatif, vu seulement par les agents de la mairie</small></label><input id="sig-contact" class="tl-in" maxlength="80" value="${esc(f.contact)}">
    <div class="tl-row"><button id="sig-send" class="tl-btn dark" onclick="sigSend()">📨 Envoyer le signalement</button></div>
    <div id="tl-msg" class="tl-note">Votre signalement est transmis aux services de la mairie. Il n'est pas publié sur la carte publique.</div>`);
}
function sigPhoto(inp) {
  const file = inp.files && inp.files[0]; TL.sig.form.photo = null; setHTML('sig-prev', '');
  if (!file) return;
  const img = new Image(), url = URL.createObjectURL(file);
  img.onload = () => {
    let side = 1280, q = .72, data = '';
    for (let k = 0; k < 5; k++) {
      const s = Math.min(1, side / Math.max(img.width, img.height)), c = document.createElement('canvas');
      c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      data = c.toDataURL('image/jpeg', q);
      if (data.length < 650000) break;
      side *= .8; q -= .08;
    }
    URL.revokeObjectURL(url);
    TL.sig.form.photo = data;
    setHTML('sig-prev', `<img src="${data}" style="max-width:100%;max-height:150px;border-radius:8px;margin-top:6px">`);
  };
  img.onerror = () => { URL.revokeObjectURL(url); alertNote('Image illisible.'); };
  img.src = url;
}
async function sigSend() {
  const f = TL.sig.form, ll = TL.sig.at;
  f.type = $('sig-type').value; f.description = $('sig-desc').value.trim(); f.contact = $('sig-contact').value.trim();
  if (!f.type) return alertNote('Choisissez le type de signalement.');
  if (f.description.length < 5) return alertNote('Décrivez le problème en quelques mots.');
  const b = $('sig-send'); b.disabled = true; b.textContent = '⏳ Envoi…';
  try {
    const r = await fetch(`${API_BASE}/api/signalements`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: f.type, description: f.description, contact: f.contact || null, photo: f.photo, lng: ll.lng, lat: ll.lat }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('erreur ' + r.status));
    TL.layer.clearLayers(); map.off('click', tlClick); map.getContainer().style.cursor = ''; TL.mode = null;
    tlShow(`<div class="tl-head">📣 Merci !<button onclick="tlClose()" title="Fermer">✕</button></div>
      <div class="tl-ok">✅ Signalement n° ${j.id} envoyé.</div><div class="tl-note">Les services de la mairie vont l'examiner. Gardez ce numéro si vous les contactez.</div>
      <div class="tl-row"><button class="tl-btn" onclick="sigStart()">➕ Faire un autre signalement</button></div>`);
    if (TL.sig.open) sigLoad();
  } catch (e) { b.disabled = false; b.textContent = '📨 Envoyer le signalement'; alertNote('❌ ' + e.message); }
}
// staff: the reports received, on the map and in a list
async function sigToggle(open) {
  TL.sig.open = open === undefined ? !TL.sig.open : open;
  if (!TL.sig.open) { if (TL.sig.layer) map.removeLayer(TL.sig.layer); tlClose(); return; }
  tlClose(); await sigLoad();
}
async function sigLoad() {
  try {
    const r = await fetch(`${API_BASE}/api/signalements`); const j = await r.json();
    if (!r.ok) throw new Error(j.error || ('erreur ' + r.status));
    TL.sig.list = j;
  } catch (e) { tlShow(`<div class="tl-head">📥 Signalements reçus<button onclick="sigToggle(false)">✕</button></div><div class="tl-err">❌ ${esc(e.message)}</div>`); return; }
  if (!TL.sig.layer) TL.sig.layer = L.layerGroup();
  sigDraw(); if (!map.hasLayer(TL.sig.layer)) TL.sig.layer.addTo(map);
  sigList(); sigBadge();
}
function sigBadge() { const b = $('fab-sigs'); if (b) { const n = TL.sig.list.filter(x => x.statut === 'nouveau').length; b.innerHTML = `<span>📥</span>Signalements reçus${n ? ` <b style="background:#dc2626;color:#fff;border-radius:999px;padding:0 7px;font-size:12px">${n}</b>` : ''}`; } }
function sigDraw() {
  TL.sig.layer.clearLayers();
  TL.sig.list.filter(x => TL.sig.filter === 'all' || x.statut === TL.sig.filter).forEach(x => {
    const m = L.circleMarker([x.lat, x.lng], { radius: 8, color: '#fff', weight: 2, fillColor: SIG_COL[x.statut] || '#64748b', fillOpacity: .95 });
    m.bindPopup(() => sigPop(x), { maxWidth: 300 }); m.addTo(TL.sig.layer); x._m = m;
  });
}
function sigPop(x) {
  return `<div class="tl-pop"><b>📣 ${esc(x.type)}</b> <small>n° ${x.id}</small><div class="tl-note" style="margin-top:2px">${new Date(x.date_signal).toLocaleString('fr-FR')}</div>
    <div style="margin-top:5px;white-space:pre-wrap">${esc(x.description)}</div>
    ${x.contact ? `<div style="margin-top:5px">☎️ ${esc(x.contact)}</div>` : ''}
    ${x.a_photo ? `<div id="sigph-${x.id}"><button class="tl-btn" style="margin-top:6px" onclick="sigPhotoShow(${x.id})">🖼️ Voir la photo</button></div>` : ''}
    <label class="tl-lab">Statut</label><select id="sigst-${x.id}">${Object.keys(SIG_LAB).map(k => `<option value="${k}"${x.statut === k ? ' selected' : ''}>${SIG_LAB[k]}</option>`).join('')}</select>
    <label class="tl-lab">Note de l'agent</label><textarea id="signo-${x.id}" rows="2">${esc(x.note_agent || '')}</textarea>
    ${x.agent ? `<div class="tl-note">Dernière mise à jour : ${esc(x.agent)}${x.date_maj ? ', ' + new Date(x.date_maj).toLocaleDateString('fr-FR') : ''}</div>` : ''}
    <div class="tl-row"><button class="tl-btn dark" onclick="sigSave(${x.id})">💾 Enregistrer</button>
      <button class="tl-btn" onclick="map.closePopup();startNav('Signalement n° ${x.id}', [${x.lat}, ${x.lng}])">🧭 Y aller (GPS)</button>
      ${isAdmin() ? `<button class="tl-btn" onclick="sigDel(${x.id})">🗑️</button>` : ''}</div></div>`;
}
async function sigPhotoShow(id) {
  setHTML('sigph-' + id, '⏳');
  try { const j = await (await fetch(`${API_BASE}/api/signalements/${id}/photo`)).json(); setHTML('sigph-' + id, j.photo ? `<a href="${j.photo}" target="_blank"><img src="${j.photo}"></a>` : 'Pas de photo'); }
  catch (e) { setHTML('sigph-' + id, '❌'); }
}
async function sigSave(id) {
  try {
    const r = await fetch(`${API_BASE}/api/signalements/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ statut: $('sigst-' + id).value, note_agent: $('signo-' + id).value }) });
    const j = await r.json(); if (!r.ok) throw new Error(j.error || r.status);
    const x = TL.sig.list.find(s => s.id === id); Object.assign(x, j);
    map.closePopup(); sigDraw(); sigList(); sigBadge();
  } catch (e) { alert('Enregistrement impossible : ' + e.message); }
}
async function sigDel(id) {
  if (!confirm(`Supprimer définitivement le signalement n° ${id} ?`)) return;
  try { const r = await fetch(`${API_BASE}/api/signalements/${id}`, { method: 'DELETE' }); if (!r.ok) throw new Error((await r.json()).error);
    TL.sig.list = TL.sig.list.filter(s => s.id !== id); map.closePopup(); sigDraw(); sigList(); sigBadge(); }
  catch (e) { alert('Suppression impossible : ' + e.message); }
}
function sigFilter(f) { TL.sig.filter = f; sigDraw(); sigList(); }
function sigGo(id) { const x = TL.sig.list.find(s => s.id === id); if (!x) return; map.setView([x.lat, x.lng], 18); setTimeout(() => x._m && x._m.openPopup(), 350); }
function sigList() {
  const L2 = TL.sig.list, cnt = (k) => L2.filter(x => k === 'all' || x.statut === k).length;
  const rows = L2.filter(x => TL.sig.filter === 'all' || x.statut === TL.sig.filter).slice(0, 300);
  tlShow(`<div class="tl-head">📥 Signalements reçus<button onclick="sigToggle(false)" title="Fermer">✕</button></div>
    <div class="tl-row" style="margin-top:0">${['nouveau', 'en_cours', 'traite', 'rejete', 'all'].map(k => `<button class="tl-btn ${TL.sig.filter === k ? 'on' : ''}" onclick="sigFilter('${k}')">${k === 'all' ? 'Tous' : `<i class="tl-dot" style="background:${SIG_COL[k]};margin:0"></i>${SIG_LAB[k]}`} (${cnt(k)})</button>`).join('')}</div>
    <div class="tl-list">${rows.length ? rows.map(x => `<div class="tl-item" onclick="sigGo(${x.id})"><i class="tl-dot" style="background:${SIG_COL[x.statut]}"></i><div><b>${esc(x.type)}</b> <small>n° ${x.id} · ${new Date(x.date_signal).toLocaleDateString('fr-FR')}${x.a_photo ? ' · 🖼️' : ''}</small><div class="tl-note" style="margin-top:1px">${esc(String(x.description).slice(0, 90))}</div></div></div>`).join('') : '<div class="tl-note">Aucun signalement dans cette catégorie.</div>'}</div>
    <div class="tl-row"><button class="tl-btn" onclick="sigLoad()">🔄 Actualiser</button></div>`);
}

// ---------------- menu buttons ----------------
(function () {
  const menu = document.querySelector('.tools-menu'); if (!menu) return;
  const add = (id, html, fn, cls) => { if ($(id)) return; const b = document.createElement('button'); b.id = id; b.type = 'button'; b.innerHTML = html; if (cls) b.className = cls;
    b.addEventListener('click', () => { document.querySelector('.fabs').classList.remove('open'); fn(); }); menu.insertBefore(b, menu.querySelector('[data-print]')); };
  add('fab-share', '<span>🔗</span>Partager cette vue', shareView);
  add('fab-loc', '<span>📍</span>Plan de localisation (WhatsApp)', locStart);
  add('fab-meas', '<span>📏</span>Mesurer distance / surface', () => measStart('line'));
  add('fab-sig', '<span>📣</span>Signaler un problème / avis', () => sigStart());
  add('fab-sigs', '<span>📥</span>Signalements reçus', () => sigToggle(true), 'staff-only');
  if (isStaffUser()) setTimeout(() => { fetch(`${API_BASE}/api/signalements`).then(r => r.ok ? r.json() : []).then(j => { TL.sig.list = Array.isArray(j) ? j : []; sigBadge(); }).catch(() => {}); }, 4000);
})();
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && TL.mode) tlClose(); });

// ---------------- links received: ?v=lat,lng,zoom (shared view) · ?loc=lat,lng&n=title&t=note (location plan) ----------------
(function () {
  const q = new URLSearchParams(location.search), v = q.get('v'), loc = q.get('loc');
  if (!v && !loc) return;
  try { applicantChosen = true; setOpenMode('public'); } catch (e) {}
  showWelcome(false);
  let moved = false; map.once('dragstart', () => { moved = true; });
  const apply = () => {
    if (moved) return;
    if (v) { const [a, b, z] = v.split(',').map(Number); if (Number.isFinite(a) && Number.isFinite(b)) map.setView([a, b], Number.isFinite(z) ? Math.min(22, Math.max(3, z)) : 17); }
    if (loc) { const [a, b] = loc.split(',').map(Number); if (Number.isFinite(a) && Number.isFinite(b)) map.setView([a, b], 17); }
  };
  if (loc) { const [a, b] = loc.split(',').map(Number); if (Number.isFinite(a) && Number.isFinite(b)) locReceived(a, b, q.get('n') || '', q.get('t') || ''); }
  else apply();
  setTimeout(apply, 2500); setTimeout(apply, 6000);     // the map may refit to the permits once they are loaded
})();


// =====================================================================
// 📍 SEARCH « LIEUX » (its own tab, next to 🔎 Permis and 🧭 GPS): streets, quartiers, schools, markets…
// (OpenStreetMap / Nominatim) and coordinates (UTM 32N/33N/TM 12° E or latitude, longitude).
// A place found gets a marker with « 🧭 Guider (GPS) », « plan de localisation » and « signaler ».
// =====================================================================
// var (not const): setTab() runs at start-up, before this line, and calls gsHide()
var GS = { t: null, cache: new Map(), mk: null, area: null, last: '', sel: -1 };
(function () {
  const st = document.createElement('style');
  st.textContent = `#placeSearchBox { position: relative; }
    #gs-drop { position: absolute; left: 0; right: 0; top: 46px; z-index: 1300; background: #fff; border-radius: 12px; box-shadow: 0 12px 30px rgba(15,23,42,.22);
      max-height: min(60vh, 460px); overflow: auto; display: none; font-size: 13.5px; }
    #gs-drop.open { display: block; } .gs-h { padding: 7px 12px 3px; font-size: 11px; font-weight: 800; color: #64748b; text-transform: uppercase; letter-spacing: .04em; }
    .gs-i { padding: 7px 12px; cursor: pointer; display: flex; gap: 9px; align-items: flex-start; } .gs-i:hover, .gs-i.sel { background: #f1f5f9; }
    .gs-i b { font-weight: 700; } .gs-i small { color: #64748b; display: block; line-height: 1.3; } .gs-ic { width: 20px; text-align: center; flex: none; }
    .gs-none { padding: 8px 12px; color: #64748b; }`;
  document.head.appendChild(st);
  const box = $('placeSearchBox'), inp = $('place-search-input'); if (!box || !inp) return;
  const d = document.createElement('div'); d.id = 'gs-drop'; box.appendChild(d);
  on('place-go-btn', 'click', () => { const it = GS.items && GS.items[0]; if (it && GS.lastShown === inp.value.trim()) gsPick(it, true); else gsGuideText(inp.value.trim()); });
  inp.addEventListener('input', () => gsQueue(inp.value));
  inp.addEventListener('focus', () => { if (inp.value.trim().length >= 2) gsQueue(inp.value, 0); });
  inp.addEventListener('keydown', (e) => {
    const items = [...d.querySelectorAll('.gs-i')];
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { if (!items.length) return; e.preventDefault(); GS.sel = (GS.sel + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length; items.forEach((x, i) => x.classList.toggle('sel', i === GS.sel)); items[GS.sel].scrollIntoView({ block: 'nearest' }); }
    else if (e.key === 'Enter') { e.preventDefault(); if (GS.sel >= 0 && items[GS.sel]) items[GS.sel].click(); else if (items[0]) items[0].click(); else gsQueue(inp.value, 0); }
    else if (e.key === 'Escape') gsHide();
  });
  document.addEventListener('click', (e) => { if (!box.contains(e.target)) gsHide(); });
})();
function gsHide() { const d = $('gs-drop'); if (d) d.classList.remove('open'); if (GS) GS.sel = -1; }
function gsQueue(v, wait = 550) { clearTimeout(GS.t); const q = String(v || '').trim(); if (q.length < 2) { gsHide(); return; } gsRender(q, null); GS.t = setTimeout(() => gsPlaces(q), wait); }
// places: Nominatim inside Yaoundé first, then the rest of Cameroon (1 request per pause in the typing: the free service asks for it)
async function gsPlaces(q) {
  if (q.length < 3) { gsRender(q, []); return; }
  if (GS.cache.has(q)) { gsRender(q, GS.cache.get(q)); return; }
  GS.last = q; gsRender(q, 'busy');
  const base = 'https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&polygon_geojson=1&polygon_threshold=0.0003&accept-language=fr&countrycodes=cm&limit=8&q=';
  try {
    let j = await (await fetch(base + encodeURIComponent(q) + '&viewbox=11.33,4.06,11.66,3.70&bounded=1')).json();
    if (!j.length) j = await (await fetch(base + encodeURIComponent(q))).json();
    GS.cache.set(q, j);
    if (GS.last === q) gsRender(q, j);
  } catch (e) { if (GS.last === q) gsRender(q, 'err'); }
}
const GS_ICON = { highway: '🛣️', place: '🏘️', boundary: '🗺️', amenity: '📍', shop: '🛒', building: '🏢', leisure: '🌳', tourism: '🏛️', office: '🏢', railway: '🚉', aeroway: '✈️', natural: '⛰️', waterway: '💧', landuse: '🟩' };
function gsPlaceLabel(p) {
  const a = p.address || {}, name = p.name || String(p.display_name || '').split(',')[0];
  const where = [a.suburb || a.neighbourhood || a.quarter, a.city_district, a.city || a.town || a.village].filter(Boolean).filter((v, i, arr) => arr.indexOf(v) === i && v !== name).join(', ');
  return { name, where, kind: p.type ? String(p.type).replace(/_/g, ' ') : '' };
}
function gsRender(q, places) {
  const d = $('gs-drop'); if (!d) return;
  const ql = q.toLowerCase(), out = [];
  GS.items = [];
  // coordinates typed
  let c = null; try { c = readBorne(q); } catch (e) {}
  if (c) { GS.items.push({ k: 'xy', c }); out.push(`<div class="gs-h">Coordonnées</div><div class="gs-i" data-i="${GS.items.length - 1}"><span class="gs-ic">🎯</span><div><b>Aller au point</b><small>${c.ll[1].toFixed(6)}, ${c.ll[0].toFixed(6)} · UTM 32N ${Math.round(c.xy[0])} E, ${Math.round(c.xy[1])} N${c.sys !== '32N' ? ' (lu en ' + c.sys + ')' : ''}</small></div></div>`); }
  // places
  out.push('<div class="gs-h">Lieux · rues · quartiers</div>');
  if (places === null || places === 'busy') out.push(`<div class="gs-none">${q.length < 3 ? 'Tapez au moins 3 lettres…' : '⏳ Recherche des lieux…'}</div>`);
  else if (places === 'err') out.push('<div class="gs-none">Recherche des lieux indisponible (connexion Internet ?).</div>');
  else if (!places.length) out.push('<div class="gs-none">Aucun lieu trouvé. Essayez un autre nom ou ajoutez le quartier.</div>');
  else places.forEach(p => { const L1 = gsPlaceLabel(p); GS.items.push({ k: 'place', p }); out.push(`<div class="gs-i" data-i="${GS.items.length - 1}"><span class="gs-ic">${GS_ICON[p.category || p.class] || '📍'}</span><div><b>${esc(L1.name)}</b><small>${esc([L1.kind, L1.where].filter(Boolean).join(' · '))}</small></div></div>`); });
  d.innerHTML = out.join('');
  d.querySelectorAll('.gs-i').forEach(el => el.addEventListener('click', () => gsPick(GS.items[+el.dataset.i])));
  d.classList.add('open'); GS.sel = -1; GS.lastShown = q;
}
function gsClearMark() { if (GS.mk) { map.removeLayer(GS.mk); GS.mk = null; } if (GS.area) { map.removeLayer(GS.area); GS.area = null; } }
function gsPick(it, guide) {
  if (!it) return;
  gsHide(); const inp = $('place-search-input'); if (inp) inp.blur();
  gsClearMark();
  let ll, title, sub = '';
  if (it.k === 'xy') { ll = L.latLng(it.c.ll[1], it.c.ll[0]); title = 'Point recherché'; sub = `UTM 32N : ${Math.round(it.c.xy[0])} E, ${Math.round(it.c.xy[1])} N`; map.setView(ll, 18); }
  else {
    const p = it.p, L1 = gsPlaceLabel(p); ll = L.latLng(+p.lat, +p.lon); title = L1.name; sub = [L1.kind, L1.where].filter(Boolean).join(' · ');
    const gj = p.geojson;
    if (gj && /Polygon|LineString/.test(gj.type)) {
      GS.area = L.geoJSON(gj, { style: { color: '#e11d48', weight: /Line/.test(gj.type) ? 6 : 3, opacity: .85, fillColor: '#e11d48', fillOpacity: .06, dashArray: /Line/.test(gj.type) ? null : '7 5' }, interactive: false }).addTo(map);
      map.fitBounds(GS.area.getBounds(), { padding: [40, 40], maxZoom: 18 });
    } else if (p.boundingbox) { const b = p.boundingbox.map(Number); map.fitBounds([[b[0], b[2]], [b[1], b[3]]], { maxZoom: 18, padding: [40, 40] }); }
    else map.setView(ll, 17);
  }
  GS.title = title; GS.mk = L.marker(ll).addTo(map);
  GS.mk.bindPopup(`<div style="min-width:210px"><b>📍 ${esc(title)}</b>${sub ? `<div class="tl-note" style="margin-top:2px">${esc(sub)}</div>` : ''}
    <div class="tl-row"><button class="tl-btn wa" onclick="gsGuide()">🧭 Guider (GPS)</button>
      <button class="tl-btn" onclick="gsToLoc(${ll.lat}, ${ll.lng})">📍 Plan de localisation</button>
      <button class="tl-btn" onclick="gsToSig(${ll.lat}, ${ll.lng})">📣 Signaler ici</button>
      <button class="tl-btn" onclick="gsClearMark()">✕ Effacer</button></div></div>`, { maxWidth: 300 });
  GS.ll = ll;
  if (guide) { gsGuide(); return; }
  setTimeout(() => GS.mk && GS.mk.openPopup(), 450);
}
function gsGuide() { if (!GS.ll) return; map.closePopup(); startNav(GS.title || 'Lieu recherché', GS.ll); }
// GPS tab (or ▶ Guider of the Lieux tab) with a text that is not a permit: the first place found, then guidance
async function gsGuideText(q) {
  if (!q || q.length < 2) return alert('Tapez une rue, un quartier ou un lieu.');
  let c = null; try { c = readBorne(q); } catch (e) {}
  if (c) { gsPick({ k: 'xy', c }, true); return; }
  setDataStatus(`🔎 Recherche de « ${q} »…`);
  try {
    const base = 'https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&polygon_geojson=1&polygon_threshold=0.0003&accept-language=fr&countrycodes=cm&limit=1&q=';
    let j = GS.cache.get(q);
    if (!j) { j = await (await fetch(base + encodeURIComponent(q) + '&viewbox=11.33,4.06,11.66,3.70&bounded=1')).json(); if (!j.length) j = await (await fetch(base + encodeURIComponent(q))).json(); }
    setDataStatus('');
    if (!j.length) return alert(`Aucun permis ni lieu trouvé pour « ${q} ».`);
    gsPick({ k: 'place', p: j[0] }, true);
  } catch (e) { setDataStatus(''); alert('Recherche des lieux indisponible (connexion Internet ?).'); }
}
function gsToLoc(lat, lng) { map.closePopup(); locStart(); TL.loc.title = GS.title || ''; locSet(L.latLng(lat, lng)); }
function gsToSig(lat, lng) { map.closePopup(); sigStart(); sigSet(L.latLng(lat, lng)); }
