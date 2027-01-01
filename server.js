const express = require('express');
const cors = require('cors');
const compression = require('compression'); // Compresses large GeoJSON payloads for performance
require('dotenv').config();

const db = require('./db'); // must export localQuery(sql, params) and cloudQuery(sql, params)

const app = express();

app.use(compression());
app.use(cors());
app.use(express.json({ limit: '6mb' }));   // scanned documents are sent as base64 text

// SPEED: the map layers (zones, quartiers, districts, roads) change rarely but are asked at every move of
// the map. Their answers are kept in memory 10 minutes: the same view is then served instantly, without
// asking the database again. (Not used for anything personal: permits, files and documents are never kept.)
const MICRO = new Map(), MICRO_TTL = 10 * 60e3, MICRO_MAX = 600;
const MICRO_PATHS = /^\/api\/(zones\/bbox|quartiers\/bbox|arrondissements|yaounde-outline|roads(\/info)?)(\?|$)/;
app.use((req, res, next) => {
  if (req.method !== 'GET' || !MICRO_PATHS.test(req.originalUrl) || /refresh=1/.test(req.originalUrl)) return next();
  const hit = MICRO.get(req.originalUrl);
  if (hit && hit.t > Date.now()) { res.set('X-Cache', 'hit'); return res.status(200).type('application/json').send(hit.body); }
  const send = res.json.bind(res);
  res.json = (obj) => {
    if (res.statusCode === 200) {
      try {
        if (MICRO.size >= MICRO_MAX) MICRO.delete(MICRO.keys().next().value);   // the oldest goes
        MICRO.set(req.originalUrl, { t: Date.now() + MICRO_TTL, body: JSON.stringify(obj) });
      } catch (e) { /* too big to keep: ignore */ }
    }
    return send(obj);
  };
  next();
});
// a change of the road tables (refresh) empties the memory of the map layers
const microClear = () => MICRO.clear();

// =====================================================================
// 0. ACCESS CONTROL (protection of personal data)
// - Staff (role "admin" or "agent") sign in with an identifiant + secret code and see every permit.
//     admin: everything, plus the Mayor's decisions, user accounts, deleting documents, sync tools
//     agent: sees every permit and adds scanned documents
// - A citizen sees ONLY his own file(s), after typing either his personal code
//   (printed on the receipt given by the town hall) or his permit number + NUI / CNI / land title.
// - The server gives a signed "token" valid a few hours; every protected request carries it.
// Environment variables (Render > Environment and local .env), never written in the code:
//   TOKEN_SECRET   long random text (signs the tokens and makes the personal codes) — REQUIRED
//   ADMIN_USER     identifiant of the main administrator
//   ADMIN_CODE     secret code of the main administrator (12 characters or more)
// =====================================================================
const crypto = require('crypto');
app.set('trust proxy', 1);                       // Render: the visitor's IP is in X-Forwarded-For
const SECRET = process.env.TOKEN_SECRET || '';
const RUN_SECRET = SECRET || crypto.randomBytes(32).toString('hex');   // tokens only valid until restart if no TOKEN_SECRET
if (!SECRET) console.warn('⚠️  TOKEN_SECRET is not set: logins work until the server restarts, personal codes are disabled.');

const hmac = (txt, key = RUN_SECRET) => crypto.createHmac('sha256', key).update(txt).digest('base64url');
const sameText = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
function signToken(payload, hours) {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + hours * 3600e3 })).toString('base64url');
  return `${body}.${hmac(body)}`;
}
function readToken(req) {
  const raw = (req.get('authorization') || '').replace(/^Bearer\s+/i, '') || String(req.query.t || '');
  const [body, sig] = raw.split('.');
  if (!body || !sig || !sameText(hmac(body), sig)) return null;
  try { const p = JSON.parse(Buffer.from(body, 'base64url').toString()); return p.exp > Date.now() ? p : null; } catch (e) { return null; }
}
app.use((req, res, next) => { req.user = readToken(req); next(); });

// READING IS LOCKED BY DEFAULT (personal data: names, NUI, CNI, phones). Without login, the public sees the map and
// the list of permits WITHOUT personal data; staff sign in to see everything. For tests on your own computer only,
// OPEN_READ=1 in .env opens every GET address without login. Never set OPEN_READ=1 on Render.
const OPEN_READ = String(process.env.OPEN_READ ?? '0') === '1';
const openRead = (req) => OPEN_READ && (req.method === 'GET' || req.method === 'HEAD');
if (OPEN_READ) console.log('⚠️  OPEN_READ=1: all GET addresses answer without login (tests only, never on Render).');

const STAFF = ['admin', 'agent'];
const isStaff = (req) => openRead(req) || !!(req.user && STAFF.includes(req.user.role));
const requireRole = (...roles) => (req, res, next) => {
  if (openRead(req)) return next();
  if (req.user && roles.includes(req.user.role)) return next();
  res.status(req.user ? 403 : 401).json({ error: req.user ? 'Accès réservé à l\'administration' : 'Connexion requise' });
};
const requireStaff = requireRole(...STAFF);
const requireAdmin = requireRole('admin');
// Maintenance tools typed in the browser bar (migrate-data, sync-status…): allowed to a logged-in administrator,
// or WITHOUT login when the browser runs on the same computer as the server (http://localhost:5000/...).
// The real TCP address is used (not X-Forwarded-For), so nobody on the network or on Render can pretend to be local.
const LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1'];
const isLocalMachine = (req) => LOOPBACK.includes(req.socket.remoteAddress) && !req.get('x-forwarded-for');
const adminOrLocal = (req, res, next) => (isLocalMachine(req) ? next() : requireAdmin(req, res, next));
// May this visitor see this permit / parcel?
const canSeePermit = (req, id) => isStaff(req) || !!(req.user && req.user.role === 'citoyen' && (req.user.permits || []).includes(Number(id)));
const canSeeDossier = (req, id) => isStaff(req) || !!(req.user && req.user.role === 'citoyen' && id !== null && (req.user.dossiers || []).includes(Number(id)));
const canSeeParcel = (req, id) => isStaff(req) || !!(req.user && req.user.role === 'citoyen' && (req.user.parcels || []).includes(Number(id)));

// Personal code of a propriétaire, 6 characters, e.g. "K7Q-P3M": computed from TOKEN_SECRET, so it is the same
// in the local database and in Supabase and nothing has to be stored. Changing TOKEN_SECRET changes all codes.
const ALPH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function personalCode(proprietaireId) {
  if (!SECRET || proprietaireId === null || proprietaireId === undefined) return null;
  const h = crypto.createHmac('sha256', SECRET + ':code-personnel').update(String(proprietaireId)).digest();
  let s = ''; for (let i = 0; i < 6; i++) s += ALPH[h[i] % 32];   // 32^6 ≈ 1 billion codes; 8 tries / 15 min per IP
  return `${s.slice(0, 3)}-${s.slice(3)}`;
}
const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// Secret codes of the staff accounts are stored hashed (scrypt), never in clear
function hashCode(code) { const salt = crypto.randomBytes(16).toString('hex'); return `${salt}:${crypto.scryptSync(String(code), salt, 32).toString('hex')}`; }
function checkCode(code, stored) {
  const [salt, h] = String(stored || '').split(':');
  if (!salt || !h) return false;
  return sameText(crypto.scryptSync(String(code), salt, 32).toString('hex'), h);
}

// Brute-force protection: 8 wrong attempts in 15 minutes block the IP for that login form
const failures = new Map();
const recentFails = (req, kind) => (failures.get(kind + req.ip) || []).filter(t => Date.now() - t < 15 * 60e3);
const blocked = (req, kind) => recentFails(req, kind).length >= 8;
const fail = (req, kind) => failures.set(kind + req.ip, [...recentFails(req, kind), Date.now()]);

// Journal of access (who saw / changed what): kept in Supabase, local database as fallback
async function logEvent(req, action, permisId = null, details = null) {
  const u = req.user || {};
  try {
    await docQuery(`INSERT INTO journal_acces (acteur, role, action, permis_id, details, ip) VALUES ($1, $2, $3, $4, $5, $6)`,
      [String(u.name || u.identifiant || 'anonyme').slice(0, 100), u.role || null, action, permisId, details ? String(details).slice(0, 300) : null, String(req.ip || '').slice(0, 60)]);
  } catch (e) { /* the journal must never block the application */ }
}
// Write in BOTH databases (Supabase and local); fails only when both fail
async function writeBoth(sql, params = []) {
  const out = { cloud: null, local: null };
  try { out.cloud = await cloudQ(sql, params); } catch (e) { out.cloudError = e.message; }
  try { out.local = await db.localQuery(sql, params); } catch (e) { out.localError = e.message; }
  if (!out.cloud && !out.local) throw new Error(out.cloudError || out.localError);
  return out;
}

app.get('/', (req, res) => {
  res.json({ message: 'MBANI WebGIS API is running!' });
});

// =====================================================================
// MAIN VIEW QUERY: permit holder (pr), land owner (lo), applicant (p),
// parcel (pa), urban certificate (cu) and building permit (bp)
// =====================================================================
const getBuildingPermitQuery = (ownerCol = true) => `
  SELECT
      -- Permit holder (the propriétaire written on the building permit):
      -- permis_construire.proprietaire_id, or the old personne_id link when it is empty
      pr.proprietaire_id,
      pr.nom_complet AS proprietaire_nom,
      pr.nui AS proprietaire_nui,
      pr.telephone AS proprietaire_telephone,
      pr.email AS proprietaire_email,
      pr.adresse AS proprietaire_adresse,
      pr.sexe AS proprietaire_sexe,
      pr.cni AS proprietaire_cni,
      pr.nationalite AS proprietaire_nationalite,

      -- Land owner of the parcel: separate info columns
      lo.proprietaire_id AS terrain_proprietaire_id,
      lo.nom_complet AS terrain_proprietaire_nom,
      lo.nui AS terrain_proprietaire_nui,
      lo.telephone AS terrain_proprietaire_telephone,

      -- Applicant Details (from 'personne')
      p.personne_id,
      p.nom_complet AS name,
      p.nui,
      p.telephone,
      p.email,
      p.adresse,
      p.sexe,
      p.cni,

      -- Parcelle Details (with parcel arrondissement)
      pa.parcelle_id,
      pa.plot_no,
      pa.arrondissement AS parcel_arrondissement,
      pa.quartier,
      pa.lieu_dit,
      pa.cadastral_area,
      pa.titre_foncier,
      pa.lotissement,
      pa.servitudes,
      pa.num_Tit_Foncier_Mère,
      pa.num_lot,
      pa.co_owners,
      pa.prop_cert_no,
      pa.prop_cert_date,
      ST_AsGeoJSON(ST_Transform(pa.geom, 4326))::json AS parcel_geom,
      pa.superficie_calculee AS parcel_calculated_area,

      -- Certificat d'Urbanisme Details
      cu.cu_id,
      cu.cu_number,
      cu.num_dossier AS cu_num_dossier,
      cu.date_demande,
      cu.qualite_demandeur,
      cu.operation_demandee,
      cu.usage_du_Bati,
      cu.code_zone,
      cu.nom_zone,
      cu.largeur_voie_minimale_m,
      cu.retrait_minimal_m,
      cu.facade_minimale_m,
      cu.superficie_parcelle_minimale_m2,
      cu.activites_interdites,
      cu.date_delivrance,
      cu.date_expiration,
      cu.statut AS statut_cu,

      -- Permis de Construire Details (with permit arrondissement)
      bp.permis_id,
      bp.numero_permis,
      bp.arrondissement AS permit_arrondissement,
      bp.arrete_number,
      bp.commission_date,
      bp.nature_travaux,
      bp.nombre_planchers,
      bp.etages_hors_sol,
      bp.etages_sous_sol,
      bp.usage_bati,
      bp.nombre_places_parkings,
      bp.hauteur_construction,
      bp.building_cost,
      bp.cout_total_projet,
      bp.cos,
      bp.ces,
      bp.recul_voies_publiques,
      bp.recul_limites_separatives,
      bp.title_rec_no,
      bp.architecte_responsable,
      bp.architect_onac_no,
      bp.status AS statut_permis,
      to_jsonb(bp)->>'date_annulation' AS date_annulation,
      to_jsonb(bp)->>'motif_annulation' AS motif_annulation,
      to_jsonb(bp)->>'arrete_annulation' AS arrete_annulation,
      to_jsonb(bp)->>'annule_par' AS annule_par,
      bp.input_database_date,
      bp.issue_date,
      bp.expiry_date,
      ${ownerCol ? `bp.date_depot, bp.dossier_id,` : ''}
      ST_AsGeoJSON(ST_Transform(bp.geom, 4326))::json AS building_geom,
      bp.superficie_calculee AS building_calculated_area,

      -- Spatial Geometries & Rules
      ST_AsGeoJSON(ST_Transform(ST_Collect(pa.geom, bp.geom), 4326))::json AS parcel_and_building_geom,
      ST_Intersects(bp.geom, pa.geom) AS building_intersects_parcel,
      ST_Contains(pa.geom, bp.geom) AS building_fully_contained_in_parcel,

      CASE
          WHEN cu.retrait_minimal_m IS NOT NULL
              THEN bp.recul_voies_publiques >= cu.retrait_minimal_m
          ELSE TRUE
      END AS setback_ok

  -- FULL JOIN: parcels without permit AND permits whose parcel is not drawn yet (new authorisations)
  FROM parcelle pa
  FULL JOIN permis_construire bp ON pa.parcelle_id = bp.parcelle_id
  LEFT JOIN personne p ON bp.personne_id = p.personne_id
  LEFT JOIN proprietaire pr ON pr.proprietaire_id = ${ownerCol ? 'COALESCE(bp.proprietaire_id, bp.personne_id)' : 'bp.personne_id'}
  LEFT JOIN proprietaire lo ON pa.proprietaire_id = lo.proprietaire_id
  LEFT JOIN certificat_urbanisme cu ON bp.cu_id = cu.cu_id;
`;

// =====================================================================
// READ HELPER: local database first, Supabase cloud as fallback.
// On your laptop the local PostgreSQL answers; on Render (no local DB)
// the query automatically goes to Supabase.
// =====================================================================
// A readable reason for a database error. Some connection errors have an EMPTY message
// (Node groups the IPv4 and IPv6 attempts in an AggregateError): the code and address are shown instead.
function errText(e) {
  if (!e) return 'erreur inconnue';
  if (e.message) return e.message.split('\n')[0];
  if (Array.isArray(e.errors) && e.errors.length) return e.errors.map(x => [x.code, x.address && `${x.address}:${x.port}`].filter(Boolean).join(' ') || x.message).join(' ; ');
  return e.code || String(e) || 'erreur sans message';
}
// The same error repeated by every map move is written only once a minute
const LOGGED = new Map();
function logOnce(key, ...msg) {
  const t = LOGGED.get(key) || 0;
  if (Date.now() - t < 60e3) return;
  LOGGED.set(key, Date.now());
  console.error(...msg);
}
// Supabase closes idle connections ("Connection terminated unexpectedly"): the query is tried again once
// on a fresh connection before giving up
const DROP = /terminated|ECONNRESET|EPIPE|Connection ended|timeout exceeded when trying to connect|server closed the connection/i;
async function cloudQ(sql, params = []) {
  try { return await db.cloudQuery(sql, params); }
  catch (e) { if (!DROP.test(errText(e))) throw e; await new Promise(r => setTimeout(r, 300)); return db.cloudQuery(sql, params); }
}
// SPEED: when the local database does not have a table (or is off), every map request used to fail on
// it first and only then ask Supabase: twice the waiting. Such a query now goes straight to Supabase
// for 10 minutes (and for 2 minutes for every query when the local server does not answer at all).
const LOCAL_SKIP = new Map();
let LOCAL_DOWN_UNTIL = 0;
const sqlKey = (q) => String(q).replace(/\s+/g, ' ').slice(0, 160);
// The PERMITS are read from Supabase first: a permit granted from the register is written in Supabase at once,
// while the copy in the local database can fail (numbers already used there). Local database only as a fallback.
async function queryPermits(queryText, params = []) {
  try { return await cloudQ(queryText, params); }
  catch (cloudErr) {
    try { return await db.localQuery(queryText, params); }
    catch (localErr) { logOnce('p' + errText(cloudErr), 'Supabase :', errText(cloudErr), '| Base locale :', errText(localErr)); throw cloudErr; }
  }
}
async function queryWithLocalFirst(queryText, params = []) {
  const k = sqlKey(queryText);
  if (Date.now() < LOCAL_DOWN_UNTIL || (LOCAL_SKIP.get(k) || 0) > Date.now()) {
    try { return await cloudQ(queryText, params); }
    catch (cloudErr) { logOnce('c' + errText(cloudErr), 'Supabase :', errText(cloudErr)); throw cloudErr; }
  }
  try {
    return await db.localQuery(queryText, params);
  } catch (localErr) {
    const le = errText(localErr) + ' ' + (localErr.code || '');
    if (/does not exist|n'existe pas|42P01|42703|42883/.test(le)) LOCAL_SKIP.set(k, Date.now() + 10 * 60e3);
    else if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|terminated/.test(le)) LOCAL_DOWN_UNTIL = Date.now() + 2 * 60e3;
    try {
      return await cloudQ(queryText, params);
    } catch (cloudErr) {
      const l = errText(localErr), c = errText(cloudErr);
      logOnce(l + c, 'Base locale :', l, '| Supabase :', c);
      if (!cloudErr.message) cloudErr.message = c;
      throw cloudErr;
    }
  }
}

// =====================================================================
// BUILDING PERMIT ENDPOINTS
// =====================================================================
app.get('/api/building-permit', async (req, res) => {
  // Not logged in (applicant, or an older app.js): the PUBLIC list instead of an error
  if (!isStaff(req)) return sendPublicPermits(res);
  try {
    // If the column permis_construire.proprietaire_id does not exist yet (schema not updated), use the old link
    const result = await queryPermits(getBuildingPermitQuery(true))
      .catch(() => queryPermits(getBuildingPermitQuery(false)));
    result.rows.forEach(r => { r.code_personnel = personalCode(r.proprietaire_id); });   // shown to staff only, to give to the owner
    res.status(200).json(result.rows);
  } catch (err) {
    logOnce('Building Permit Query Error:' + errText(err), 'Building Permit Query Error:', errText(err));
    res.status(500).json({ error: 'Server error fetching building permit data', details: errText(err) });
  }
});

// PUBLIC list: everybody sees the permits, the owners' NAMES and the parcels / buildings on the map.
// The personal details (NUI, CNI, phone, e-mail, address, land title…) are NOT sent: they are shown
// only after the owner's NUI is typed in "Détails", or to an administrator.
// The land-title, NUI and CNI numbers are removed because they are the keys that unlock a file.
const PERSONAL = ['proprietaire_nui', 'proprietaire_telephone', 'proprietaire_email', 'proprietaire_adresse',
  'proprietaire_sexe', 'proprietaire_cni', 'proprietaire_nationalite', 'terrain_proprietaire_id',
  'terrain_proprietaire_nui', 'terrain_proprietaire_telephone', 'personne_id', 'nui', 'telephone', 'email', 'adresse',
  'sexe', 'cni', 'co_owners', 'titre_foncier', 'num_tit_foncier_mère', 'num_tit_foncier_mere', 'title_rec_no', 'prop_cert_no',
  'prop_cert_date', 'qualite_demandeur', 'code_personnel'];
// Version check: open /api/version in the browser to see which server.js is running
app.get('/api/version', (req, res) => res.json({ version: 66, app: 'MBANI WebGIS', admin_configured: !!(process.env.ADMIN_USER && process.env.ADMIN_CODE), token_secret: !!process.env.TOKEN_SECRET }));

app.get('/api/public/permits', (req, res) => sendPublicPermits(res));
async function sendPublicPermits(res) {
  try {
    const result = await queryPermits(getBuildingPermitQuery(true))
      .catch(() => queryPermits(getBuildingPermitQuery(false)));
    const rows = result.rows.filter(r => r.permis_id).map(r => {
      const o = { ...r, _public: true };
      PERSONAL.forEach(k => delete o[k]);
      return o;
    });
    res.set('Cache-Control', 'no-store');
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'Server error fetching building permits', details: errText(err) }); }
}

// Explicit cloud / local endpoints (handy to compare both databases in Chrome)
app.get('/api/cloud-building-permit', adminOrLocal, async (req, res) => {
  try {
    const result = await cloudQ(getBuildingPermitQuery());
    res.status(200).json(result.rows);
  } catch (err) {
    logOnce('Cloud Database Query Error:' + errText(err), 'Cloud Database Query Error:', errText(err));
    res.status(500).json({ error: 'Server error fetching cloud building permit', details: errText(err) });
  }
});

app.get('/api/local-building-permit', adminOrLocal, async (req, res) => {
  try {
    const result = await db.localQuery(getBuildingPermitQuery());
    res.status(200).json(result.rows);
  } catch (err) {
    logOnce('Local Database Query Error:' + errText(err), 'Local Database Query Error:', errText(err));
    res.status(500).json({ error: 'Server error fetching local building permit', details: errText(err) });
  }
});

// =====================================================================
// ZONING / QUARTIERS / PARCELS
// =====================================================================
app.get('/api/zones/bbox', async (req, res) => {
  const { minLng, minLat, maxLng, maxLat } = req.query;

  try {
    const query = `
      SELECT 
        id, 
        "Vocation_1" AS zone_type, 
        "Code" AS zone_name,
        "CES" AS ces,
        "COS" AS cos,
        "Hauteur_m_" AS hauteur_max, 'POS' AS couche,
        ST_AsGeoJSON(ST_Transform(geom, 4326))::json AS geometry 
      FROM "Zonage_pos"
      WHERE geom && ST_Transform(ST_MakeEnvelope($1, $2, $3, $4, 4326), 32632)
      
      UNION ALL
      
      SELECT 
        id, 
        "Vocation_1" AS zone_type, 
        "Code" AS zone_name,
        "CES" AS ces,
        "COS" AS cos,
        "Hauteur_m_" AS hauteur_max, 'PDU' AS couche,
        ST_AsGeoJSON(ST_Transform(geom, 4326))::json AS geometry 
      FROM "Zonage_pduy"
      WHERE geom && ST_Transform(ST_MakeEnvelope($1, $2, $3, $4, 4326), 32632);
    `;

    const result = await queryWithLocalFirst(query, [minLng, minLat, maxLng, maxLat]);

    const features = result.rows.map(row => ({
      type: 'Feature',
      geometry: typeof row.geometry === 'string' ? JSON.parse(row.geometry) : row.geometry,
      properties: {
        id: row.id,
        zone_type: row.zone_type || 'Zone Urbaine',
        zone_name: row.zone_name || 'N/A',
        ces: row.ces,
        cos: row.cos,
        hauteur_max: row.hauteur_max,
        couche: row.couche
      }
    }));

    res.json({ type: 'FeatureCollection', features });
  } catch (err) {
    logOnce('Zoning BBox Query Error:' + errText(err), 'Zoning BBox Query Error:', errText(err));
    res.status(500).json({ error: 'Failed to fetch unified zoning data', details: errText(err) });
  }
});

app.get('/api/quartiers/bbox', async (req, res) => {
  const { minLng, minLat, maxLng, maxLat } = req.query;

  try {
    const query = `
      SELECT 
        id, 
        name,
        commune,
        ST_AsGeoJSON(geom) AS geometry 
      FROM "quartier" 
      WHERE geom && ST_MakeEnvelope($1, $2, $3, $4, 4326);
    `;

    const result = await queryWithLocalFirst(query, [minLng, minLat, maxLng, maxLat]);

    const features = result.rows.map(row => ({
      type: 'Feature',
      geometry: typeof row.geometry === 'string' ? JSON.parse(row.geometry) : row.geometry,
      properties: {
        id: row.id,
        name: row.name || 'Unknown Quartier',
        commune: row.commune || 'N/A'
      }
    }));

    res.json({ type: 'FeatureCollection', features });
  } catch (err) {
    logOnce('Quartiers BBox Query Error:' + errText(err), 'Quartiers BBox Query Error:', errText(err));
    res.status(500).json({ error: 'Failed to fetch quartiers data', details: errText(err) });
  }
});

// =====================================================================
// DISTRICTS (ARRONDISSEMENTS): the 7 districts of Yaoundé
// Table "Yaounde" in Supabase: id, geom (MultiPolygon, EPSG:32632), "ARRODISSEM" ('Yaoundé 1'...)
// Only 7 polygons, so the whole layer is sent at once (no bbox), simplified to 5 m
// to keep the GeoJSON light. If the table is not in the local database,
// queryWithLocalFirst reads it from Supabase automatically.
// =====================================================================
app.get('/api/arrondissements', async (req, res) => {
  try {
    const query = `
      SELECT
        id,
        "ARRODISSEM" AS nom,
        ROUND((ST_Area(ST_Transform(geom, 32632)) / 1e6)::numeric, 2) AS area_km2,
        ST_AsGeoJSON(ST_Transform(ST_SimplifyPreserveTopology(ST_Transform(geom, 32632), 5), 4326), 6)::json AS geometry
      FROM "Yaounde"
      ORDER BY "ARRODISSEM";
    `;

    const result = await queryWithLocalFirst(query);

    const features = result.rows.map(row => ({
      type: 'Feature',
      geometry: typeof row.geometry === 'string' ? JSON.parse(row.geometry) : row.geometry,
      properties: {
        id: row.id,
        nom: row.nom || 'N/A',
        area_km2: row.area_km2 !== null ? Number(row.area_km2) : null
      }
    }));

    res.set('Cache-Control', 'public, max-age=3600'); // the district limits rarely change
    res.json({ type: 'FeatureCollection', features });
  } catch (err) {
    logOnce('Arrondissements Query Error:' + errText(err), 'Arrondissements Query Error:', errText(err));
    res.status(500).json({ error: 'Failed to fetch arrondissements data', details: errText(err) });
  }
});

// Outer boundary of Yaoundé: the 7 districts merged into one shape (used to print only the city)
// The small +2 m / -2 m buffer closes the thin gaps that can remain between neighbouring districts.
app.get('/api/yaounde-outline', async (req, res) => {
  try {
    const query = `
      SELECT ST_AsGeoJSON(
               ST_Transform(
                 ST_SimplifyPreserveTopology(
                   ST_Buffer(ST_Buffer(ST_Union(ST_Transform(geom, 32632)), 2), -2), 5),
                 4326), 6)::json AS geometry
      FROM "Yaounde";
    `;
    const result = await queryWithLocalFirst(query);
    const geometry = result.rows[0] && result.rows[0].geometry;
    res.set('Cache-Control', 'public, max-age=3600');
    res.json({
      type: 'FeatureCollection',
      features: geometry ? [{ type: 'Feature', properties: { nom: 'Yaoundé' }, geometry: typeof geometry === 'string' ? JSON.parse(geometry) : geometry }] : []
    });
  } catch (err) {
    logOnce('Yaounde Outline Query Error:' + errText(err), 'Yaounde Outline Query Error:', errText(err));
    res.status(500).json({ error: 'Failed to fetch the outline of Yaoundé', details: errText(err) });
  }
});

// Statistics: number of building permits per district, per year and per month (spatial join, not the typed district)
// Optional filter: /api/stats/permits-by-district-year?year=2025
// The district of a permit is the district polygon that contains a point inside its parcel.
// The year is the issue date, or the date of entry in the database when the permit has no issue date.
app.get('/api/stats/permits-by-district-year', async (req, res) => {
  try {
    const query = `
      SELECT
        COALESCE(y."ARRODISSEM", 'Non localisé') AS arrondissement,
        EXTRACT(YEAR FROM COALESCE(bp.issue_date, bp.input_database_date))::int AS annee,
        EXTRACT(MONTH FROM COALESCE(bp.issue_date, bp.input_database_date))::int AS mois,
        COUNT(*)::int AS permis
      FROM permis_construire bp
      JOIN parcelle pa ON pa.parcelle_id = bp.parcelle_id
      LEFT JOIN "Yaounde" y
        ON ST_Intersects(ST_Transform(y.geom, 32632), ST_PointOnSurface(ST_Transform(pa.geom, 32632)))
      WHERE $1::int IS NULL OR EXTRACT(YEAR FROM COALESCE(bp.issue_date, bp.input_database_date)) = $1::int
      GROUP BY 1, 2, 3
      ORDER BY 1, 2, 3;
    `;

    const year = parseInt(req.query.year, 10);
    // Both tables must be in the same database: the cloud one holds "Yaounde"
    const result = await cloudQ(query, [Number.isInteger(year) ? year : null]);
    res.json(result.rows);
  } catch (err) {
    logOnce('Permit Statistics Error:' + errText(err), 'Permit Statistics Error:', errText(err));
    res.status(500).json({ error: 'Failed to compute permit statistics', details: errText(err) });
  }
});

// Parcelles BBox: groups all building permits of each parcel into an array
app.get('/api/parcelles/bbox', async (req, res) => {   // open: shapes for the map; land title for staff only
  const { minLng, minLat, maxLng, maxLat } = req.query;

  try {
    const query = `
      SELECT 
        pa.parcelle_id, 
        pa.plot_no,
        pa.titre_foncier,
        pa.arrondissement,
        pa.quartier,
        ST_AsGeoJSON(ST_Transform(pa.geom, 4326))::json AS geometry,
        COALESCE(
          json_agg(
            json_build_object(
              'permis_id', bp.permis_id,
              'numero_permis', bp.numero_permis,
              'usage_bati', bp.usage_bati,
              'status', bp.status,
              'issue_date', bp.issue_date
            )
          ) FILTER (WHERE bp.permis_id IS NOT NULL),
          '[]'::json
        ) AS building_permits
      FROM "parcelle" pa
      LEFT JOIN "permis_construire" bp ON pa.parcelle_id = bp.parcelle_id
      WHERE pa.geom && ST_Transform(ST_MakeEnvelope($1, $2, $3, $4, 4326), 32632)
      GROUP BY pa.parcelle_id, pa.plot_no, pa.titre_foncier, pa.arrondissement, pa.quartier, pa.geom;
    `;

    const result = await queryWithLocalFirst(query, [minLng, minLat, maxLng, maxLat]);

    const features = result.rows.map(row => ({
      type: 'Feature',
      geometry: typeof row.geometry === 'string' ? JSON.parse(row.geometry) : row.geometry,
      properties: {
        id: row.parcelle_id,
        plot_no: row.plot_no || 'N/A',
        titre_foncier: isStaff(req) ? (row.titre_foncier || 'N/A') : 'N/A',
        arrondissement: row.arrondissement || 'N/A',
        quartier: row.quartier || 'N/A',
        building_permits: row.building_permits
      }
    }));

    res.json({ type: 'FeatureCollection', features });
  } catch (err) {
    logOnce('Parcelles BBox Query Error:' + errText(err), 'Parcelles BBox Query Error:', errText(err));
    res.status(500).json({ error: 'Failed to fetch parcelles data', details: errText(err) });
  }
});

// Constructibility from the vocation of the POS / PDU zone (same rule for parcels and new files)
function constructibility(vocation) {
  const v = String(vocation || '').toLowerCase();
  if (v.includes('non constructible') || v.includes('pente') || v.includes('inondable') || v.includes('marécage') || v.includes('vert'))
    return { status: 'Non-Constructible (Zone Protégée/Risque)', color: '#e74c3c' };
  if (v.includes('sous condition') || v.includes('special')) return { status: 'Constructibilité Sous Condition', color: '#f39c12' };
  return { status: 'Constructible', color: '#2ecc71' };
}

// An active derogation covering the plot overrides the zone: the plot becomes constructible, with the rules of the act
const DEROG_SQL = (g) => `(SELECT json_build_object('id', d.derogation_id, 'nature', d.nature, 'autorite', d.autorite, 'acte_numero', d.acte_numero,
      'acte_date', d.acte_date, 'motif', d.motif, 'avis_maire_ref', d.avis_maire_ref, 'etude_technique', d.etude_technique,
      'vocation', d.vocation_accordee, 'ces', d.ces, 'cos', d.cos, 'hauteur', d.hauteur)
    FROM derogation d WHERE d.statut = 'Active' AND d.geom IS NOT NULL AND ST_Intersects(d.geom, ST_PointOnSurface(${g}))
    ORDER BY d.acte_date DESC LIMIT 1)`;
const frDate = (v) => { const m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[3]}/${m[2]}/${m[1]}` : ''; };
function derogStatus(dg) {
  return { status: `Constructible par ${String(dg.nature || 'dérogation').toLowerCase()} (${dg.acte_numero} du ${frDate(dg.acte_date)})`, color: '#0ea5e9' };
}
// a zone limit that says "non constructible" is not a usable limit once a derogation applies
const usable = (v) => (v === null || v === undefined || v === '' || /non\s*-?\s*constructible/i.test(String(v)) ? null : v);

// SITE ANALYSIS of a plot given by its corner coordinates (new file, before any parcel exists):
// arrondissement and quartier that contain the plot, POS zone(s) it lies in (with the share of the plot), constructibility.
// Body: { parcelle: [[lng, lat], ...] }
app.post('/api/analyse/site', requireStaff, async (req, res) => {
  const gj = ringGeoJSON(req.body && req.body.parcelle);
  if (!gj) return res.status(400).json({ error: 'Il faut au moins 3 bornes valides pour former la parcelle.' });
  const G = PLOT_SQL(1);
  const rows = async (sql) => { try { return (await queryPermits(sql, [gj])).rows; } catch (e) { console.warn('Analyse site:', e.message.split('\n')[0]); return null; } };
  const zoneSql = (table, source) => `
    WITH g AS (SELECT ST_Transform(${G}, 32632) AS g)
    SELECT '${source}' AS source, z."Code" AS code, z."Vocation_1" AS vocation, z."CES" AS ces, z."COS" AS cos, z."Hauteur_m_" AS hauteur_max,
           ROUND((100 * ST_Area(ST_Intersection(ST_MakeValid(z.geom), g.g)) / NULLIF(ST_Area(g.g), 0))::numeric, 1) AS part
      FROM "${table}" z, g WHERE ST_Intersects(z.geom, g.g) ORDER BY part DESC NULLS LAST LIMIT 6`;
  const [arr, qua, pos, pdu, dgr] = await Promise.all([
    rows(`SELECT "ARRODISSEM" AS nom FROM "Yaounde" y WHERE ST_Intersects(y.geom, ST_Transform(ST_PointOnSurface(${G}), ST_SRID(y.geom))) LIMIT 1`),
    rows(`SELECT name, commune FROM quartier q WHERE ST_Intersects(q.geom, ST_Transform(ST_PointOnSurface(${G}), ST_SRID(q.geom))) LIMIT 1`),
    rows(zoneSql('Zonage_pos', 'POS')),
    rows(zoneSql('Zonage_pduy', 'PDU')),
    rows(`SELECT ${DEROG_SQL(`ST_Transform(${G}, 32632)`)} AS d`)
  ]);
  const derog = dgr && dgr[0] && dgr[0].d;
  if (!arr && !qua && !pos && !pdu) return res.status(503).json({ error: 'Couches spatiales (arrondissements, quartiers, zonage) injoignables.' });
  const zones = [...(pos || []), ...(pdu || [])].map(z => ({ ...z, part: z.part !== null ? Number(z.part) : null }));
  const main = (pos && pos[0]) || (pdu && pdu[0]) || null;    // the POS (detailed plan) has priority over the PDU
  const c = derog ? derogStatus(derog) : constructibility(main && main.vocation);
  const q = qua && qua[0];
  res.json({
    arrondissement: (arr && arr[0] && arr[0].nom) || (q && q.commune) || null,
    quartier: (q && q.name) || null,
    commune: (q && q.commune) || null,
    zone: main && { ...main, part: main.part !== null ? Number(main.part) : null },
    zones,
    constructibility_status: (main || derog) ? c.status : 'Zone non couverte par le POS / PDU',
    status_color: (main || derog) ? c.color : '#64748b',
    derogation: derog || null
  });
});

// Spatial lookup: parcel zoning & quartier diagnosis
app.get('/api/parcelle/spatial-info/:id', async (req, res) => {
  const parcelId = req.params.id;

  try {
    const query = `
      SELECT 
        pa.parcelle_id,
        pa.plot_no,
        pa.titre_foncier,
        q.name AS quartier_nom,
        q.commune AS commune_nom,
        COALESCE(z_pos."Vocation_1", z_pdu."Vocation_1") AS zone_type,
        COALESCE(z_pos."Code", z_pdu."Code") AS zone_code,
        COALESCE(z_pos."CES", z_pdu."CES") AS zone_ces,
        COALESCE(z_pos."COS", z_pdu."COS") AS zone_cos,
        COALESCE(z_pos."Hauteur_m_", z_pdu."Hauteur_m_") AS zone_hauteur_max,
        ${DEROG_SQL('pa.geom')} AS derogation
      FROM parcelle pa
      LEFT JOIN "quartier" q ON ST_Intersects(ST_Transform(pa.geom, 4326), q.geom)
      LEFT JOIN "Zonage_pos" z_pos ON ST_Intersects(pa.geom, z_pos.geom)
      LEFT JOIN "Zonage_pduy" z_pdu ON ST_Intersects(pa.geom, z_pdu.geom)
      WHERE pa.parcelle_id = $1
      LIMIT 1;
    `;

    const result = await queryPermits(query, [parcelId]);   // Supabase first: it holds the derogations entered online

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Parcel not found or outside covered spatial data limits.' });
    }

    const info = result.rows[0], dg = info.derogation;
    const { status: constructibilityStatus, color: statusColor } = dg ? derogStatus(dg) : constructibility(info.zone_type);
    if (dg) {   // the rules of the act replace those of the zone; where the act gives none, the zone's usable value (or none)
      info.zone_ces = dg.ces || usable(info.zone_ces); info.zone_cos = dg.cos || usable(info.zone_cos); info.zone_hauteur_max = dg.hauteur || usable(info.zone_hauteur_max);
    }

    res.json({
      parcel_id: info.parcelle_id,
      plot_no: info.plot_no,
      titre_foncier: canSeeParcel(req, parcelId) ? info.titre_foncier : undefined,   // the land title is a key to unlock a file
      quartier: info.quartier_nom || 'N/A',
      commune: info.commune_nom || 'N/A',
      zone_code: info.zone_code || 'N/A',
      zone_vocation: info.zone_type || 'Zone Urbaine',
      ces_max: info.zone_ces || 'N/A',
      cos_max: info.zone_cos || 'N/A',
      hauteur_max: info.zone_hauteur_max || 'N/A',
      constructibility_status: constructibilityStatus,
      status_color: statusColor,
      derogation: dg || null,
      zone_vocation_accordee: dg && dg.vocation ? dg.vocation : undefined
    });
  } catch (err) {
    logOnce('Spatial Info Error:' + errText(err), 'Spatial Info Error:', errText(err));
    res.status(500).json({ error: 'Failed to evaluate spatial overlap', details: errText(err) });
  }
});

// Sync & Insert Endpoint: the new permit is saved in LOCAL and CLOUD with the same permis_id
app.post('/api/sync-building-permit', requireAdmin, async (req, res) => {
  // The permit is issued to the propriétaire; personne_id (applicant / agent) is optional
  const { numero_permis, proprietaire_id = null, personne_id = null, parcelle_id, usage_bati, status, arrondissement } = req.body;

  const queryText = `
    INSERT INTO permis_construire (numero_permis, proprietaire_id, personne_id, parcelle_id, usage_bati, status, arrondissement)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
    RETURNING *;
  `;
  const values = [numero_permis, proprietaire_id, personne_id, parcelle_id, usage_bati, status, arrondissement];

  try {
    let saved = null, localOk = false, cloudOk = false;

    try { saved = (await db.localQuery(queryText, values)).rows[0]; localOk = true; }
    catch (e) { console.warn('Local insert skipped:', e.message); }

    try {
      if (saved) {
        await cloudQ(
          `INSERT INTO permis_construire (permis_id, numero_permis, proprietaire_id, personne_id, parcelle_id, usage_bati, status, arrondissement)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (permis_id) DO UPDATE SET
             numero_permis = EXCLUDED.numero_permis, proprietaire_id = EXCLUDED.proprietaire_id, personne_id = EXCLUDED.personne_id,
             parcelle_id = EXCLUDED.parcelle_id, usage_bati = EXCLUDED.usage_bati,
             status = EXCLUDED.status, arrondissement = EXCLUDED.arrondissement;`,
          [saved.permis_id, numero_permis, proprietaire_id, personne_id, parcelle_id, usage_bati, status, arrondissement]
        );
      } else {
        saved = (await cloudQ(queryText, values)).rows[0];
      }
      cloudOk = true;
    } catch (e) { logOnce('Cloud insert failed:' + errText(e), 'Cloud insert failed:', errText(e)); }

    if (!localOk && !cloudOk) throw new Error('Could not save in the local or the cloud database');

    res.status(201).json({
      message: localOk && cloudOk ? 'Permit saved in local and Supabase cloud databases.' : 'Permit saved in one database only.',
      local: localOk,
      cloud: cloudOk,
      record: saved
    });
  } catch (err) {
    console.error('Database Insertion Error:', err);
    res.status(500).json({ error: 'Failed to insert record', details: errText(err) });
  }
});

// Auto-Create Tables in Supabase Cloud from Backend
app.get('/api/setup-cloud-tables', adminOrLocal, async (req, res) => {
  try {
    await cloudQ(`CREATE EXTENSION IF NOT EXISTS postgis;`);

    await cloudQ(`
      CREATE TABLE IF NOT EXISTS proprietaire (
          proprietaire_id SERIAL PRIMARY KEY,
          nom_complet VARCHAR(150) NOT NULL,
          nui VARCHAR(80) UNIQUE,
          telephone VARCHAR(20),
          email VARCHAR(50),
          adresse VARCHAR(150),
          sexe CHAR(1),
          cni VARCHAR(50),
          nationalite VARCHAR(50)
      );
    `);

    await cloudQ(`
      CREATE TABLE IF NOT EXISTS personne (
          personne_id SERIAL PRIMARY KEY,
          nom_complet VARCHAR(150),
          nui VARCHAR(80) UNIQUE,
          telephone VARCHAR(20),
          email VARCHAR(50),
          adresse VARCHAR(150),
          sexe CHAR(1),
          cni VARCHAR(50)
      );
    `);

    await cloudQ(`
      CREATE TABLE IF NOT EXISTS parcelle (
          parcelle_id SERIAL PRIMARY KEY,
          proprietaire_id INTEGER REFERENCES proprietaire(proprietaire_id) ON DELETE SET NULL,
          plot_no VARCHAR(50) UNIQUE NOT NULL,
          arrondissement VARCHAR(30),
          quartier VARCHAR(50),
          lieu_dit VARCHAR(80),
          cadastral_area VARCHAR(50),
          titre_foncier VARCHAR(30) UNIQUE,
          lotissement VARCHAR(10),
          servitudes VARCHAR(10),
          num_Tit_Foncier_Mère VARCHAR(30),
          num_lot VARCHAR(255),
          co_owners VARCHAR(255),
          prop_cert_no VARCHAR(50),
          prop_cert_date DATE,
          geom GEOMETRY(Polygon, 32632),
          superficie_calculee NUMERIC GENERATED ALWAYS AS (ST_Area(geom)) STORED
      );
    `);

    await cloudQ(`
      CREATE TABLE IF NOT EXISTS certificat_urbanisme (
          cu_id SERIAL PRIMARY KEY,
          personne_id INTEGER REFERENCES personne(personne_id) ON DELETE CASCADE,
          parcelle_id INTEGER REFERENCES parcelle(parcelle_id) ON DELETE CASCADE,
          cu_number VARCHAR(60) UNIQUE NOT NULL,
          num_dossier VARCHAR(30),
          date_demande DATE,
          qualite_demandeur VARCHAR(20),
          operation_demandee VARCHAR(40),
          usage_du_Bati VARCHAR(30),
          code_zone VARCHAR(10),
          nom_zone VARCHAR(150),
          largeur_voie_minimale_m NUMERIC(5,2),
          retrait_minimal_m NUMERIC(5,2),
          facade_minimale_m NUMERIC(5,2),
          superficie_parcelle_minimale_m2 NUMERIC(8,2),
          activites_interdites TEXT,
          date_delivrance DATE,
          date_expiration DATE,
          statut VARCHAR(20)
      );
    `);

    await cloudQ(`
      CREATE TABLE IF NOT EXISTS permis_construire (
          permis_id SERIAL PRIMARY KEY,
          proprietaire_id INTEGER REFERENCES proprietaire(proprietaire_id) ON DELETE SET NULL,
          personne_id INTEGER REFERENCES personne(personne_id) ON DELETE CASCADE,
          parcelle_id INTEGER REFERENCES parcelle(parcelle_id) ON DELETE CASCADE,
          cu_id INTEGER REFERENCES certificat_urbanisme(cu_id) ON DELETE SET NULL,
          numero_permis VARCHAR(60),
          arrondissement VARCHAR(30),
          arrete_number VARCHAR(60),
          commission_date DATE,
          nature_travaux VARCHAR(40),
          nombre_planchers VARCHAR(30),
          etages_hors_sol VARCHAR(30),
          etages_sous_sol VARCHAR(30),
          usage_bati VARCHAR(30),
          nombre_places_parkings VARCHAR(20),
          hauteur_construction NUMERIC(5,2),
          building_cost VARCHAR(30),
          cout_total_projet NUMERIC(12,2),
          cos NUMERIC(4,2),
          ces NUMERIC(4,2),
          recul_voies_publiques NUMERIC(5,2),
          recul_limites_separatives NUMERIC(5,2),
          title_rec_no VARCHAR(50),
          architecte_responsable VARCHAR(150),
          architect_onac_no VARCHAR(20),
          status VARCHAR(20),
          input_database_date DATE DEFAULT CURRENT_DATE,
          issue_date DATE,
          expiry_date DATE,
          geom GEOMETRY(MultiPolygon, 32632),
          superficie_calculee NUMERIC GENERATED ALWAYS AS (ST_Area(geom)) STORED
      );
    `);

    res.status(200).json({ message: 'All Supabase tables and PostGIS schemas created successfully by the backend!' });
  } catch (err) {
    console.error('Table setup error:', err);
    res.status(500).json({ error: 'Failed to create tables', details: errText(err) });
  }
});

// Helpers for the migration route: one upsert on the cloud that records any row error
// Runs one INSERT ... ON CONFLICT DO UPDATE on the cloud and records any row error
async function cloudUpsert(stats, id, sql, params) {
  try { await cloudQ(sql, params); stats.ok++; }
  catch (e) { stats.errors.push({ id, error: e.message }); }
}
const newStats = () => ({ ok: 0, errors: [] });

// Migration Route: copies all 5 tables from LOCAL to Supabase Cloud.
// Existing cloud rows are now UPDATED (geometry included) instead of skipped.
app.get('/api/migrate-data', adminOrLocal, async (req, res) => {
  try {
    const sProp = newStats(), sPerson = newStats(), sParcel = newStats(), sCU = newStats(), sPermit = newStats();

    const localProp = await db.localQuery('SELECT * FROM proprietaire ORDER BY proprietaire_id;');
    for (let row of localProp.rows) {
      await cloudUpsert(sProp, row.proprietaire_id,
        `INSERT INTO proprietaire (proprietaire_id, nom_complet, nui, telephone, email, adresse, sexe, cni, nationalite) 
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (proprietaire_id) DO UPDATE SET
           nom_complet = EXCLUDED.nom_complet, nui = EXCLUDED.nui, telephone = EXCLUDED.telephone,
           email = EXCLUDED.email, adresse = EXCLUDED.adresse, sexe = EXCLUDED.sexe,
           cni = EXCLUDED.cni, nationalite = EXCLUDED.nationalite;`,
        [row.proprietaire_id, row.nom_complet, row.nui, row.telephone, row.email, row.adresse, row.sexe, row.cni, row.nationalite]
      );
    }

    const localPersons = await db.localQuery('SELECT * FROM personne ORDER BY personne_id;');
    for (let row of localPersons.rows) {
      await cloudUpsert(sPerson, row.personne_id,
        `INSERT INTO personne (personne_id, nom_complet, nui, telephone, email, adresse, sexe, cni) 
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (personne_id) DO UPDATE SET
           nom_complet = EXCLUDED.nom_complet, nui = EXCLUDED.nui, telephone = EXCLUDED.telephone,
           email = EXCLUDED.email, adresse = EXCLUDED.adresse, sexe = EXCLUDED.sexe, cni = EXCLUDED.cni;`,
        [row.personne_id, row.nom_complet, row.nui, row.telephone, row.email, row.adresse, row.sexe, row.cni]
      );
    }

    const localParcels = await db.localQuery('SELECT * FROM parcelle ORDER BY parcelle_id;');
    for (let row of localParcels.rows) {
      await cloudUpsert(sParcel, row.parcelle_id,
        `INSERT INTO parcelle (parcelle_id, proprietaire_id, plot_no, arrondissement, quartier, lieu_dit, cadastral_area, titre_foncier, lotissement, servitudes, num_Tit_Foncier_Mère, num_lot, co_owners, prop_cert_no, prop_cert_date, geom) 
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         ON CONFLICT (parcelle_id) DO UPDATE SET
           proprietaire_id = EXCLUDED.proprietaire_id, plot_no = EXCLUDED.plot_no,
           arrondissement = EXCLUDED.arrondissement, quartier = EXCLUDED.quartier, lieu_dit = EXCLUDED.lieu_dit,
           cadastral_area = EXCLUDED.cadastral_area, titre_foncier = EXCLUDED.titre_foncier,
           lotissement = EXCLUDED.lotissement, servitudes = EXCLUDED.servitudes,
           num_Tit_Foncier_Mère = EXCLUDED.num_Tit_Foncier_Mère, num_lot = EXCLUDED.num_lot,
           co_owners = EXCLUDED.co_owners, prop_cert_no = EXCLUDED.prop_cert_no,
           prop_cert_date = EXCLUDED.prop_cert_date, geom = EXCLUDED.geom;`,
        [
          row.parcelle_id, row.proprietaire_id, row.plot_no, row.arrondissement, row.quartier, row.lieu_dit,
          row.cadastral_area, row.titre_foncier, row.lotissement, row.servitudes,
          row['num_tit_foncier_mère'] ?? row['num_Tit_Foncier_Mère'] ?? row.num_tit_foncier_mere ?? null,
          row.num_lot, row.co_owners, row.prop_cert_no, row.prop_cert_date, row.geom
        ]
      );
    }

    const localCU = await db.localQuery('SELECT * FROM certificat_urbanisme ORDER BY cu_id;');
    for (let row of localCU.rows) {
      await cloudUpsert(sCU, row.cu_id,
        `INSERT INTO certificat_urbanisme (cu_id, personne_id, parcelle_id, cu_number, num_dossier, date_demande, qualite_demandeur, operation_demandee, usage_du_bati, code_zone, nom_zone, largeur_voie_minimale_m, retrait_minimal_m, facade_minimale_m, superficie_parcelle_minimale_m2, activites_interdites, date_delivrance, date_expiration, statut)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
         ON CONFLICT (cu_id) DO UPDATE SET
           personne_id = EXCLUDED.personne_id, parcelle_id = EXCLUDED.parcelle_id, cu_number = EXCLUDED.cu_number,
           num_dossier = EXCLUDED.num_dossier, date_demande = EXCLUDED.date_demande,
           qualite_demandeur = EXCLUDED.qualite_demandeur, operation_demandee = EXCLUDED.operation_demandee,
           usage_du_bati = EXCLUDED.usage_du_bati, code_zone = EXCLUDED.code_zone, nom_zone = EXCLUDED.nom_zone,
           largeur_voie_minimale_m = EXCLUDED.largeur_voie_minimale_m, retrait_minimal_m = EXCLUDED.retrait_minimal_m,
           facade_minimale_m = EXCLUDED.facade_minimale_m,
           superficie_parcelle_minimale_m2 = EXCLUDED.superficie_parcelle_minimale_m2,
           activites_interdites = EXCLUDED.activites_interdites, date_delivrance = EXCLUDED.date_delivrance,
           date_expiration = EXCLUDED.date_expiration, statut = EXCLUDED.statut;`,
        [row.cu_id, row.personne_id, row.parcelle_id, row.cu_number, row.num_dossier, row.date_demande, row.qualite_demandeur, row.operation_demandee, row.usage_du_bati, row.code_zone, row.nom_zone, row.largeur_voie_minimale_m, row.retrait_minimal_m, row.facade_minimale_m, row.superficie_parcelle_minimale_m2, row.activites_interdites, row.date_delivrance, row.date_expiration, row.statut]
      );
    }

    const localPermits = await db.localQuery('SELECT * FROM permis_construire ORDER BY permis_id;');
    for (let row of localPermits.rows) {
      await cloudUpsert(sPermit, row.permis_id,
        `INSERT INTO permis_construire (permis_id, proprietaire_id, personne_id, parcelle_id, cu_id, numero_permis, arrondissement, arrete_number, commission_date, nature_travaux, nombre_planchers, etages_hors_sol, etages_sous_sol, usage_bati, nombre_places_parkings, hauteur_construction, building_cost, cout_total_projet, cos, ces, recul_voies_publiques, recul_limites_separatives, title_rec_no, architecte_responsable, architect_onac_no, status, input_database_date, issue_date, expiry_date, geom) 
         VALUES ($1, $30, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29)
         ON CONFLICT (permis_id) DO UPDATE SET
           proprietaire_id = EXCLUDED.proprietaire_id, personne_id = EXCLUDED.personne_id, parcelle_id = EXCLUDED.parcelle_id, cu_id = EXCLUDED.cu_id,
           numero_permis = EXCLUDED.numero_permis, arrondissement = EXCLUDED.arrondissement,
           arrete_number = EXCLUDED.arrete_number, commission_date = EXCLUDED.commission_date,
           nature_travaux = EXCLUDED.nature_travaux, nombre_planchers = EXCLUDED.nombre_planchers,
           etages_hors_sol = EXCLUDED.etages_hors_sol, etages_sous_sol = EXCLUDED.etages_sous_sol,
           usage_bati = EXCLUDED.usage_bati, nombre_places_parkings = EXCLUDED.nombre_places_parkings,
           hauteur_construction = EXCLUDED.hauteur_construction, building_cost = EXCLUDED.building_cost,
           cout_total_projet = EXCLUDED.cout_total_projet, cos = EXCLUDED.cos, ces = EXCLUDED.ces,
           recul_voies_publiques = EXCLUDED.recul_voies_publiques,
           recul_limites_separatives = EXCLUDED.recul_limites_separatives, title_rec_no = EXCLUDED.title_rec_no,
           architecte_responsable = EXCLUDED.architecte_responsable, architect_onac_no = EXCLUDED.architect_onac_no,
           status = EXCLUDED.status, input_database_date = EXCLUDED.input_database_date,
           issue_date = EXCLUDED.issue_date, expiry_date = EXCLUDED.expiry_date, geom = EXCLUDED.geom;`,
        [row.permis_id, row.personne_id, row.parcelle_id, row.cu_id, row.numero_permis, row.arrondissement, row.arrete_number, row.commission_date, row.nature_travaux, row.nombre_planchers, row.etages_hors_sol, row.etages_sous_sol, row.usage_bati, row.nombre_places_parkings, row.hauteur_construction, row.building_cost, row.cout_total_projet, row.cos, row.ces, row.recul_voies_publiques, row.recul_limites_separatives, row.title_rec_no, row.architecte_responsable, row.architect_onac_no, row.status, row.input_database_date, row.issue_date, row.expiry_date, row.geom, row.proprietaire_id ?? null]
      );
    }

    // Keep the cloud auto-number counters in step with the copied IDs
    for (const [t, pk] of [['proprietaire', 'proprietaire_id'], ['personne', 'personne_id'], ['parcelle', 'parcelle_id'], ['certificat_urbanisme', 'cu_id'], ['permis_construire', 'permis_id']]) {
      await cloudQ(`SELECT setval(pg_get_serial_sequence('${t}', '${pk}'), COALESCE(MAX(${pk}), 1)) FROM ${t};`).catch(() => {});
    }

    const failed = sProp.errors.length + sPerson.errors.length + sParcel.errors.length + sCU.errors.length + sPermit.errors.length;
    res.status(200).json({
      message: `Migrated ${sProp.ok} proprietaires, ${sPerson.ok} personnes, ${sParcel.ok} parcelles, ${sCU.ok} certificats d'urbanisme, and ${sPermit.ok} permis de construire to Supabase Cloud (existing rows updated). Failed rows: ${failed}.`,
      errors: { proprietaire: sProp.errors, personne: sPerson.errors, parcelle: sParcel.errors, certificat_urbanisme: sCU.errors, permis_construire: sPermit.errors }
    });
  } catch (err) {
    console.error('Migration error:', err);
    res.status(500).json({ error: 'Migration failed', details: errText(err) });
  }
});

// Compare both databases: row counts, rows missing on one side, and rows whose geometry differs
app.get('/api/sync-status', adminOrLocal, async (req, res) => {
  try {
    const tables = [['proprietaire', 'proprietaire_id'], ['personne', 'personne_id'], ['parcelle', 'parcelle_id'], ['certificat_urbanisme', 'cu_id'], ['permis_construire', 'permis_id']];
    const status = {};
    for (const [table, pk] of tables) {
      const hasGeom = table === 'parcelle' || table === 'permis_construire';
      const sql = hasGeom
        ? `SELECT ${pk} AS id, md5(COALESCE(ST_AsEWKT(geom), '')) AS h FROM ${table};`
        : `SELECT ${pk} AS id, '' AS h FROM ${table};`;
      const [l, c] = await Promise.all([db.localQuery(sql), cloudQ(sql)]);
      const lm = new Map(l.rows.map(r => [String(r.id), r.h]));
      const cm = new Map(c.rows.map(r => [String(r.id), r.h]));
      status[table] = {
        local_rows: lm.size,
        cloud_rows: cm.size,
        missing_in_cloud: [...lm.keys()].filter(id => !cm.has(id)),
        missing_in_local: [...cm.keys()].filter(id => !lm.has(id)),
        geometry_differs: [...lm.keys()].filter(id => cm.has(id) && lm.get(id) !== cm.get(id))
      };
    }
    const inSync = Object.values(status).every(s => !s.missing_in_cloud.length && !s.missing_in_local.length && !s.geometry_differs.length);
    res.json({ in_sync: inSync, status });
  } catch (err) {
    console.error('Sync status error:', err);
    res.status(500).json({ error: 'Could not compare databases', details: errText(err) });
  }
});


// =====================================================================
// ARCHIVE OF SCANNED DOCUMENTS (signed permit, arrêté, plans, CU, land title…)
// One row per file in the table document_scan, linked to the permit. The file itself is
// stored in the database (bytea), so the archive is backed up with the data.
// Documents are kept first in Supabase (shared by the office and the Render site),
// with the local database as a fallback when the internet is down.
// If the variable ARCHIVE_KEY is set on the server, adding or deleting a document needs
// the same code in the header x-archive-key (the "code agent" typed in the page).
// =====================================================================
const DOC_TYPES = ['Permis de construire signé', 'Arrêté', 'Plans du projet', "Certificat d'urbanisme", 'Titre foncier', "CNI du propriétaire", 'Quittance / reçu', 'Rapport de visite', 'Autre'];
const DOC_MIME = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/tiff'];
const DOC_MAX = 3 * 1024 * 1024;    // 3 MB per file (photos arrive already compressed to ~300 KB)

const SCHEMA_SQL = [
  // the building permit is issued to a propriétaire
  `ALTER TABLE permis_construire ADD COLUMN IF NOT EXISTS proprietaire_id INTEGER REFERENCES proprietaire(proprietaire_id) ON DELETE SET NULL`,
  `UPDATE permis_construire bp SET proprietaire_id = bp.personne_id
     WHERE bp.proprietaire_id IS NULL AND EXISTS (SELECT 1 FROM proprietaire pr WHERE pr.proprietaire_id = bp.personne_id)`,
  `CREATE TABLE IF NOT EXISTS document_scan (
     doc_id SERIAL PRIMARY KEY,
     permis_id INTEGER NOT NULL REFERENCES permis_construire(permis_id) ON DELETE CASCADE,
     type_document VARCHAR(60) NOT NULL DEFAULT 'Autre',
     nom_fichier VARCHAR(200) NOT NULL,
     mime_type VARCHAR(60) NOT NULL,
     taille_octets INTEGER NOT NULL,
     contenu BYTEA NOT NULL,
     commentaire VARCHAR(300),
     auteur VARCHAR(100),
     date_scan TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS document_scan_permis_idx ON document_scan (permis_id)`,
  // permis_construire holds ONLY authorised permits. Link to the file it came from, and its deposit date
  `ALTER TABLE permis_construire ADD COLUMN IF NOT EXISTS date_depot DATE`,
  `ALTER TABLE permis_construire ADD COLUMN IF NOT EXISTS dossier_id INTEGER`,
  // a permit can be withdrawn later (Mayor's decision): it stays in the table, marked as cancelled
  `ALTER TABLE permis_construire ADD COLUMN IF NOT EXISTS date_annulation DATE`,
  `ALTER TABLE permis_construire ADD COLUMN IF NOT EXISTS motif_annulation VARCHAR(500)`,
  `ALTER TABLE permis_construire ADD COLUMN IF NOT EXISTS arrete_annulation VARCHAR(60)`,
  `ALTER TABLE permis_construire ADD COLUMN IF NOT EXISTS annule_par VARCHAR(100)`,
  // SEPARATE SECTOR: register of every file received (stand-by, refused, accepted), schema "instruction"
  `CREATE SCHEMA IF NOT EXISTS instruction`,
  `CREATE TABLE IF NOT EXISTS instruction.dossier (
     dossier_id SERIAL PRIMARY KEY,
     numero_dossier VARCHAR(60) UNIQUE,
     date_depot DATE NOT NULL DEFAULT CURRENT_DATE,
     proprietaire_nom VARCHAR(150) NOT NULL,
     telephone VARCHAR(30), cni VARCHAR(50), nui VARCHAR(80), email VARCHAR(80), adresse VARCHAR(150),
     arrondissement VARCHAR(30), quartier VARCHAR(80), lieu_dit VARCHAR(100), titre_foncier VARCHAR(60), superficie_m2 NUMERIC(12,2),
     nature_travaux VARCHAR(40), usage_bati VARCHAR(30), nombre_niveaux VARCHAR(30), cout_estime VARCHAR(30), architecte VARCHAR(100),
     decision VARCHAR(20) NOT NULL DEFAULT 'En attente' CHECK (decision IN ('En attente', 'Refusé', 'Accordé')),
     date_decision DATE, motif_decision VARCHAR(500),
     permis_id INTEGER, numero_permis VARCHAR(60),
     geom geometry(Point, 4326),
     observations VARCHAR(500), agent VARCHAR(100),
     date_creation TIMESTAMPTZ NOT NULL DEFAULT now(), date_maj TIMESTAMPTZ
   )`,
  `CREATE INDEX IF NOT EXISTS dossier_decision_idx ON instruction.dossier (decision, date_depot)`,
  // the plot of the file, drawn from the corner coordinates (bornes) given by the applicant, and its POS zone
  `ALTER TABLE instruction.dossier ADD COLUMN IF NOT EXISTS geom_parcelle geometry(Geometry, 4326)`,
  `ALTER TABLE instruction.dossier ADD COLUMN IF NOT EXISTS zone_code VARCHAR(30)`,
  `ALTER TABLE instruction.dossier ADD COLUMN IF NOT EXISTS zone_vocation VARCHAR(150)`,
  // the building(s) planned on the plot: footprint from the corner coordinates of the building, separate from the plot
  `ALTER TABLE instruction.dossier ADD COLUMN IF NOT EXISTS geom_batiment geometry(Geometry, 4326)`,
  // height of the building asked (m), for the 3D view and the check against the H max of the zone
  `ALTER TABLE instruction.dossier ADD COLUMN IF NOT EXISTS hauteur_m NUMERIC(6,2)`,
  // a file saved in the LOCAL database while Supabase could not be reached: number it got in Supabase once sent
  `ALTER TABLE instruction.dossier ADD COLUMN IF NOT EXISTS cloud_id INTEGER`,
  // scanned documents can belong to a file (before the permit exists) and follow it to the permit
  `ALTER TABLE document_scan ALTER COLUMN permis_id DROP NOT NULL`,
  `ALTER TABLE document_scan ADD COLUMN IF NOT EXISTS dossier_id INTEGER`,
  `CREATE INDEX IF NOT EXISTS document_scan_dossier_idx ON document_scan (dossier_id)`,
  // staff accounts (codes stored hashed) and journal of access
  `CREATE TABLE IF NOT EXISTS utilisateur (
     user_id SERIAL PRIMARY KEY,
     identifiant VARCHAR(60) UNIQUE NOT NULL,
     nom VARCHAR(100) NOT NULL,
     role VARCHAR(20) NOT NULL DEFAULT 'agent',
     code_hash VARCHAR(200) NOT NULL,
     actif BOOLEAN NOT NULL DEFAULT TRUE,
     date_creation TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS journal_acces (
     id SERIAL PRIMARY KEY,
     date_evt TIMESTAMPTZ NOT NULL DEFAULT now(),
     acteur VARCHAR(100), role VARCHAR(20), action VARCHAR(60) NOT NULL,
     permis_id INTEGER, details VARCHAR(300), ip VARCHAR(60)
   )`,
  // buildings detected on satellite images (one point per building), e.g. Google Open Buildings
  `CREATE TABLE IF NOT EXISTS batiment_satellite (
     id SERIAL PRIMARY KEY,
     geom geometry(Point, 4326) NOT NULL,
     surface_m2 REAL,
     confiance REAL,
     annee INTEGER,
     source VARCHAR(60)
   )`,
  `CREATE INDEX IF NOT EXISTS batiment_satellite_geom_idx ON batiment_satellite USING GIST (geom)`,
  // roads seen on the satellite image but missing from the road layers: drawn by the staff in MBANI
  `CREATE TABLE IF NOT EXISTS route_ajoutee (
     id SERIAL PRIMARY KEY,
     classe VARCHAR(12) NOT NULL CHECK (classe IN ('primary', 'secondary', 'tertiary')),
     nom VARCHAR(120),
     geom geometry(LineString, 32632) NOT NULL,
     auteur VARCHAR(100),
     date_ajout TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS route_ajoutee_geom_idx ON route_ajoutee USING GIST (geom)`,
  // reports sent by citizens from the map (construction without a visible permit, damaged road, idea...)
  `CREATE TABLE IF NOT EXISTS signalement (
     id SERIAL PRIMARY KEY,
     type VARCHAR(40) NOT NULL,
     description TEXT NOT NULL,
     geom geometry(Point, 4326) NOT NULL,
     photo TEXT,
     contact VARCHAR(80),
     statut VARCHAR(12) NOT NULL DEFAULT 'nouveau' CHECK (statut IN ('nouveau', 'en_cours', 'traite', 'rejete')),
     note_agent TEXT,
     agent VARCHAR(100),
     date_signal TIMESTAMPTZ NOT NULL DEFAULT now(),
     date_maj TIMESTAMPTZ
   )`,
  `CREATE INDEX IF NOT EXISTS signalement_geom_idx ON signalement USING GIST (geom)`,
  // copy of every permit removed by "Annuler l'accord (erreur)": nothing is lost, it can be looked at later
  `CREATE TABLE IF NOT EXISTS permis_supprime (
     id SERIAL PRIMARY KEY,
     permis_id INTEGER, numero_permis VARCHAR(60), dossier_id INTEGER,
     donnees JSONB, parcelle JSONB, motif VARCHAR(500), auteur VARCHAR(100),
     date_suppression TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  // derogations (art. 24 of law 2004/003: granted by the Minister in charge of urbanism on the reasoned opinion of the Mayor)
  // and other legal acts that make a plot constructible although its POS / PDU zone is not; the plot shape is kept
  `CREATE TABLE IF NOT EXISTS derogation (
     derogation_id SERIAL PRIMARY KEY,
     parcelle_id INTEGER, dossier_id INTEGER,
     nature VARCHAR(40) NOT NULL DEFAULT 'Dérogation',
     autorite VARCHAR(120) NOT NULL, acte_numero VARCHAR(80) NOT NULL, acte_date DATE NOT NULL,
     avis_maire_ref VARCHAR(120), motif TEXT NOT NULL, etude_technique VARCHAR(250),
     vocation_accordee VARCHAR(150), ces VARCHAR(30), cos VARCHAR(30), hauteur VARCHAR(30),
     statut VARCHAR(20) NOT NULL DEFAULT 'Active', date_retrait TIMESTAMPTZ, motif_retrait TEXT,
     saisi_par VARCHAR(100), date_saisie TIMESTAMPTZ NOT NULL DEFAULT now(),
     geom geometry(Polygon, 32632)
   )`,
  `CREATE INDEX IF NOT EXISTS derogation_geom_idx ON derogation USING gist (geom)`,
  // every change of a zone of the POS / PDU (after a revision approved by arrêté préfectoral), with old and new values
  `CREATE TABLE IF NOT EXISTS zone_modification (
     id SERIAL PRIMARY KEY, couche VARCHAR(10) NOT NULL, zone_id INTEGER NOT NULL,
     avant JSONB, apres JSONB, autorite VARCHAR(120), acte_numero VARCHAR(80), acte_date DATE, motif TEXT,
     auteur VARCHAR(100), date_modif TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  // history of every correction made to a permit after it was granted (before / after values, who, when)
  `CREATE TABLE IF NOT EXISTS permis_modification (
     id SERIAL PRIMARY KEY,
     permis_id INTEGER, numero_permis VARCHAR(60), dossier_id INTEGER,
     avant JSONB, apres JSONB, auteur VARCHAR(100),
     date_modif TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  // ONE permit = ONE parcel with ONE OR SEVERAL buildings: the footprint column becomes MultiPolygon.
  // Runs once (nothing happens when the column is already MultiPolygon). superficie_calculee is computed
  // from geom, so it is removed and created again around the change. All in one block: all or nothing.
  `DO $mb$
   DECLARE s integer; gen boolean; v record; t regclass;
     defs text[] := '{}'; drops text[] := '{}'; k integer;
   BEGIN
     SELECT srid INTO s FROM geometry_columns
      WHERE f_table_schema = current_schema() AND f_table_name = 'permis_construire' AND f_geometry_column = 'geom' AND upper(type) = 'POLYGON';
     IF s IS NULL THEN RETURN; END IF;
     t := to_regclass(quote_ident(current_schema()) || '.permis_construire');
     -- 1. the views that read permis_construire (and the views built on them): their exact text is kept
     FOR v IN
       WITH RECURSIVE deps AS (
         SELECT c.oid, 1 AS lvl FROM pg_depend d JOIN pg_rewrite r ON r.oid = d.objid JOIN pg_class c ON c.oid = r.ev_class
          WHERE d.refobjid = t AND c.oid <> t
         UNION
         SELECT c.oid, deps.lvl + 1 FROM deps JOIN pg_depend d ON d.refobjid = deps.oid JOIN pg_rewrite r ON r.oid = d.objid
           JOIN pg_class c ON c.oid = r.ev_class WHERE c.oid <> deps.oid AND deps.lvl < 20
       )
       SELECT c.oid, n.nspname, c.relname, c.relkind, c.reloptions, max(deps.lvl) AS lvl
         FROM deps JOIN pg_class c ON c.oid = deps.oid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('v', 'm')
        GROUP BY 1, 2, 3, 4, 5 ORDER BY max(deps.lvl)
     LOOP
       defs := defs || format('CREATE %sVIEW %I.%I%s AS %s', CASE WHEN v.relkind = 'm' THEN 'MATERIALIZED ' ELSE '' END, v.nspname, v.relname,
                 CASE WHEN v.reloptions IS NOT NULL THEN ' WITH (' || array_to_string(v.reloptions, ', ') || ')' ELSE '' END,
                 regexp_replace(pg_get_viewdef(v.oid), ';\\s*$', ''));
       drops := format('DROP %sVIEW IF EXISTS %I.%I', CASE WHEN v.relkind = 'm' THEN 'MATERIALIZED ' ELSE '' END, v.nspname, v.relname) || drops;
     END LOOP;
     -- 2. remove them (the deepest first), change the column, put everything back
     FOR k IN 1 .. coalesce(array_length(drops, 1), 0) LOOP EXECUTE drops[k]; END LOOP;
     SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'permis_construire'
                     AND column_name = 'superficie_calculee' AND is_generated = 'ALWAYS') INTO gen;
     IF gen THEN ALTER TABLE permis_construire DROP COLUMN superficie_calculee; END IF;
     EXECUTE format('ALTER TABLE permis_construire ALTER COLUMN geom TYPE geometry(MultiPolygon, %s) USING ST_Multi(geom)', s);
     IF gen THEN ALTER TABLE permis_construire ADD COLUMN superficie_calculee NUMERIC GENERATED ALWAYS AS (ST_Area(geom)) STORED; END IF;
     FOR k IN 1 .. coalesce(array_length(defs, 1), 0) LOOP EXECUTE defs[k]; END LOOP;
     RAISE NOTICE 'permis_construire.geom is now MultiPolygon (% view(s) recreated)', coalesce(array_length(defs, 1), 0);
   END $mb$`
];
async function ensureSchema() {
  for (const [name, run] of [['local', db.localQuery], ['cloud', cloudQ]]) {
    for (const sql of SCHEMA_SQL) {
      try { await run(sql); } catch (e) { console.warn(`Schema (${name}):`, e.message.split('\n')[0]); }
    }
  }
}

// Documents: Supabase first, local database as fallback
async function docQuery(sql, params = []) {
  try { return { r: await cloudQ(sql, params), where: 'cloud' }; }
  catch (cloudErr) {
    try { return { r: await db.localQuery(sql, params), where: 'local' }; }
    catch (localErr) { logOnce('doc' + errText(cloudErr) + errText(localErr), 'Supabase :', errText(cloudErr), '| Base locale :', errText(localErr)); throw localErr; }
  }
}
app.get('/api/documents/config', (req, res) => {
  res.json({ types: DOC_TYPES, mime: DOC_MIME, maxBytes: DOC_MAX });
});

// Number of documents of every permit (for the 📎 badge of the register)
app.get('/api/documents/counts', requireRole('admin', 'agent', 'citoyen'), async (req, res) => {
  try {
    const own = isStaff(req) ? null : (req.user.permits || []);   // a citizen only gets the counts of his own permits
    const { r } = await docQuery(`SELECT permis_id, COUNT(*)::int AS n FROM document_scan
      WHERE $1::int[] IS NULL OR permis_id = ANY($1::int[]) GROUP BY permis_id`, [own]);
    res.json(Object.fromEntries(r.rows.map(x => [x.permis_id, x.n])));
  } catch (e) { res.json({}); }
});

// Space used by the archive (to watch the Supabase quota)
app.get('/api/documents/usage', adminOrLocal, async (req, res) => {
  try {
    const { r } = await docQuery(`SELECT COUNT(*)::int AS files, COALESCE(SUM(taille_octets),0)::bigint AS bytes,
      pg_database_size(current_database())::bigint AS db_bytes FROM document_scan`);
    res.json(r.rows[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// List of the documents of one permit (without the files)
app.get('/api/permits/:id/documents', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid permit id' });
  if (!canSeePermit(req, id)) return res.status(req.user ? 403 : 401).json({ error: 'Accès non autorisé à ce dossier' });
  try {
    const { r, where } = await docQuery(
      `SELECT doc_id, permis_id, type_document, nom_fichier, mime_type, taille_octets, commentaire, auteur, date_scan
         FROM document_scan WHERE permis_id = $1 ORDER BY date_scan DESC`, [id]);
    res.json({ where, documents: r.rows });
  } catch (e) { res.status(500).json({ error: 'Could not read the archive', details: errText(e) }); }
});

// One file, shown in the browser (PDF viewer or image); ?download=1 to save it
app.get('/api/documents/:docId', async (req, res) => {
  const id = parseInt(req.params.docId, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid document id' });
  try {
    const { r } = await docQuery('SELECT permis_id, dossier_id, nom_fichier, mime_type, contenu FROM document_scan WHERE doc_id = $1', [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Document not found' });
    if (!canSeePermit(req, r.rows[0].permis_id) && !canSeeDossier(req, r.rows[0].dossier_id)) return res.status(req.user ? 403 : 401).json({ error: 'Accès non autorisé à ce document' });
    const d = r.rows[0], name = encodeURIComponent(d.nom_fichier);
    res.set('Content-Type', d.mime_type);
    res.set('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename*=UTF-8''${name}`);
    res.set('Cache-Control', 'private, max-age=3600');
    res.send(d.contenu);
  } catch (e) { res.status(500).json({ error: 'Could not read the document', details: errText(e) }); }
});

// Add a scanned document: { type_document, nom_fichier, mime_type, data_base64, commentaire, auteur }
app.post('/api/permits/:id/documents', requireStaff, (req, res) => saveDocument(req, res, 'permis_id'));
app.post('/api/dossiers/:id/documents', requireStaff, (req, res) => saveDocument(req, res, 'dossier_id'));
async function saveDocument(req, res, col) {
  const id = parseInt(req.params.id, 10);
  const { type_document = 'Autre', nom_fichier, mime_type, data_base64, commentaire = null, auteur = null } = req.body || {};
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid permit id' });
  if (!DOC_MIME.includes(mime_type)) return res.status(415).json({ error: 'Format refusé : PDF, JPEG, PNG, WEBP ou TIFF seulement' });
  const buf = Buffer.from(String(data_base64 || ''), 'base64');
  if (!buf.length) return res.status(400).json({ error: 'Fichier vide' });
  if (buf.length > DOC_MAX) return res.status(413).json({ error: 'Fichier trop lourd (3 Mo au maximum)' });
  const type = DOC_TYPES.includes(type_document) ? type_document : 'Autre';
  const name = String(nom_fichier || 'document').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 200);
  try {
    const { r, where } = await docQuery(
      `INSERT INTO document_scan (${col}, type_document, nom_fichier, mime_type, taille_octets, contenu, commentaire, auteur)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING doc_id, permis_id, dossier_id, type_document, nom_fichier, mime_type, taille_octets, commentaire, auteur, date_scan`,
      [id, type, name, mime_type, buf.length, buf, commentaire ? String(commentaire).slice(0, 300) : null, String(auteur || req.user.name || '').slice(0, 100) || null]);
    // a document added to a file already granted follows its permit too
    if (col === 'dossier_id' && r.rows[0]) await docQuery(`UPDATE document_scan d SET permis_id = x.permis_id FROM instruction.dossier x
        WHERE d.doc_id = $1 AND x.dossier_id = $2 AND x.decision = 'Accordé' AND x.permis_id IS NOT NULL`, [r.rows[0].doc_id, id]).catch(() => {});
    logEvent(req, 'document ajouté', col === 'permis_id' ? id : null, `${col === 'dossier_id' ? 'dossier ' + id + ' · ' : ''}${type} · ${name}`);
    res.status(201).json({ where, document: r.rows[0] });
  } catch (e) { res.status(500).json({ error: 'Could not save the document', details: errText(e) }); }
}
app.get('/api/dossiers/:id/documents', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid file id' });
  if (!canSeeDossier(req, id)) return res.status(req.user ? 403 : 401).json({ error: 'Accès non autorisé à ce dossier' });
  try {
    const { r, where } = await docQuery(
      `SELECT doc_id, permis_id, dossier_id, type_document, nom_fichier, mime_type, taille_octets, commentaire, auteur, date_scan
         FROM document_scan WHERE dossier_id = $1 ORDER BY date_scan DESC`, [id]);
    res.json({ where, documents: r.rows });
  } catch (e) { res.status(500).json({ error: 'Could not read the archive', details: errText(e) }); }
});

// Delete a document (administrators only)
app.delete('/api/documents/:docId', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.docId, 10);
  try {
    const { r } = await docQuery('DELETE FROM document_scan WHERE doc_id = $1 RETURNING doc_id, permis_id, nom_fichier', [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Document not found' });
    logEvent(req, 'document supprimé', r.rows[0].permis_id, r.rows[0].nom_fichier);
    res.json({ deleted: id });
  } catch (e) { res.status(500).json({ error: 'Could not delete the document', details: errText(e) }); }
});

// =====================================================================
// LOGIN ROUTES
// =====================================================================
// Staff: identifiant + secret code. The main administrator comes from ADMIN_USER / ADMIN_CODE,
// the other accounts from the table "utilisateur" (created in Administration > Utilisateurs).
app.post('/api/auth/personnel', async (req, res) => {
  if (blocked(req, 'staff')) return res.status(429).json({ error: 'Trop d\'essais. Réessayez dans 15 minutes.' });
  const { identifiant = '', code = '' } = req.body || {};
  let user = null;
  if (process.env.ADMIN_USER && process.env.ADMIN_CODE &&
      identifiant.trim().toLowerCase() === process.env.ADMIN_USER.toLowerCase() && sameText(code, process.env.ADMIN_CODE)) {
    user = { identifiant: process.env.ADMIN_USER, name: 'Administrateur principal', role: 'admin' };
  } else if (identifiant && code) {
    try {
      const { r } = await docQuery('SELECT identifiant, nom, role, code_hash FROM utilisateur WHERE lower(identifiant) = lower($1) AND actif', [identifiant.trim()]);
      const u = r.rows[0];
      if (u && checkCode(code, u.code_hash)) user = { identifiant: u.identifiant, name: u.nom, role: STAFF.includes(u.role) ? u.role : 'agent' };
    } catch (e) { /* table missing: only the main administrator can sign in */ }
  }
  if (!user) { fail(req, 'staff'); return res.status(401).json({ error: 'Identifiant ou code incorrect.' }); }
  req.user = user;
  logEvent(req, 'connexion personnel');
  res.json({ token: signToken(user, 10), role: user.role, name: user.name });
});

// Citizen: personal code, or permit number + NUI / CNI / land title of the propriétaire
app.post('/api/auth/citoyen', async (req, res) => {
  if (blocked(req, 'cit')) return res.status(429).json({ error: 'Trop d\'essais. Réessayez dans 15 minutes.' });
  const { code, numero_permis, identifiant } = req.body || {};
  let owners = [];
  try {
    if (code) {
      if (!SECRET) return res.status(503).json({ error: 'Les codes personnels ne sont pas encore activés (TOKEN_SECRET manquant sur le serveur).' });
      const c = norm(code), r = await queryWithLocalFirst('SELECT proprietaire_id FROM proprietaire');
      owners = r.rows.filter(x => norm(personalCode(x.proprietaire_id)) === c).map(x => x.proprietaire_id);
    }
    let dossiers = [];
    if (!code && norm(numero_permis).length >= 3 && norm(identifiant).length >= 5) {
      // the number may be a FILE number (file still in the register: stand-by or refused)
      try {
        const cl = (col) => `upper(regexp_replace(COALESCE(${col}, ''), '[^A-Za-z0-9]', '', 'g'))`;
        const { r } = await docQuery(`SELECT dossier_id, permis_id, proprietaire_nom FROM instruction.dossier
          WHERE ${cl('numero_dossier')} = $1 AND $2 IN (${cl('cni')}, ${cl('nui')}, ${cl('titre_foncier')})`, [norm(numero_permis), norm(identifiant)]);
        dossiers = r.rows;
      } catch (e) { /* register not created yet */ }
    }
    if (!code && !dossiers.length && norm(numero_permis).length >= 3 && norm(identifiant).length >= 5) {
      const clean = (col) => `upper(regexp_replace(COALESCE(${col}, ''), '[^A-Za-z0-9]', '', 'g'))`;
      const r = await queryWithLocalFirst(`
        SELECT DISTINCT pr.proprietaire_id
          FROM permis_construire bp
          JOIN proprietaire pr ON pr.proprietaire_id = COALESCE(bp.proprietaire_id, bp.personne_id)
          LEFT JOIN parcelle pa ON pa.parcelle_id = bp.parcelle_id
         WHERE ${clean('bp.numero_permis')} = $1
           AND $2 IN (${clean('pr.nui')}, ${clean('pr.cni')}, ${clean('pa.titre_foncier')})`, [norm(numero_permis), norm(identifiant)]);
      owners = r.rows.map(x => x.proprietaire_id);
    }
    if (!owners.length && !dossiers.length) { fail(req, 'cit'); return res.status(401).json({ error: 'Aucun dossier ne correspond à ces informations.' }); }
    // every permit of this propriétaire, and the parcels of those permits
    const p = owners.length ? await queryWithLocalFirst(`
      SELECT bp.permis_id, bp.parcelle_id, pr.nom_complet
        FROM permis_construire bp JOIN proprietaire pr ON pr.proprietaire_id = COALESCE(bp.proprietaire_id, bp.personne_id)
       WHERE COALESCE(bp.proprietaire_id, bp.personne_id) = ANY($1::int[])`, [owners]) : { rows: [] };
    const permits = [...new Set([...p.rows.map(x => x.permis_id), ...dossiers.map(d => d.permis_id).filter(Boolean)])];
    // his files in the register too (found by number, or linked to his permits)
    if (permits.length) {
      try { const { r } = await docQuery('SELECT dossier_id FROM instruction.dossier WHERE permis_id = ANY($1::int[])', [permits]); dossiers = dossiers.concat(r.rows); } catch (e) {}
    }
    const user = { role: 'citoyen', name: (p.rows[0] && p.rows[0].nom_complet) || (dossiers[0] && dossiers[0].proprietaire_nom) || 'Propriétaire', owners,
      permits, parcels: [...new Set(p.rows.map(x => x.parcelle_id).filter(Boolean))], dossiers: [...new Set(dossiers.map(d => d.dossier_id))] };
    req.user = user;
    logEvent(req, 'consultation citoyen', user.permits[0] || null, `${user.permits.length} dossier(s)`);
    res.json({ token: signToken(user, 2), role: 'citoyen', name: user.name });
  } catch (e) { res.status(500).json({ error: 'Recherche impossible', details: errText(e) }); }
});

// The citizen's own permits (same columns as the staff register, but only his rows)
app.get('/api/citoyen/permits', requireRole('citoyen'), async (req, res) => {
  try {
    const wrap = (q) => `SELECT * FROM (${q.trim().replace(/;$/, '')}) v WHERE v.permis_id = ANY($1::int[])`;
    const ids = req.user.permits || [];
    const result = await queryPermits(wrap(getBuildingPermitQuery(true)), [ids])
      .catch(() => queryPermits(wrap(getBuildingPermitQuery(false)), [ids]));
    res.json(result.rows);
  } catch (e) { res.status(500).json({ error: 'Lecture du dossier impossible', details: errText(e) }); }
});

app.get('/api/auth/moi', (req, res) => res.json(req.user ? { role: req.user.role, name: req.user.name, exp: req.user.exp } : { role: null }));

// =====================================================================
// ADMINISTRATION: staff accounts and journal
// =====================================================================
app.get('/api/admin/utilisateurs', requireAdmin, async (req, res) => {
  try {
    const { r } = await docQuery('SELECT identifiant, nom, role, actif, date_creation FROM utilisateur ORDER BY nom');
    res.json({ main: process.env.ADMIN_USER || null, users: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/admin/utilisateurs', requireAdmin, async (req, res) => {
  const { identifiant = '', nom = '', role = 'agent', code = '' } = req.body || {};
  if (!/^[a-zA-Z0-9._-]{3,60}$/.test(identifiant)) return res.status(400).json({ error: 'Identifiant : 3 à 60 lettres, chiffres, . _ -' });
  if (String(code).length < 10) return res.status(400).json({ error: 'Le code secret doit avoir au moins 10 caractères.' });
  if (!STAFF.includes(role)) return res.status(400).json({ error: 'Rôle inconnu' });
  try {
    const out = await writeBoth(`INSERT INTO utilisateur (identifiant, nom, role, code_hash) VALUES ($1, $2, $3, $4)
      ON CONFLICT (identifiant) DO UPDATE SET nom = EXCLUDED.nom, role = EXCLUDED.role, code_hash = EXCLUDED.code_hash, actif = TRUE`,
      [identifiant, String(nom).slice(0, 100) || identifiant, role, hashCode(code)]);
    logEvent(req, 'compte créé / modifié', null, `${identifiant} (${role})`);
    res.status(201).json({ ok: true, cloud: !!out.cloud, local: !!out.local });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.put('/api/admin/utilisateurs/:identifiant', requireAdmin, async (req, res) => {
  const { actif } = req.body || {};
  try {
    await writeBoth('UPDATE utilisateur SET actif = $2 WHERE identifiant = $1', [req.params.identifiant, !!actif]);
    logEvent(req, actif ? 'compte réactivé' : 'compte désactivé', null, req.params.identifiant);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Delete a staff account completely (the main administrator from .env / Render cannot be deleted here)
app.delete('/api/admin/utilisateurs/:identifiant', requireAdmin, async (req, res) => {
  const id = String(req.params.identifiant || '');
  if (req.user && String(req.user.identifiant || '').toLowerCase() === id.toLowerCase())
    return res.status(400).json({ error: 'Vous ne pouvez pas supprimer votre propre compte.' });
  try {
    const out = await writeBoth('DELETE FROM utilisateur WHERE identifiant = $1', [id]);
    if (!((out.cloud && out.cloud.rowCount) || (out.local && out.local.rowCount))) return res.status(404).json({ error: 'Compte introuvable' });
    logEvent(req, 'compte supprimé', null, id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/api/admin/journal', requireAdmin, async (req, res) => {
  try {
    const { r } = await docQuery(`SELECT j.date_evt, j.acteur, j.role, j.action, j.details, j.ip, bp.numero_permis
      FROM journal_acces j LEFT JOIN permis_construire bp ON bp.permis_id = j.permis_id ORDER BY j.date_evt DESC LIMIT 300`);
    res.json(r.rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// =====================================================================
// REGISTER OF FILES RECEIVED (separate sector: schema "instruction" in Supabase)
// Every building-permit file gets one line here when it is deposited: ⏳ En attente.
// The Mayor's decision:  ✖ Refusé  -> stays here with its reason (never mixed with the permits)
//                        ✔ Accordé -> the permit is written AUTOMATICALLY into the main tables
//                                     of Supabase (proprietaire + permis_construire), then copied
//                                     to the local database; the file keeps the link (permis_id).
// =====================================================================
const DOSSIER_FIELDS = { numero_dossier: 60, date_depot: 'date', proprietaire_nom: 150, telephone: 30, cni: 50, nui: 80, email: 80,
  adresse: 150, arrondissement: 30, quartier: 80, lieu_dit: 100, titre_foncier: 60, superficie_m2: 'num', nature_travaux: 40,
  usage_bati: 30, nombre_niveaux: 30, hauteur_m: 'num', cout_estime: 30, architecte: 100, observations: 500, zone_code: 30, zone_vocation: 150 };
function cleanDossier(b = {}) {
  const o = {};
  for (const [f, t] of Object.entries(DOSSIER_FIELDS)) {
    if (!(f in b)) continue;
    let v = b[f];
    if (v === '' || v === null || v === undefined) { o[f] = null; continue; }
    if (t === 'date') v = /^\d{4}-\d{2}-\d{2}$/.test(String(v).slice(0, 10)) ? String(v).slice(0, 10) : null;
    else if (t === 'num') {
      const n = +String(v).replace(',', '.');
      v = Number.isFinite(n) && n >= 0 && !(f === 'hauteur_m' && n > 300) ? n : null;
    } else v = String(v).trim().slice(0, t);
    o[f] = v;
  }
  return o;
}
// Plot sent as [[lng, lat], ...] (one polygon) or [[[lng, lat], ...], ...] (several polygons) -> GeoJSON text, or null
function ringGeoJSON(pts) {
  if (!Array.isArray(pts) || !pts.length) return null;
  const rings = Array.isArray(pts[0]) && Array.isArray(pts[0][0]) ? pts : [pts];
  if (rings.length > 50 || rings.reduce((t, r) => t + (Array.isArray(r) ? r.length : 0), 0) > 2000) return null;
  const out = [];
  for (const r of rings) {
    if (!Array.isArray(r) || r.length < 3) return null;
    const ring = r.map(p => [+(p && p[0]), +(p && p[1])]);
    if (ring.some(([x, y]) => !Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 180 || Math.abs(y) > 90)) return null;
    const [a, b] = [ring[0], ring[ring.length - 1]];
    if (a[0] !== b[0] || a[1] !== b[1]) ring.push([...a]);
    out.push([ring]);
  }
  return JSON.stringify(out.length === 1 ? { type: 'Polygon', coordinates: out[0] } : { type: 'MultiPolygon', coordinates: out });
}
const PLOT_SQL = (n) => `ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($${n}::text), 4326))`;
const okLatLng = (lat, lng) => Number.isFinite(+lat) && Number.isFinite(+lng) && Math.abs(+lat) <= 90 && Math.abs(+lng) <= 180;
const DOSSIER_SELECT = `
  SELECT x.dossier_id, x.numero_dossier, x.date_depot, x.proprietaire_nom, x.telephone, x.cni, x.nui, x.email, x.adresse,
         x.arrondissement, x.quartier, x.lieu_dit, x.titre_foncier, x.superficie_m2, x.nature_travaux, x.usage_bati,
         x.nombre_niveaux, x.hauteur_m, x.cout_estime, x.architecte, x.decision, x.date_decision, x.motif_decision, x.permis_id,
         x.numero_permis, x.observations, x.agent, x.date_creation, x.date_maj,
         ST_Y(x.geom) AS lat, ST_X(x.geom) AS lng,
         x.zone_code, x.zone_vocation, ST_AsGeoJSON(x.geom_parcelle, 9) AS parcelle_geojson, ST_AsGeoJSON(x.geom_batiment, 9) AS batiment_geojson,
         (SELECT COUNT(*) FROM document_scan d WHERE d.dossier_id = x.dossier_id)::int AS nb_docs
    FROM instruction.dossier x`;
const getDossier = async (id) => (await docQuery(`${DOSSIER_SELECT} WHERE x.dossier_id = $1`, [id])).r.rows[0];

app.get('/api/dossiers', requireStaff, async (req, res) => {
  try {
    const { r, where } = await docQuery(`${DOSSIER_SELECT} ORDER BY x.date_depot DESC, x.dossier_id DESC`);
    let rows = r.rows;
    if (where === 'local') rows = rows.map(d => ({ ...d, local: true }));
    else {
      // files saved in the local database when Supabase was out of reach, not sent yet: shown too (negative
      // number = local), read-only, with a button to send them to Supabase
      try {
        const known = new Set(rows.map(d => d.numero_dossier + '|' + d.proprietaire_nom));
        const loc = (await db.localQuery(`${DOSSIER_SELECT} WHERE x.cloud_id IS NULL AND x.decision <> 'Accordé' ORDER BY x.date_depot DESC`)).rows;
        rows = loc.filter(d => !known.has(d.numero_dossier + '|' + d.proprietaire_nom)).map(d => ({ ...d, dossier_id: -d.dossier_id, local: true })).concat(rows);
      } catch (e) { /* no local database, or no register in it */ }
    }
    res.json({ where, dossiers: rows });
  } catch (e) { res.status(500).json({ error: 'Registre des dossiers indisponible', details: errText(e) }); }
});
app.get('/api/citoyen/dossiers', requireRole('citoyen'), async (req, res) => {
  try {
    const { r } = await docQuery(`${DOSSIER_SELECT} WHERE x.dossier_id = ANY($1::int[]) ORDER BY x.date_depot DESC`, [req.user.dossiers || []]);
    res.json(r.rows.map(({ agent, observations, ...d }) => d));   // internal notes stay internal
  } catch (e) { res.json([]); }
});

// New file deposited (agent or administrator)
app.post('/api/dossiers', requireStaff, async (req, res) => {
  const d = cleanDossier(req.body);
  if (!d.proprietaire_nom) return res.status(400).json({ error: 'Le nom du propriétaire est obligatoire.' });
  const { lat, lng } = req.body || {};
  const cols = Object.keys(d), vals = Object.values(d);
  let geomSql = 'NULL';
  if (okLatLng(lat, lng)) { vals.push(+lng, +lat); geomSql = `ST_SetSRID(ST_MakePoint($${vals.length - 1}, $${vals.length}), 4326)`; }
  const plot = ringGeoJSON(req.body && req.body.parcelle);
  let plotSql = 'NULL';
  if (plot) { vals.push(plot); plotSql = PLOT_SQL(vals.length); if (geomSql === 'NULL') geomSql = `ST_PointOnSurface(${plotSql})`; }
  const bat = ringGeoJSON(req.body && req.body.batiment);
  let batSql = 'NULL';
  if (bat) { vals.push(bat); batSql = PLOT_SQL(vals.length); }
  vals.push(String(req.user.name || '').slice(0, 100));
  try {
    const r = await docQuery(`INSERT INTO instruction.dossier (${cols.concat(['geom', 'geom_parcelle', 'geom_batiment', 'agent']).join(', ')})
      VALUES (${cols.map((_, i) => '$' + (i + 1)).concat([geomSql, plotSql, batSql, '$' + vals.length]).join(', ')}) RETURNING dossier_id`, vals);
    const id = r.r.rows[0].dossier_id;
    // automatic file number when none was typed, e.g. D2026-00042
    if (!d.numero_dossier) await docQuery(`UPDATE instruction.dossier SET numero_dossier = 'D' || to_char(date_depot, 'YYYY') || '-' || lpad(dossier_id::text, 5, '0') WHERE dossier_id = $1`, [id]);
    logEvent(req, 'dossier déposé', null, `dossier ${id} · ${d.proprietaire_nom}`);
    const out = await getDossier(id);
    // saved in the local database only (Supabase out of reach): the app tells it and offers to send it later
    res.status(201).json(r.where === 'local' ? { ...out, local: true } : out);
  } catch (e) {
    res.status(/unique|duplicate/i.test(e.message) ? 409 : 500).json({ error: /unique|duplicate/i.test(e.message) ? 'Ce N° de dossier existe déjà.' : 'Enregistrement impossible', details: errText(e) });
  }
});

// Send to Supabase the files saved in the local database (with their scanned documents). Called by the
// button "☁️ Confirmer et envoyer dans Supabase". The local copy keeps the number it got in Supabase.
async function syncLocalDossiers(only) {
  await cloudQ('SELECT 1');                     // Supabase reachable? (else: error shown to the user)
  const fields = Object.keys(DOSSIER_FIELDS).concat(['decision', 'date_decision', 'motif_decision', 'agent', 'date_creation']);
  const loc = (await db.localQuery(`SELECT x.*, ST_AsGeoJSON(x.geom) AS g0, ST_AsGeoJSON(x.geom_parcelle) AS g1, ST_AsGeoJSON(x.geom_batiment) AS g2
      FROM instruction.dossier x WHERE x.cloud_id IS NULL AND x.decision <> 'Accordé' ${only ? 'AND x.dossier_id = $1' : ''} ORDER BY x.dossier_id`, only ? [only] : [])).rows;
  const done = [];
  for (const x of loc) {
    // already in Supabase (same number and same owner)? just link it
    let cid = x.numero_dossier ? ((await cloudQ(`SELECT dossier_id, proprietaire_nom FROM instruction.dossier WHERE numero_dossier = $1`, [x.numero_dossier])).rows[0] || null) : null;
    if (cid && cid.proprietaire_nom !== x.proprietaire_nom) cid = 'clash';
    let id;
    if (cid && cid !== 'clash') id = cid.dossier_id;
    else {
      const cols = fields.filter(f => f in x && x[f] !== null && x[f] !== undefined && !(f === 'numero_dossier' && cid === 'clash'));
      const vals = cols.map(f => x[f]);
      const geo = ['g0', 'g1', 'g2'].map(k => { if (!x[k]) return 'NULL'; vals.push(x[k]); return `ST_SetSRID(ST_GeomFromGeoJSON($${vals.length}::text), 4326)`; });
      id = (await cloudQ(`INSERT INTO instruction.dossier (${cols.concat(['geom', 'geom_parcelle', 'geom_batiment']).join(', ')})
          VALUES (${cols.map((_, i) => '$' + (i + 1)).concat(geo).join(', ')}) RETURNING dossier_id`, vals)).rows[0].dossier_id;
      if (!cols.includes('numero_dossier'))
        await cloudQ(`UPDATE instruction.dossier SET numero_dossier = 'D' || to_char(date_depot, 'YYYY') || '-' || lpad(dossier_id::text, 5, '0') WHERE dossier_id = $1`, [id]);
      // its scanned documents go with it
      const docs = (await db.localQuery(`SELECT type_document, nom_fichier, mime_type, taille_octets, contenu, commentaire, auteur, date_scan FROM document_scan WHERE dossier_id = $1`, [x.dossier_id])).rows;
      for (const d of docs) await cloudQ(`INSERT INTO document_scan (dossier_id, type_document, nom_fichier, mime_type, taille_octets, contenu, commentaire, auteur, date_scan)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [id, d.type_document, d.nom_fichier, d.mime_type, d.taille_octets, d.contenu, d.commentaire, d.auteur, d.date_scan]);
    }
    await db.localQuery(`UPDATE instruction.dossier SET cloud_id = $1 WHERE dossier_id = $2`, [id, x.dossier_id]);
    done.push({ local: x.dossier_id, cloud: id, numero: x.numero_dossier });
  }
  return done;
}
app.post('/api/dossiers/sync', requireStaff, async (req, res) => {
  try {
    const only = req.body && Number.isInteger(+req.body.id) && +req.body.id ? Math.abs(+req.body.id) : null;
    const done = await syncLocalDossiers(only);
    logEvent(req, 'dossiers envoyés dans Supabase', null, done.map(d => d.numero || d.local).join(', '));
    res.json({ sent: done });
  } catch (e) { res.status(503).json({ error: 'Supabase injoignable : réessayez quand la connexion revient.', details: errText(e) }); }
});

// Correct a file (also after authorisation, by the administrator: the permit follows)
app.put('/api/dossiers/:id', requireStaff, async (req, res) => {
  const id = parseInt(req.params.id, 10), d = cleanDossier(req.body);
  try {
    const cur = await getDossier(id);
    if (!cur) return res.status(404).json({ error: 'Dossier introuvable' });
    const granted = cur.decision === 'Accordé';
    if (granted && !(req.user && req.user.role === 'admin')) return res.status(403).json({ error: 'Dossier accordé : seul l\'administrateur peut le corriger.' });
    if ('proprietaire_nom' in d && !d.proprietaire_nom) return res.status(400).json({ error: 'Le nom du propriétaire est obligatoire.' });
    const sets = Object.keys(d).map((k, i) => `${k} = $${i + 2}`), vals = [id, ...Object.values(d)];
    const { lat, lng } = req.body || {};
    if (okLatLng(lat, lng)) { vals.push(+lng, +lat); sets.push(`geom = ST_SetSRID(ST_MakePoint($${vals.length - 1}, $${vals.length}), 4326)`); }
    else if (lat === null) sets.push('geom = NULL');
    const plot = ringGeoJSON(req.body && req.body.parcelle);
    if (plot) { vals.push(plot); sets.push(`geom_parcelle = ${PLOT_SQL(vals.length)}`); }
    else if (req.body && req.body.parcelle === null) sets.push('geom_parcelle = NULL');
    const bat = ringGeoJSON(req.body && req.body.batiment);
    if (bat) { vals.push(bat); sets.push(`geom_batiment = ${PLOT_SQL(vals.length)}`); }
    else if (req.body && req.body.batiment === null) sets.push('geom_batiment = NULL');
    sets.push('date_maj = now()');
    await docQuery(`UPDATE instruction.dossier SET ${sets.join(', ')} WHERE dossier_id = $1`, vals);
    // accorded file: the same correction goes to the permit, its propriétaire and its parcel in Supabase
    let permit = null;
    if (granted && cur.permis_id) {
      const geom = {};
      if (plot) geom.parcelle = plot; else if (req.body && req.body.parcelle === null) geom.parcelle = null;
      if (bat) geom.batiment = bat; else if (req.body && req.body.batiment === null) geom.batiment = null;
      const pick = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
      const body = {
        permis: pick({ date_depot: d.date_depot, arrondissement: d.arrondissement, nature_travaux: d.nature_travaux, usage_bati: d.usage_bati,
          nombre_planchers: d.nombre_niveaux, hauteur_construction: d.hauteur_m, architecte_responsable: d.architecte }),
        proprietaire: pick({ nom_complet: d.proprietaire_nom, nui: d.nui, telephone: d.telephone, email: d.email, adresse: d.adresse, cni: d.cni }),
        parcelle: pick({ quartier: d.quartier, lieu_dit: d.lieu_dit, titre_foncier: d.titre_foncier })
      };
      try { permit = await editPermit(req, cur.permis_id, body, { fromDossier: true, geom, dossier: { ...cur, ...d } }); }
      catch (e) { permit = { error: e.message || errText(e) }; }
    }
    res.json({ ...(await getDossier(id)), permit_update: permit });
  } catch (e) { res.status(/unique|duplicate/i.test(e.message) ? 409 : 500).json({ error: /unique|duplicate/i.test(e.message) ? 'Ce N° de dossier existe déjà.' : 'Modification impossible', details: errText(e) }); }
});

// Decision without a permit: stand-by or refused (administrator)
app.put('/api/dossiers/:id/decision', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10), { decision, motif = null, date_decision = null } = req.body || {};
  if (!['En attente', 'Refusé'].includes(decision)) return res.status(400).json({ error: 'Décision : En attente ou Refusé (pour accorder, utilisez « Accorder le permis »).' });
  if (decision === 'Refusé' && !String(motif || '').trim()) return res.status(400).json({ error: 'Indiquez le motif du refus.' });
  try {
    const cur = await getDossier(id);
    if (!cur) return res.status(404).json({ error: 'Dossier introuvable' });
    if (cur.decision === 'Accordé') return res.status(409).json({ error: 'Ce dossier est déjà accordé et transféré dans Supabase.' });
    // $2 typed once (varchar) everywhere: used both as a column value and in a comparison, PostgreSQL otherwise
    // stops with "inconsistent types deduced for parameter $2"
    await docQuery(`UPDATE instruction.dossier SET decision = $2::varchar, motif_decision = $3::varchar,
        date_decision = CASE WHEN $2::varchar = 'En attente' THEN NULL ELSE COALESCE($4::date, CURRENT_DATE) END, date_maj = now()
      WHERE dossier_id = $1`, [id, decision, motif ? String(motif).slice(0, 500) : null, /^\d{4}-\d{2}-\d{2}$/.test(date_decision || '') ? date_decision : null]);
    logEvent(req, decision === 'Refusé' ? 'dossier refusé' : 'dossier remis en attente', null, `${cur.numero_dossier}${motif ? ' — ' + motif : ''}`);
    res.json(await getDossier(id));
  } catch (e) { res.status(500).json({ error: 'Enregistrement impossible', details: errText(e) }); }
});

// AUTHORISATION: the file becomes a building permit in the main tables of Supabase
app.post('/api/dossiers/:id/accorder', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { numero_permis, arrete_number = null, observation = null } = req.body || {};
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body && req.body.date_decision || '') ? req.body.date_decision : new Date().toISOString().slice(0, 10);
  if (!String(numero_permis || '').trim()) return res.status(400).json({ error: 'Le N° du permis de construire est obligatoire.' });
  const num = String(numero_permis).trim().slice(0, 60);
  let d;
  try { d = await getDossier(id); } catch (e) { return res.status(500).json({ error: 'Registre des dossiers indisponible', details: errText(e) }); }
  if (!d) return res.status(404).json({ error: 'Dossier introuvable' });
  if (d.decision === 'Accordé') return res.status(409).json({ error: 'Ce dossier est déjà accordé (permis ' + (d.numero_permis || '') + ').' });
  const C = cloudQ;
  try {
    const dup = await C('SELECT permis_id FROM permis_construire WHERE upper(numero_permis) = upper($1) LIMIT 1', [num]);
    if (dup.rows.length) return res.status(409).json({ error: `Le permis N° ${num} existe déjà dans Supabase.` });
    // 1. the propriétaire: the same person if his NUI or CNI is already known, otherwise a new line
    let owner = null;
    if (d.nui) owner = (await C('SELECT * FROM proprietaire WHERE upper(nui) = upper($1) LIMIT 1', [d.nui])).rows[0];
    if (!owner && d.cni) owner = (await C('SELECT * FROM proprietaire WHERE upper(cni) = upper($1) LIMIT 1', [d.cni])).rows[0];
    if (!owner) owner = (await C(`INSERT INTO proprietaire (nom_complet, nui, telephone, email, adresse, cni)
        VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`, [d.proprietaire_nom, d.nui, d.telephone, d.email, d.adresse, d.cni])).rows[0];
    // 2. the parcel, from the boundary marks typed in the file (largest polygon, in UTM 32N like the other parcels).
    //    Without bornes in the file, the parcel is drawn later in QGIS and linked by parcelle_id, as before.
    let parcel = null;
    if (d.parcelle_geojson) {
      try {
        let plotNo = ('DOS-' + (d.numero_dossier || id)).slice(0, 40);
        if ((await C('SELECT 1 FROM parcelle WHERE plot_no = $1', [plotNo])).rows.length) plotNo = (plotNo + '-' + Date.now().toString(36)).slice(0, 50);
        let tf = d.titre_foncier ? String(d.titre_foncier).slice(0, 30) : null;
        if (tf && (await C('SELECT 1 FROM parcelle WHERE titre_foncier = $1', [tf])).rows.length) tf = null;   // the title is unique in the table
        parcel = (await C(`INSERT INTO parcelle (proprietaire_id, plot_no, arrondissement, quartier, lieu_dit, cadastral_area, titre_foncier, geom)
            SELECT $1, $2, $3, $4, $5, $6, $7, g.geom
              FROM ST_Dump(ST_Transform(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($8::text), 4326)), 32632)) AS g
             WHERE GeometryType(g.geom) = 'POLYGON' ORDER BY ST_Area(g.geom) DESC LIMIT 1
          RETURNING *, ST_AsText(geom) AS wkt`,
          [owner.proprietaire_id, plotNo, d.arrondissement ? String(d.arrondissement).slice(0, 30) : null, d.quartier ? String(d.quartier).slice(0, 50) : null,
           d.lieu_dit ? String(d.lieu_dit).slice(0, 80) : null, d.superficie_m2 ? String(d.superficie_m2).slice(0, 50) : null, tf,
           typeof d.parcelle_geojson === 'string' ? d.parcelle_geojson : JSON.stringify(d.parcelle_geojson)])).rows[0] || null;
      } catch (e) { console.warn('Accorder: parcel not created from the bornes:', e.message); parcel = null; }
    }
    // 3. the building permit, linked to its parcel when there is one, with the footprint of the building(s)
    //    (UTM 32N). If the column only takes ONE polygon, the largest building is kept and a note is returned.
    let permit, buildingNote = null, bSql = 'NULL';
    const bText = d.batiment_geojson ? (typeof d.batiment_geojson === 'string' ? d.batiment_geojson : JSON.stringify(d.batiment_geojson)) : null;
    if (bText) {
      const base = `ST_CollectionExtract(ST_Transform(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($12::text), 4326)), 32632), 3)`;
      let gt = 'GEOMETRY';
      try { gt = String(((await C(`SELECT type FROM geometry_columns WHERE f_table_name = 'permis_construire' AND f_geometry_column = 'geom' LIMIT 1`)).rows[0] || {}).type || 'GEOMETRY').toUpperCase(); } catch (e) {}
      let parts = 1; try { const g = JSON.parse(bText); parts = g.type === 'MultiPolygon' ? g.coordinates.length : 1; } catch (e) {}
      if (gt === 'POLYGON') {
        bSql = `(SELECT g.geom FROM ST_Dump(${base}) g ORDER BY ST_Area(g.geom) DESC LIMIT 1)`;
        if (parts > 1) buildingNote = `La colonne permis_construire.geom n'accepte encore qu'un polygone (la conversion automatique au démarrage n'a pas pu se faire : voir la console du serveur) : seul le plus grand des ${parts} bâtiments est enregistré. Redémarrez le serveur pour réessayer.`;
      } else if (gt === 'MULTIPOLYGON') bSql = `ST_Multi(${base})`;
      else bSql = `(SELECT CASE WHEN ST_NumGeometries(x) = 1 THEN ST_GeometryN(x, 1) ELSE x END FROM (SELECT ${base} AS x) b)`;
    }
    const permitSql = (withGeom) => `INSERT INTO permis_construire (proprietaire_id, numero_permis, arrondissement, arrete_number,
            nature_travaux, usage_bati, nombre_planchers, hauteur_construction, status, input_database_date, issue_date, date_depot, dossier_id, parcelle_id, geom)
          VALUES ($1, $2, $3, $4, $5, $6, $7, ${Number.isFinite(parseFloat(d.hauteur_m)) ? +parseFloat(d.hauteur_m).toFixed(2) : 'NULL'}, 'Délivré', CURRENT_DATE, $8, $9, $10, $11, ${withGeom ? bSql : 'NULL'}) RETURNING *, ST_AsText(geom) AS bwkt`;
    const permitVals = [owner.proprietaire_id, num, d.arrondissement, arrete_number ? String(arrete_number).slice(0, 60) : null,
         d.nature_travaux, d.usage_bati, d.nombre_niveaux, date, d.date_depot, id, parcel ? parcel.parcelle_id : null];
    try {
      try { permit = (await C(permitSql(!!bText), bText ? [...permitVals, bText] : permitVals)).rows[0]; }
      catch (e) {
        if (!bText) throw e;
        // footprint refused (type of the column…): the permit is still created, without the footprint
        permit = (await C(permitSql(false), permitVals)).rows[0];
        buildingNote = 'Emprise du bâtiment non enregistrée (' + e.message.split('\n')[0] + ') : dessinez-la dans QGIS.';
      }
    } catch (e) {
      if (parcel) await C('DELETE FROM parcelle WHERE parcelle_id = $1', [parcel.parcelle_id]).catch(() => {});   // no orphan parcel
      throw e;
    }
    // 4. the file keeps the link; its scanned documents follow the permit
    await docQuery(`UPDATE instruction.dossier SET decision = 'Accordé', date_decision = $2, permis_id = $3, numero_permis = $4,
        motif_decision = $5, date_maj = now() WHERE dossier_id = $1`, [id, date, permit.permis_id, num, observation ? String(observation).slice(0, 500) : null]);
    await docQuery('UPDATE document_scan SET permis_id = $1 WHERE dossier_id = $2', [permit.permis_id, id]).catch(() => {});
    // 5. same lines (same numbers) in the local database, when it is reachable
    let local = false;
    try {
      await db.localQuery(`INSERT INTO proprietaire (proprietaire_id, nom_complet, nui, telephone, email, adresse, cni)
        VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (proprietaire_id) DO NOTHING`,
        [owner.proprietaire_id, owner.nom_complet, owner.nui, owner.telephone, owner.email, owner.adresse, owner.cni]);
      if (parcel) await db.localQuery(`INSERT INTO parcelle (parcelle_id, proprietaire_id, plot_no, arrondissement, quartier, lieu_dit, cadastral_area, titre_foncier, geom)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ST_GeomFromText($9, 32632)) ON CONFLICT (parcelle_id) DO NOTHING`,
        [parcel.parcelle_id, owner.proprietaire_id, parcel.plot_no, parcel.arrondissement, parcel.quartier, parcel.lieu_dit, parcel.cadastral_area, parcel.titre_foncier, parcel.wkt]);
      await db.localQuery(`INSERT INTO permis_construire (permis_id, proprietaire_id, numero_permis, arrondissement, arrete_number,
          nature_travaux, usage_bati, nombre_planchers, status, input_database_date, issue_date, date_depot, dossier_id, parcelle_id, geom)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, ST_GeomFromText($15::text, 32632)) ON CONFLICT (permis_id) DO NOTHING`,
        [permit.permis_id, owner.proprietaire_id, num, permit.arrondissement, permit.arrete_number, permit.nature_travaux,
         permit.usage_bati, permit.nombre_planchers, permit.status, permit.input_database_date, permit.issue_date, permit.date_depot, id, permit.parcelle_id, permit.bwkt || null]);
      local = true;
    } catch (e) { /* no local database (Render) or offline: "Copier la base locale" / migrate keeps them in step later */ }
    logEvent(req, 'dossier accordé → permis', permit.permis_id, `${d.numero_dossier} → permis ${num}${parcel ? ' (parcelle ' + parcel.plot_no + ')' : ''}`);
    res.json({ dossier: await getDossier(id), permis_id: permit.permis_id, proprietaire_id: owner.proprietaire_id, parcelle_id: parcel ? parcel.parcelle_id : null,
      parcel_created: !!parcel, building_created: !!permit.bwkt, building_note: buildingNote, saved_cloud: true, saved_local: local });
  } catch (e) {
    res.status(503).json({ error: 'Supabase injoignable ou refus de la base : le permis n\'a pas été créé. Réessayez quand la connexion revient.', details: errText(e) });
  }
});

// =====================================================================
// CANCELLING A PERMIT ALREADY GRANTED (administrator only)
//  • 🚫 Retrait / annulation (décision du Maire): the permit STAYS in the tables, marked « Annulé » with the date,
//    the reason and the arrêté. It can be restored (↺ Rétablir) if needed.
//  • ↩️ Annuler l'accord (erreur de saisie): only for a permit created from the register. The permit (and the parcel
//    made from the bornes of the file) are removed from the main tables, a full copy is kept in permis_supprime,
//    the scanned documents stay with the file, and the file goes back to « En attente » to be decided again.
// =====================================================================

// =====================================================================
// DEROGATIONS AND ZONE CHANGES (administrator)
//  A plot in a non-constructible zone becomes constructible only through a legal act, kept with its reference:
//   - a DEROGATION for one plot: granted by the Minister in charge of urbanism on the reasoned opinion of the Mayor
//     (law 2004/003, art. 24); the zone stays as it is, the plot gets an exception;
//   - a REVISION of the POS for a whole zone: approved by arrêté préfectoral after deliberation of the municipal
//     council (art. 39); the type of the zone itself is changed.
//  Nothing is changed without the number and the date of the act; the history keeps the old values.
// =====================================================================
const DEROG_NATURES = ['Dérogation', 'Révision du POS', 'Décision de justice', 'Autre acte'];
const clip = (v, n) => (v === undefined || v === null || String(v).trim() === '' ? null : String(v).trim().slice(0, n));
const isoOk = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '').slice(0, 10)) ? String(v).slice(0, 10) : null;

app.get('/api/derogations', requireStaff, async (req, res) => {
  const pid = parseInt(req.query.parcelle_id, 10), did = parseInt(req.query.dossier_id, 10);
  try {
    const r = await cloudQ(`SELECT derogation_id, parcelle_id, dossier_id, nature, autorite, acte_numero, acte_date, avis_maire_ref, motif, etude_technique,
        vocation_accordee, ces, cos, hauteur, statut, date_retrait, motif_retrait, saisi_par, date_saisie
      FROM derogation WHERE ($1::int IS NULL OR parcelle_id = $1) AND ($2::int IS NULL OR dossier_id = $2)
      ORDER BY date_saisie DESC LIMIT 100`, [Number.isInteger(pid) ? pid : null, Number.isInteger(did) ? did : null]);
    res.json(r.rows);
  } catch (e) { res.json([]); }
});

app.post('/api/derogations', requireAdmin, async (req, res) => {
  const b = req.body || {}, who = String(req.user && req.user.name || 'Administrateur').slice(0, 100);
  const pid = parseInt(b.parcelle_id, 10), did = parseInt(b.dossier_id, 10);
  const d = {
    nature: DEROG_NATURES.includes(b.nature) ? b.nature : 'Dérogation',
    autorite: clip(b.autorite, 120), acte_numero: clip(b.acte_numero, 80), acte_date: isoOk(b.acte_date),
    avis_maire_ref: clip(b.avis_maire_ref, 120), motif: clip(b.motif, 2000), etude_technique: clip(b.etude_technique, 250),
    vocation_accordee: clip(b.vocation_accordee, 150), ces: clip(b.ces, 30), cos: clip(b.cos, 30), hauteur: clip(b.hauteur, 30)
  };
  if (!Number.isInteger(pid) && !Number.isInteger(did)) return res.status(400).json({ error: 'Indiquez la parcelle ou le dossier concerné.' });
  if (!d.autorite || !d.acte_numero || !d.acte_date || !d.motif)
    return res.status(400).json({ error: "L'autorité, le numéro et la date de l'acte, et le motif sont obligatoires : sans acte légal, la zone ne peut pas être changée." });
  if (b.confirme !== true) return res.status(400).json({ error: "Confirmez que l'acte a été signé par l'autorité compétente." });
  try {
    // the shape of the exception: the parcel, or the plot drawn in the file
    const geoSql = Number.isInteger(pid)
      ? `(SELECT (SELECT g.geom FROM ST_Dump(ST_MakeValid(pa.geom)) g WHERE GeometryType(g.geom) = 'POLYGON' ORDER BY ST_Area(g.geom) DESC LIMIT 1) FROM parcelle pa WHERE pa.parcelle_id = $14)`
      : `(SELECT (SELECT g.geom FROM ST_Dump(ST_Transform(ST_MakeValid(x.geom_parcelle), 32632)) g WHERE GeometryType(g.geom) = 'POLYGON' ORDER BY ST_Area(g.geom) DESC LIMIT 1) FROM instruction.dossier x WHERE x.dossier_id = $14)`;
    const vals = [Number.isInteger(pid) ? pid : null, Number.isInteger(did) ? did : null, d.nature, d.autorite, d.acte_numero, d.acte_date, d.avis_maire_ref,
      d.motif, d.etude_technique, d.vocation_accordee, d.ces, d.cos, d.hauteur, Number.isInteger(pid) ? pid : did, who];
    const r = (await cloudQ(`INSERT INTO derogation (parcelle_id, dossier_id, nature, autorite, acte_numero, acte_date, avis_maire_ref, motif, etude_technique,
        vocation_accordee, ces, cos, hauteur, geom, saisi_par)
      VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, $9, $10, $11, $12, $13, ${geoSql}, $15)
      RETURNING derogation_id, ST_AsText(geom) AS wkt`, vals)).rows[0];
    if (!r.wkt) {
      await cloudQ('DELETE FROM derogation WHERE derogation_id = $1', [r.derogation_id]);
      return res.status(400).json({ error: Number.isInteger(pid) ? "Cette parcelle n'a pas de forme dessinée." : "Ce dossier n'a pas encore de bornes : saisissez d'abord la parcelle." });
    }
    await db.localQuery(`INSERT INTO derogation (derogation_id, parcelle_id, dossier_id, nature, autorite, acte_numero, acte_date, avis_maire_ref, motif, etude_technique,
        vocation_accordee, ces, cos, hauteur, geom, saisi_par)
      VALUES ($16, $1, $2, $3, $4, $5, $6::date, $7, $8, $9, $10, $11, $12, $13, ST_GeomFromText($14, 32632), $15) ON CONFLICT (derogation_id) DO NOTHING`,
      [...vals.slice(0, 13), r.wkt, who, r.derogation_id]).catch(() => {});
    microClear();
    logEvent(req, 'dérogation enregistrée', null, `${d.nature} ${d.acte_numero} du ${d.acte_date} – ${Number.isInteger(pid) ? 'parcelle ' + pid : 'dossier ' + did}`);
    res.json({ ok: true, derogation_id: r.derogation_id });
  } catch (e) { res.status(500).json({ error: "Enregistrement de l'acte impossible", details: errText(e) }); }
});

app.post('/api/derogations/:id/retirer', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10), motif = clip(req.body && req.body.motif, 2000);
  if (!motif) return res.status(400).json({ error: 'Indiquez pourquoi l\'acte est retiré (annulation, erreur de saisie…).' });
  try {
    const r = await writeBoth(`UPDATE derogation SET statut = 'Retirée', date_retrait = now(), motif_retrait = $2 WHERE derogation_id = $1 AND statut = 'Active'`, [id, motif]);
    microClear();
    logEvent(req, 'dérogation retirée', null, `n° ${id} : ${motif}`);
    res.json({ ok: true, changed: r && r.cloud ? r.cloud.rowCount : null });
  } catch (e) { res.status(500).json({ error: 'Retrait impossible', details: errText(e) }); }
});

// change of a zone of the POS / PDU after a revision
const ZONE_TABLE = { POS: 'Zonage_pos', PDU: 'Zonage_pduy' };
const ZONE_FIELDS = { Code: 30, Vocation_1: 150, CES: 30, COS: 30, Hauteur_m_: 30 };
app.get('/api/zones/:couche/:id', requireStaff, async (req, res) => {
  const t = ZONE_TABLE[String(req.params.couche).toUpperCase()], id = parseInt(req.params.id, 10);
  if (!t || !Number.isInteger(id)) return res.status(400).json({ error: 'Zone inconnue' });
  try {
    const z = (await queryWithLocalFirst(`SELECT id, "Code", "Vocation_1", "CES", "COS", "Hauteur_m_", ROUND((ST_Area(geom) / 10000)::numeric, 2) AS ha FROM "${t}" WHERE id = $1`, [id])).rows[0];
    if (!z) return res.status(404).json({ error: 'Zone introuvable' });
    const h = await cloudQ('SELECT avant, apres, autorite, acte_numero, acte_date, motif, auteur, date_modif FROM zone_modification WHERE couche = $1 AND zone_id = $2 ORDER BY date_modif DESC LIMIT 30',
      [String(req.params.couche).toUpperCase(), id]).then(r => r.rows).catch(() => []);
    const n = await queryWithLocalFirst(`SELECT COUNT(*)::int AS n FROM parcelle pa, "${t}" z WHERE z.id = $1 AND ST_Intersects(z.geom, ST_PointOnSurface(pa.geom))`, [id]).then(r => r.rows[0].n).catch(() => null);
    res.json({ zone: z, historique: h, parcelles: n });
  } catch (e) { res.status(500).json({ error: 'Lecture de la zone impossible', details: errText(e) }); }
});
app.put('/api/zones/:couche/:id', requireAdmin, async (req, res) => {
  const couche = String(req.params.couche).toUpperCase(), t = ZONE_TABLE[couche], id = parseInt(req.params.id, 10), b = req.body || {};
  if (!t || !Number.isInteger(id)) return res.status(400).json({ error: 'Zone inconnue' });
  const acte = { autorite: clip(b.autorite, 120), acte_numero: clip(b.acte_numero, 80), acte_date: isoOk(b.acte_date), motif: clip(b.motif, 2000) };
  if (!acte.autorite || !acte.acte_numero || !acte.acte_date || !acte.motif)
    return res.status(400).json({ error: "L'autorité, le numéro et la date de l'arrêté, et le motif sont obligatoires pour modifier une zone." });
  if (b.confirme !== true) return res.status(400).json({ error: "Confirmez que la révision a été approuvée par l'autorité compétente." });
  try {
    const cur = (await queryWithLocalFirst(`SELECT "Code", "Vocation_1", "CES", "COS", "Hauteur_m_" FROM "${t}" WHERE id = $1`, [id])).rows[0];
    if (!cur) return res.status(404).json({ error: 'Zone introuvable' });
    const d = {};
    for (const [f, n] of Object.entries(ZONE_FIELDS)) if (f in (b.zone || {})) { const v = clip(b.zone[f], n); if (String(v ?? '') !== String(cur[f] ?? '')) d[f] = v; }
    if (!Object.keys(d).length) return res.json({ ok: true, changed: 0 });
    if ('Vocation_1' in d && !d.Vocation_1) return res.status(400).json({ error: 'La vocation de la zone ne peut pas être vide.' });
    const ks = Object.keys(d);
    // each column keeps its own type (text or number): the new value is cast to it
    const types = (await cloudQ(`SELECT column_name, udt_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`, [t])).rows;
    const ty = (k) => ((types.find(x => x.column_name === k) || {}).udt_name || 'text');
    for (const k of ks) if (/^(int|float|numeric)/.test(ty(k)) && d[k] !== null && !Number.isFinite(+String(d[k]).replace(',', '.')))
      return res.status(400).json({ error: `« ${k} » est un nombre dans cette couche (ex. 0.4), pas « ${d[k]} ».` });
    const val = (k) => (d[k] !== null && /^(int|float|numeric)/.test(ty(k)) ? String(d[k]).replace(',', '.') : d[k]);
    await writeBoth(`UPDATE "${t}" SET ${ks.map((k, i) => `"${k}" = $${i + 2}::${ty(k)}`).join(', ')} WHERE id = $1`, [id, ...ks.map(val)]);
    const avant = Object.fromEntries(ks.map(k => [k, cur[k] ?? null]));
    await writeBoth(`INSERT INTO zone_modification (couche, zone_id, avant, apres, autorite, acte_numero, acte_date, motif, auteur) VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8, $9)`,
      [couche, id, JSON.stringify(avant), JSON.stringify(d), acte.autorite, acte.acte_numero, acte.acte_date, acte.motif, String(req.user && req.user.name || 'Administrateur').slice(0, 100)]).catch(e => console.warn('zone_modification:', e.message));
    microClear();
    logEvent(req, 'zone modifiée', null, `${couche} ${id} (${cur.Code}) : ${ks.join(', ')} – ${acte.acte_numero}`);
    res.json({ ok: true, changed: ks.length, avant, apres: d });
  } catch (e) { res.status(500).json({ error: 'Modification de la zone impossible', details: errText(e) }); }
});

// =====================================================================
// CORRECTING A PERMIT AFTER IT WAS GRANTED (administrator)
//  Any field of the permit, of its propriétaire and of its parcel can be corrected at any time
//  (wrong name, wrong N°, wrong date…). The old and new values are kept in permis_modification.
//  The change is written in Supabase and in the local database; the file of origin follows.
// =====================================================================
// The columns that can be corrected are read from the database itself (information_schema): EVERY column
// of the tables is editable, except the keys (…_id), the geometries (edited with the bornes / QGIS), the columns
// computed by the database, and the cancellation fields (managed by 🚫 Annuler / ↺ Rétablir).
const EDIT_GROUPS = [
  { key: 'permis', table: 'permis_construire', title: 'Permis de construire' },
  { key: 'proprietaire', table: 'proprietaire', title: 'Propriétaire (titulaire du permis)' },
  { key: 'terrain', table: 'proprietaire', title: 'Propriétaire du terrain (parcelle)' },
  { key: 'personne', table: 'personne', title: 'Demandeur' },
  { key: 'parcelle', table: 'parcelle', title: 'Parcelle' },
  { key: 'cu', table: 'certificat_urbanisme', title: "Certificat d'urbanisme" }
];
const EDIT_SKIP = /(^|_)id$|^geom|^superficie_calculee$|^(date|motif|arrete)_annulation$|^annule_par$|code_personnel|mot_de_passe|password|hash|secret|token/i;
const COLS = new Map();
async function editableCols(table) {
  const c = COLS.get(table);
  if (c && Date.now() - c.t < 600000) return c.cols;
  const r = await cloudQ(`SELECT column_name AS name, data_type, udt_name, character_maximum_length AS maxlen
      FROM information_schema.columns
     WHERE table_schema = current_schema() AND table_name = $1 AND is_generated = 'NEVER' AND COALESCE(is_identity, 'NO') = 'NO'
       AND data_type NOT IN ('USER-DEFINED', 'ARRAY', 'bytea', 'json', 'jsonb')
     ORDER BY ordinal_position`, [table]);
  const cols = r.rows.filter(x => !EDIT_SKIP.test(x.name));
  COLS.set(table, { t: Date.now(), cols });
  return cols;
}
const kindOf = (c) => /^(int|numeric|float|decimal)/.test(c.udt_name) ? 'num' : c.udt_name === 'date' ? 'date'
  : c.udt_name === 'bool' ? 'bool' : /^timestamp/.test(c.udt_name) ? 'ts' : 'text';
function cleanValue(c, v) {
  if (v === '' || v === null || v === undefined) return null;
  const k = kindOf(c);
  if (k === 'date') { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v).slice(0, 10))) throw Object.assign(new Error(`« ${c.name} » : date invalide.`), { status: 400 }); return String(v).slice(0, 10); }
  if (k === 'num') {
    const n = +String(v).replace(',', '.').replace(/\s/g, '');
    if (!Number.isFinite(n)) throw Object.assign(new Error(`« ${c.name} » : un nombre est attendu.`), { status: 400 });
    if (/^int/.test(c.udt_name) && !Number.isInteger(n)) throw Object.assign(new Error(`« ${c.name} » : un nombre entier est attendu.`), { status: 400 });
    return n;
  }
  if (k === 'bool') return v === true || /^(true|oui|1|yes)$/i.test(String(v));
  const t = String(v).trim();
  return c.maxlen ? t.slice(0, c.maxlen) : t.slice(0, 5000);
}
const same = (cur, v) => {
  if (v === null) return cur === null || cur === undefined || cur === '';
  if (typeof v === 'number') return cur !== null && cur !== undefined && cur !== '' && +cur === v;
  if (typeof v === 'boolean') return cur === v;
  return String(cur ?? '').slice(0, /^\d{4}-\d{2}-\d{2}$/.test(v) ? 10 : undefined) === v;
};
// current rows of the permit and of every linked table
async function permitFiche(id) {
  const C = cloudQ;
  const one = async (sql, v) => (v === null || v === undefined ? null : ((await C(sql, [v])).rows[0] || {}).j || null);
  const P = await one(`SELECT to_jsonb(bp) - 'geom' AS j FROM permis_construire bp WHERE bp.permis_id = $1`, id);
  if (!P) throw Object.assign(new Error('Permis introuvable dans Supabase'), { status: 404 });
  const ownerId = P.proprietaire_id || P.personne_id || null;
  const A = await one(`SELECT to_jsonb(pa) - 'geom' AS j FROM parcelle pa WHERE pa.parcelle_id = $1`, P.parcelle_id);
  const rows = {
    permis: { pk: 'permis_id', id, row: P },
    proprietaire: { pk: 'proprietaire_id', id: ownerId, row: await one('SELECT to_jsonb(o) AS j FROM proprietaire o WHERE o.proprietaire_id = $1', ownerId) },
    terrain: { pk: 'proprietaire_id', id: A && A.proprietaire_id, row: null },
    personne: { pk: 'personne_id', id: P.personne_id, row: await one('SELECT to_jsonb(x) AS j FROM personne x WHERE x.personne_id = $1', P.personne_id).catch(() => null) },
    parcelle: { pk: 'parcelle_id', id: P.parcelle_id, row: A },
    cu: { pk: 'cu_id', id: P.cu_id, row: await one('SELECT to_jsonb(x) AS j FROM certificat_urbanisme x WHERE x.cu_id = $1', P.cu_id).catch(() => null) }
  };
  // the land owner is shown apart only when it is another person than the permit holder
  if (A && A.proprietaire_id && A.proprietaire_id !== ownerId) rows.terrain.row = await one('SELECT to_jsonb(o) AS j FROM proprietaire o WHERE o.proprietaire_id = $1', A.proprietaire_id);
  return { P, ownerId, rows };
}

// geometry of the file (WGS84 GeoJSON) -> SQL for the parcel / the building in UTM 32N
const PLOT_UTM = (i) => `(SELECT g.geom FROM ST_Dump(ST_Transform(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($${i}::text), 4326)), 32632)) g
    WHERE GeometryType(g.geom) = 'POLYGON' ORDER BY ST_Area(g.geom) DESC LIMIT 1)`;
async function buildingUtmSql(C, i) {
  const base = `ST_CollectionExtract(ST_Transform(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($${i}::text), 4326)), 32632), 3)`;
  let gt = 'GEOMETRY';
  try { gt = String(((await C(`SELECT type FROM geometry_columns WHERE f_table_name = 'permis_construire' AND f_geometry_column = 'geom' LIMIT 1`)).rows[0] || {}).type || 'GEOMETRY').toUpperCase(); } catch (e) {}
  if (gt === 'POLYGON') return `(SELECT g.geom FROM ST_Dump(${base}) g ORDER BY ST_Area(g.geom) DESC LIMIT 1)`;
  if (gt === 'MULTIPOLYGON') return `ST_Multi(${base})`;
  return `(SELECT CASE WHEN ST_NumGeometries(x) = 1 THEN ST_GeometryN(x, 1) ELSE x END FROM (SELECT ${base} AS x) b)`;
}
const geoText = (g) => (g ? (typeof g === 'string' ? g : JSON.stringify(g)) : null);

// opts.geom = { parcelle: GeoJSON | null | undefined, batiment: … } (from a file of the register)
// opts.fromDossier = true: the file was already updated by the caller
async function editPermit(req, id, body, opts = {}) {
  const C = cloudQ, who = String(req.user && req.user.name || 'Administrateur').slice(0, 100);
  const { P, ownerId, rows } = await permitFiche(id);
  const avant = {}, apres = {}, notes = [], diff = {};
  // 0. keep only real columns, with the right type, and only what changed
  for (const g of EDIT_GROUPS) {
    const b = body && body[g.key];
    if (!b || typeof b !== 'object') continue;
    const cols = await editableCols(g.table).catch(() => []), cur = rows[g.key].row;
    if (!cur && !(g.key === 'proprietaire')) continue;
    const d = {};
    for (const [k, v] of Object.entries(b)) {
      const c = cols.find(x => x.name === k); if (!c) continue;
      const nv = cleanValue(c, v);
      if (!same(cur ? cur[k] : null, nv)) d[k] = { v: nv, cast: c.udt_name };
    }
    if (Object.keys(d).length) diff[g.key] = d;
  }
  const dp = diff.permis || {}, dO = diff.proprietaire || {}, dA = diff.parcelle || {};
  if (dp.numero_permis && !dp.numero_permis.v) throw Object.assign(new Error('Le N° du permis ne peut pas être vide.'), { status: 400 });
  if (dO.nom_complet && !dO.nom_complet.v) throw Object.assign(new Error('Le nom du propriétaire ne peut pas être vide.'), { status: 400 });
  if (dp.numero_permis && (await C('SELECT 1 FROM permis_construire WHERE upper(numero_permis) = upper($1) AND permis_id <> $2 LIMIT 1', [dp.numero_permis.v, id])).rows.length)
    throw Object.assign(new Error(`Le permis N° ${dp.numero_permis.v} existe déjà.`), { status: 409 });
  if (dA.titre_foncier && dA.titre_foncier.v && (await C('SELECT 1 FROM parcelle WHERE titre_foncier = $1 AND parcelle_id <> $2 LIMIT 1', [dA.titre_foncier.v, P.parcelle_id])).rows.length)
    throw Object.assign(new Error(`Le titre foncier ${dA.titre_foncier.v} est déjà celui d'une autre parcelle.`), { status: 409 });
  const upd = async (table, key, keyVal, d) => {
    const ks = Object.keys(d); if (!ks.length || keyVal === null || keyVal === undefined) return;
    await writeBoth(`UPDATE ${table} SET ${ks.map((k, i) => `"${k}" = $${i + 2}::${d[k].cast}`).join(', ')} WHERE ${key} = $1`, [keyVal, ...ks.map(k => d[k].v)]);
  };
  const note = (gk, d, cur) => { for (const k of Object.keys(d)) { avant[gk + '.' + k] = cur ? cur[k] ?? null : null; apres[gk + '.' + k] = d[k].v; } };
  // 1. the propriétaire (a new one is created if the permit had none)
  if (Object.keys(dO).length) {
    if (rows.proprietaire.row) {
      await upd('proprietaire', 'proprietaire_id', ownerId, dO);
      const n = (await C('SELECT COUNT(*)::int AS n FROM permis_construire WHERE COALESCE(proprietaire_id, personne_id) = $1', [ownerId])).rows[0].n;
      if (n > 1) notes.push(`Ce propriétaire a ${n} permis : la correction apparaît sur chacun.`);
    } else if (dO.nom_complet && dO.nom_complet.v) {
      const ks = Object.keys(dO);
      const no = (await C(`INSERT INTO proprietaire (${ks.map(k => `"${k}"`).join(', ')}) VALUES (${ks.map((k, i) => `$${i + 1}::${dO[k].cast}`).join(', ')}) RETURNING proprietaire_id`, ks.map(k => dO[k].v))).rows[0];
      dp.proprietaire_id = { v: no.proprietaire_id, cast: 'int4' };
      await db.localQuery(`INSERT INTO proprietaire (proprietaire_id, ${ks.map(k => `"${k}"`).join(', ')}) VALUES ($1, ${ks.map((k, i) => `$${i + 2}::${dO[k].cast}`).join(', ')}) ON CONFLICT (proprietaire_id) DO NOTHING`,
        [no.proprietaire_id, ...ks.map(k => dO[k].v)]).catch(() => {});
    } else throw Object.assign(new Error('Ce permis n\'a pas encore de propriétaire : indiquez au moins son nom complet.'), { status: 400 });
    note('proprietaire', dO, rows.proprietaire.row);
  }
  // 1b. the other linked records: land owner, applicant, urban certificate
  for (const gk of ['terrain', 'personne', 'cu']) {
    const d = diff[gk]; if (!d) continue;
    const g = EDIT_GROUPS.find(x => x.key === gk);
    await upd(g.table, rows[gk].pk, rows[gk].id, d); note(gk, d, rows[gk].row);
  }
  // 2. the parcel (fields), then the geometry when it comes from the file
  await upd('parcelle', 'parcelle_id', P.parcelle_id, dA); note('parcelle', dA, rows.parcelle.row);
  const g = opts.geom || {};
  if (g.parcelle !== undefined) {
    const t = geoText(g.parcelle);
    if (t && P.parcelle_id) {
      await writeBoth(`UPDATE parcelle SET geom = ${PLOT_UTM(2)} WHERE parcelle_id = $1`, [P.parcelle_id, t]);
      avant['parcelle.geom'] = 'ancienne'; apres['parcelle.geom'] = 'nouvelles bornes';
    } else if (t && !P.parcelle_id) {
      const dd = opts.dossier || {};
      let plotNo = ('DOS-' + (dd.numero_dossier || id)).slice(0, 40);
      if ((await C('SELECT 1 FROM parcelle WHERE plot_no = $1', [plotNo])).rows.length) plotNo = (plotNo + '-' + Date.now().toString(36)).slice(0, 50);
      const pa = (await C(`INSERT INTO parcelle (proprietaire_id, plot_no, arrondissement, quartier, lieu_dit, geom)
          SELECT $1, $2, $3, $4, $5, ${PLOT_UTM(6)} RETURNING parcelle_id, plot_no, ST_AsText(geom) AS wkt`,
        [(dp.proprietaire_id && dp.proprietaire_id.v) || ownerId, plotNo, dd.arrondissement || null, dd.quartier ? String(dd.quartier).slice(0, 50) : null, dd.lieu_dit ? String(dd.lieu_dit).slice(0, 80) : null, t])).rows[0];
      if (pa && pa.wkt) {
        dp.parcelle_id = { v: pa.parcelle_id, cast: 'int4' };
        await db.localQuery(`INSERT INTO parcelle (parcelle_id, proprietaire_id, plot_no, geom) VALUES ($1, $2, $3, ST_GeomFromText($4, 32632)) ON CONFLICT (parcelle_id) DO NOTHING`,
          [pa.parcelle_id, (dp.proprietaire_id && dp.proprietaire_id.v) || ownerId, pa.plot_no, pa.wkt]).catch(() => {});
        apres['parcelle.geom'] = 'parcelle créée (' + pa.plot_no + ')';
      }
    } else if (g.parcelle === null && P.parcelle_id) notes.push('Les bornes ont été effacées dans le dossier, mais la parcelle du permis est gardée (supprimez-la dans QGIS si besoin).');
  }
  // 3. the permit itself (with the building footprint when it comes from the file)
  await upd('permis_construire', 'permis_id', id, dp); note('permis', dp, P);
  if (g.batiment !== undefined) {
    const t = geoText(g.batiment);
    try {
      if (t) await writeBoth(`UPDATE permis_construire SET geom = ${await buildingUtmSql(C, 2)} WHERE permis_id = $1`, [id, t]);
      else await writeBoth('UPDATE permis_construire SET geom = NULL WHERE permis_id = $1', [id]);
      avant['permis.geom'] = 'ancienne emprise'; apres['permis.geom'] = t ? 'nouvelle emprise' : 'emprise effacée';
    } catch (e) { notes.push('Emprise du bâtiment non modifiée (' + e.message.split('\n')[0] + ').'); }
  }
  const changed = Object.keys(apres).length;
  if (!changed) return { changed: 0, notes };
  // 4. the file of origin follows (when the change was made on the permit)
  if (P.dossier_id && !opts.fromDossier) {
    const map = { 'permis.numero_permis': 'numero_permis', 'permis.issue_date': 'date_decision', 'permis.date_depot': 'date_depot',
      'permis.arrondissement': 'arrondissement', 'permis.nature_travaux': 'nature_travaux', 'permis.usage_bati': 'usage_bati',
      'permis.nombre_planchers': 'nombre_niveaux', 'permis.hauteur_construction': 'hauteur_m', 'permis.architecte_responsable': 'architecte',
      'proprietaire.nom_complet': 'proprietaire_nom', 'proprietaire.nui': 'nui', 'proprietaire.telephone': 'telephone', 'proprietaire.email': 'email',
      'proprietaire.adresse': 'adresse', 'proprietaire.cni': 'cni', 'parcelle.quartier': 'quartier', 'parcelle.lieu_dit': 'lieu_dit', 'parcelle.titre_foncier': 'titre_foncier' };
    const sets = [], vals = [P.dossier_id];
    for (const [k, col] of Object.entries(map)) if (k in apres) { vals.push(apres[k] === null ? null : String(apres[k])); sets.push(`${col} = $${vals.length}${col === 'hauteur_m' ? '::numeric' : col.startsWith('date_') ? '::date' : '::varchar'}`); }
    if (sets.length) await docQuery(`UPDATE instruction.dossier SET ${sets.join(', ')}, date_maj = now() WHERE dossier_id = $1`, vals).catch(e => notes.push('Dossier d\'origine non mis à jour : ' + errText(e)));
  }
  await C(`INSERT INTO permis_modification (permis_id, numero_permis, dossier_id, avant, apres, auteur) VALUES ($1, $2, $3, $4, $5, $6)`,
    [id, (dp.numero_permis && dp.numero_permis.v) || P.numero_permis, P.dossier_id || null, JSON.stringify(avant), JSON.stringify(apres), who]).catch(e => console.warn('permis_modification:', e.message));
  microClear();
  logEvent(req, 'permis corrigé', id, `${P.numero_permis} : ${Object.keys(apres).join(', ')}`);
  return { changed, notes, avant, apres };
}

// the whole file of a permit, every editable column of every linked table, with its current value
app.get('/api/permits/:id/fiche', requireAdmin, async (req, res) => {
  try {
    const { rows } = await permitFiche(parseInt(req.params.id, 10));
    const out = [];
    for (const g of EDIT_GROUPS) {
      const r = rows[g.key];
      if (!r.row && g.key !== 'proprietaire') continue;
      const cols = await editableCols(g.table).catch(() => []);
      out.push({ key: g.key, title: g.title, linked: !!r.row, cols: cols.map(c => ({ name: c.name, kind: kindOf(c), maxlen: c.maxlen, value: r.row ? r.row[c.name] ?? null : null })) });
    }
    res.json(out);
  } catch (e) { res.status(e.status || 500).json({ error: e.status ? e.message : 'Fiche indisponible', details: errText(e) }); }
});
app.put('/api/permits/:id', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  try { res.json({ ok: true, permis_id: id, ...(await editPermit(req, id, req.body || {})) }); }
  catch (e) {
    const dup = /unique|duplicate/i.test(e.message || '');
    res.status(e.status || (dup ? 409 : 500)).json({ error: e.status ? e.message : dup ? 'Cette valeur est déjà utilisée par un autre enregistrement (valeur unique).' : 'Correction impossible', details: errText(e) });
  }
});
app.get('/api/permits/:id/modifications', requireStaff, async (req, res) => {
  try {
    const r = await cloudQ('SELECT id, avant, apres, auteur, date_modif FROM permis_modification WHERE permis_id = $1 ORDER BY date_modif DESC LIMIT 50', [parseInt(req.params.id, 10)]);
    res.json(r.rows);
  } catch (e) { res.json([]); }
});

const isoDay = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : new Date().toISOString().slice(0, 10));
app.post('/api/permits/:id/annuler', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10), b = req.body || {};
  const motif = String(b.motif || '').trim().slice(0, 500);
  if (!motif) return res.status(400).json({ error: "Indiquez le motif de l'annulation." });
  const who = String(req.user && req.user.name || 'Administrateur').slice(0, 100);
  const vals = [id, isoDay(b.date), motif, b.arrete ? String(b.arrete).trim().slice(0, 60) || null : null, who];
  try {
    const out = await writeBoth(`UPDATE permis_construire SET date_annulation = $2::date, motif_annulation = $3::varchar, arrete_annulation = $4::varchar, annule_par = $5::varchar
      WHERE permis_id = $1 RETURNING permis_id, numero_permis`, vals);
    const row = (out.cloud && out.cloud.rows[0]) || (out.local && out.local.rows[0]);
    if (!row) return res.status(404).json({ error: 'Permis introuvable' });
    await writeBoth(`UPDATE permis_construire SET status = 'Annulé' WHERE permis_id = $1`, [id]).catch(() => {});   // the status column may have its own list
    microClear();
    logEvent(req, 'permis annulé (retrait)', id, `${row.numero_permis} — ${motif}${vals[3] ? ' (arrêté ' + vals[3] + ')' : ''}`);
    res.json({ ok: true, permis_id: id, numero_permis: row.numero_permis, date_annulation: vals[1], motif_annulation: motif, arrete_annulation: vals[3], annule_par: who });
  } catch (e) { res.status(500).json({ error: "Annulation impossible", details: errText(e) }); }
});
app.post('/api/permits/:id/retablir', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  try {
    const out = await writeBoth(`UPDATE permis_construire SET date_annulation = NULL, motif_annulation = NULL, arrete_annulation = NULL, annule_par = NULL
      WHERE permis_id = $1 RETURNING permis_id, numero_permis`, [id]);
    const row = (out.cloud && out.cloud.rows[0]) || (out.local && out.local.rows[0]);
    if (!row) return res.status(404).json({ error: 'Permis introuvable' });
    await writeBoth(`UPDATE permis_construire SET status = 'Délivré' WHERE permis_id = $1 AND status = 'Annulé'`, [id]).catch(() => {});
    microClear();
    logEvent(req, 'permis rétabli', id, row.numero_permis);
    res.json({ ok: true, permis_id: id });
  } catch (e) { res.status(500).json({ error: 'Rétablissement impossible', details: errText(e) }); }
});
app.post('/api/permits/:id/annuler-accord', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10), motif = String((req.body || {}).motif || '').trim().slice(0, 500);
  if (!motif) return res.status(400).json({ error: "Indiquez pourquoi l'accord est annulé (ex. erreur de saisie)." });
  const who = String(req.user && req.user.name || 'Administrateur').slice(0, 100);
  try {
    const p = (await cloudQ('SELECT to_jsonb(bp) - \'geom\' AS j, ST_AsText(bp.geom) AS wkt, bp.dossier_id, bp.numero_permis, bp.parcelle_id FROM permis_construire bp WHERE bp.permis_id = $1', [id])).rows[0];
    if (!p) return res.status(404).json({ error: 'Permis introuvable dans Supabase' });
    if (!p.dossier_id) return res.status(400).json({ error: "Ce permis n'a pas été créé depuis le registre des dossiers : utilisez « Retirer / annuler le permis »." });
    // the parcel is removed only if it was made from the bornes of this file (plot « DOS-… ») and no other permit uses it
    let parcel = null;
    if (p.parcelle_id) {
      parcel = (await cloudQ(`SELECT to_jsonb(pa) - 'geom' AS j, ST_AsText(pa.geom) AS wkt, pa.plot_no,
          (SELECT COUNT(*) FROM permis_construire x WHERE x.parcelle_id = pa.parcelle_id AND x.permis_id <> $2)::int AS others
        FROM parcelle pa WHERE pa.parcelle_id = $1`, [p.parcelle_id, id])).rows[0] || null;
      if (parcel && !(String(parcel.plot_no || '').startsWith('DOS-') && parcel.others === 0)) parcel = null;
    }
    // 1. full copy kept
    await cloudQ(`INSERT INTO permis_supprime (permis_id, numero_permis, dossier_id, donnees, parcelle, motif, auteur) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [id, p.numero_permis, p.dossier_id, JSON.stringify({ ...p.j, geom_wkt: p.wkt }), parcel ? JSON.stringify({ ...parcel.j, geom_wkt: parcel.wkt }) : null, motif, who]);
    // 2. the scanned documents stay with the file (they would otherwise be deleted with the permit)
    await docQuery('UPDATE document_scan SET dossier_id = COALESCE(dossier_id, $2), permis_id = NULL WHERE permis_id = $1', [id, p.dossier_id]).catch(() => {});
    // 3. the permit, then its parcel, out of both databases
    await cloudQ('DELETE FROM permis_construire WHERE permis_id = $1', [id]);
    await db.localQuery('DELETE FROM permis_construire WHERE permis_id = $1', [id]).catch(() => {});
    if (parcel) {
      await cloudQ('DELETE FROM parcelle WHERE parcelle_id = $1', [p.parcelle_id]).catch(() => {});
      await db.localQuery('DELETE FROM parcelle WHERE parcelle_id = $1', [p.parcelle_id]).catch(() => {});
    }
    // 4. the file goes back to « En attente »
    await docQuery(`UPDATE instruction.dossier SET decision = 'En attente', permis_id = NULL, numero_permis = NULL, date_decision = NULL,
        motif_decision = $2::varchar, date_maj = now() WHERE dossier_id = $1`, [p.dossier_id, ('Accord annulé le ' + new Date().toLocaleDateString('fr-FR') + ' : ' + motif).slice(0, 500)]);
    microClear();
    logEvent(req, "accord annulé (permis retiré du registre)", null, `${p.numero_permis} — ${motif}`);
    res.json({ ok: true, dossier: await getDossier(p.dossier_id), parcel_removed: !!parcel });
  } catch (e) { res.status(500).json({ error: "Annulation de l'accord impossible", details: errText(e) }); }
});

// =====================================================================
// BUILDINGS SEEN ON SATELLITE IMAGES compared with the building permits
// Table batiment_satellite: one point per building (e.g. Google Open Buildings, made from
// satellite images). For each arrondissement and quartier: number of buildings, how many stand
// on a parcel with an authorised permit, and with no permit at all.
// The result is kept in memory for 6 hours (Administration > Recalculer to refresh).
// =====================================================================
const SAT_CACHE = new Map();
app.get('/api/analyse/bati-satellite', async (req, res) => {
  const minConf = Math.min(1, Math.max(0, parseFloat(req.query.confiance) || 0.7));
  const key = String(minConf), hit = SAT_CACHE.get(key);
  if (hit && Date.now() - hit.t < 6 * 3600e3 && !(req.query.refresh && req.user.role === 'admin')) return res.json({ ...hit.data, cache: true });
  const sql = `
    WITH yd AS (SELECT "ARRODISSEM" AS arr, ST_Transform(geom, 4326) AS g FROM "Yaounde"),
    pp AS (SELECT DISTINCT pa.parcelle_id, ST_Transform(pa.geom, 4326) AS g
             FROM permis_construire bp JOIN parcelle pa ON pa.parcelle_id = bp.parcelle_id),
    b AS (SELECT id, geom, annee FROM batiment_satellite WHERE COALESCE(confiance, 1) >= $1),
    cov AS (SELECT DISTINCT b.id FROM b JOIN pp ON ST_Intersects(pp.g, b.geom)),
    loc AS (SELECT DISTINCT ON (b.id) b.id, b.annee, yd.arr, q.name AS quartier
              FROM b JOIN yd ON ST_Intersects(yd.g, b.geom)
              LEFT JOIN quartier q ON ST_Intersects(q.geom, b.geom)
             ORDER BY b.id, q.name)
    SELECT loc.arr AS arrondissement, COALESCE(loc.quartier, 'Hors quartier connu') AS quartier, loc.annee,
           COUNT(*)::int AS batiments,
           COUNT(cov.id)::int AS avec_permis
      FROM loc LEFT JOIN cov ON cov.id = loc.id
     GROUP BY 1, 2, 3`;
  try {
    let r;
    try { r = await cloudQ(sql, [minConf]); } catch (e) { r = await db.localQuery(sql, [minConf]); }
    const data = { available: r.rows.length > 0, confiance: minConf, computed_at: new Date().toISOString(), rows: r.rows };
    if (!data.available) data.message = 'La table batiment_satellite est vide : importez les bâtiments (voir LISEZ-MOI).';
    SAT_CACHE.set(key, { t: Date.now(), data });
    res.json(data);
  } catch (e) {
    res.json({ available: false, message: 'Analyse satellite indisponible : ' + e.message.split('\n')[0] });
  }
});

// =====================================================================
// ROADS (primary / secondary / tertiary) imported from QGIS into PostGIS
// The road tables are found AUTOMATICALLY, in the local database first, then in Supabase:
//   - three tables whose names contain "primary", "secondary", "tertiary" (e.g. "Primary Road"), or
//   - one road table with a column whose values contain those words (e.g. type = 'Primary Road').
// To force the tables, add to .env / Render Environment (optional):
//   ROADS_PRIMARY=public.primary_road  ROADS_SECONDARY=...  ROADS_TERTIARY=...
//   or ROADS_TABLE=public.routes  and  ROADS_CLASS_COLUMN=type
// Open /api/roads/info in the browser to see which tables were found.
// =====================================================================
const ROAD_CLASSES = {
  primary:   { rx: 'primar|princip|trunk|nationa', label: 'Route primaire' },
  secondary: { rx: 'second', label: 'Route secondaire' },
  tertiary:  { rx: 'terti', label: 'Route tertiaire' }
};
const qi = (s) => '"' + String(s).replace(/"/g, '""') + '"';
const ROADS = { src: null, t: 0, pending: null };

async function roadTableInfo(run, s, t) {
  const g = (await run(`SELECT f_geometry_column AS g, srid FROM geometry_columns WHERE f_table_schema = $1 AND f_table_name = $2 LIMIT 1`, [s, t])).rows[0];
  if (!g) return null;
  const cols = (await run(`SELECT column_name AS c, data_type AS ty FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`, [s, t])).rows;
  const text = cols.filter(c => /char|text/i.test(c.ty)).map(c => c.c);
  const name = text.find(c => /^(name|nom|nom_voie|name_fr|nom_route|road_name|libelle|ref)$/i.test(c)) || text.find(c => /nom|name/i.test(c)) || null;
  const info = { schema: s, table: t, geom: g.g, srid: Number(g.srid) || 0, name, text, where: null, use: Number(g.srid) || 0, fix: false, rows: null, centre: null };
  await checkRoadSRID(run, info);
  return info;
}
// The SRID written in the table is not always the real one (layer saved with a wrong CRS in QGIS,
// e.g. coordinates in degrees but the table says UTM 33N: the roads then fall in the Gulf of Guinea).
// A sample of the roads is tried in the usual systems; the one that puts it in Cameroon is used.
const CMR = { minLng: 8, maxLng: 16.5, minLat: 1.5, maxLat: 13.5 };
const inCMR = (p) => p && p.lng >= CMR.minLng && p.lng <= CMR.maxLng && p.lat >= CMR.minLat && p.lat <= CMR.maxLat;
async function checkRoadSRID(run, c) {
  try {
    const x = (await run(`SELECT (SELECT COUNT(*)::int FROM ${qi(c.schema)}.${qi(c.table)}) AS n, MIN(ST_SRID(g)) AS rs,
        ST_X(ST_Centroid(ST_Collect(ST_Centroid(g)))) AS cx, ST_Y(ST_Centroid(ST_Collect(ST_Centroid(g)))) AS cy
        FROM (SELECT r.${qi(c.geom)} AS g FROM ${qi(c.schema)}.${qi(c.table)} r WHERE r.${qi(c.geom)} IS NOT NULL LIMIT 300) z`)).rows[0];
    c.rows = x.n;
    if (!x.n || x.cx === null) { c.note = 'Table vide : aucune route dedans'; return; }
    // coordinates that look like degrees are degrees, whatever the table says
    const deg = Math.abs(x.cx) <= 180 && Math.abs(x.cy) <= 90;
    const cands = [...new Set([...(deg ? [4326] : []), c.srid, Number(x.rs), 32632, 32633, 3857, 32631, 4326, 4230].filter(v => v > 0))];
    for (const srid of cands) {
      try {
        const p = (await run(`SELECT ST_X(q) AS lng, ST_Y(q) AS lat FROM (SELECT ST_Transform(ST_SetSRID(ST_MakePoint($1, $2), ${srid}), 4326) AS q) z`, [x.cx, x.cy])).rows[0];
        if (inCMR(p)) {
          c.use = srid; c.fix = srid !== c.srid || Number(x.rs) !== c.srid; c.centre = [+p.lng.toFixed(4), +p.lat.toFixed(4)];
          if (c.fix) c.note = `SRID corrigé : la table dit ${c.srid}, les coordonnées sont en ${srid}`;
          return;
        }
      } catch (e) { /* this system does not fit */ }
    }
    c.centre = [x.cx, x.cy]; c.note = 'Les routes ne tombent pas au Cameroun avec les systèmes connus';
  } catch (e) { c.note = e.message.split('\n')[0]; }
}
const splitName = (v) => { const p = String(v).split('.'); return p.length > 1 ? [p[0], p.slice(1).join('.')] : ['public', p[0]]; };

async function findRoadsIn(run) {
  const found = {};
  // 1. forced by the environment
  for (const k of Object.keys(ROAD_CLASSES)) {
    const v = process.env['ROADS_' + k.toUpperCase()];
    if (v) { const i = await roadTableInfo(run, ...splitName(v)); if (i) found[k] = i; }
  }
  if (process.env.ROADS_TABLE && process.env.ROADS_CLASS_COLUMN) {
    const i = await roadTableInfo(run, ...splitName(process.env.ROADS_TABLE));
    if (i) for (const [k, c] of Object.entries(ROAD_CLASSES)) if (!found[k]) found[k] = { ...i, where: `${qi(process.env.ROADS_CLASS_COLUMN)}::text ~* '${c.rx}'` };
  }
  if (Object.keys(found).length === 3) return found;
  // 2. line tables of the database
  const lines = (await run(`SELECT f_table_schema AS s, f_table_name AS t FROM geometry_columns
     WHERE f_table_schema NOT IN ('pg_catalog', 'information_schema', 'topology', 'tiger', 'tiger_data')
       AND (type ILIKE '%LINE%' OR upper(type) = 'GEOMETRY')`)).rows;
  // 2a. one table per class ("Primary Road", "secondary_roads"…)
  for (const [k, c] of Object.entries(ROAD_CLASSES)) {
    if (found[k]) continue;
    const rx = new RegExp(c.rx, 'i');
    const cand = lines.filter(l => rx.test(l.t)).sort((a, b) => (/road|route|voie|rue/i.test(b.t) ? 1 : 0) - (/road|route|voie|rue/i.test(a.t) ? 1 : 0));
    if (cand[0]) { const i = await roadTableInfo(run, cand[0].s, cand[0].t); if (i) found[k] = i; }
  }
  // 2b. one road table with a column holding the class (categorised layer in QGIS)
  const missing = Object.keys(ROAD_CLASSES).filter(k => !found[k]);
  if (missing.length) {
    for (const l of lines.filter(l => /road|route|voie|voiri|rue|highway|street|reseau|réseau|osm/i.test(l.t))) {
      const i = await roadTableInfo(run, l.s, l.t);
      if (!i) continue;
      let best = null;
      const pref = (c) => (/type|class|categ|highway|hierarch|rang|niveau|statut/i.test(c) ? 0 : 1);
      for (const col of [...i.text].sort((a, b) => pref(a) - pref(b))) {
        try {
          const hits = (await run(`SELECT ${missing.map(k => `bool_or(v ~* '${ROAD_CLASSES[k].rx}') AS "${k}"`).join(', ')}
              FROM (SELECT ${qi(col)}::text AS v FROM ${qi(l.s)}.${qi(l.t)} LIMIT 20000) x`)).rows[0];
          const n = missing.filter(k => hits[k]).length;
          if (n && (!best || n > best.n)) best = { col, n, hits };
        } catch (e) { /* column not readable: skip */ }
      }
      if (best) { missing.filter(k => best.hits[k]).forEach(k => { found[k] = { ...i, where: `${qi(best.col)}::text ~* '${ROAD_CLASSES[k].rx}'` }; }); break; }
    }
  }
  return found;
}
// Where are the roads? Local database first (QGIS on the laptop), then Supabase (Render).
// A good answer is kept 30 min; a failed search is NOT kept (tried again after 15 s), and never
// replaces a good answer, so a slow moment of Supabase cannot hide the roads.
async function roadSource(refresh) {
  const good = ROADS.src && Object.keys(ROADS.src.classes).length;
  if (!refresh && good && Date.now() - ROADS.t < 1800e3) return ROADS.src;
  if (!refresh && !good && ROADS.src && Date.now() - ROADS.t < 15e3) return ROADS.src;
  if (ROADS.pending) return ROADS.pending;
  ROADS.pending = (async () => {
    let src = { where: null, classes: {}, run: null, errors: [] };
    for (const [where, run] of [['local', db.localQuery], ['cloud', cloudQ]]) {
      try {
        const classes = await findRoadsIn(run);
        if (Object.keys(classes).length) { src = { where, classes, run, errors: src.errors }; break; }
      } catch (e) { src.errors.push(`${where}: ${e.message.split('\n')[0]}`); }
    }
    if (Object.keys(src.classes).length) src.mask = await cityMask(src.run);
    if (Object.keys(src.classes).length || !good) { ROADS.src = src; ROADS.t = Date.now(); }
    else console.warn('Roads: new search failed, the previous tables are kept.', src.errors.join(' | '));
    ROADS.pending = null;
    return ROADS.src;
  })().catch(e => { ROADS.pending = null; throw e; });
  return ROADS.pending;
}
// Limit of the City of Yaoundé, so that only the roads of Yaoundé are drawn and measured.
// It is the union of the districts (table "Yaounde") AND of all the quartier tables (any table named *quart*),
// because some quartiers counted in Yaoundé stick out of the district polygons; a margin of
// 300 m is added so the roads that serve the edge quartiers are kept whole.
// Options (.env / Render): ROADS_CLIP_TABLE=public.Yaounde,public.quartier  ROADS_CLIP_BUFFER=300 (m)
// ROADS_CLIP=0 shows all the roads.
async function cityMask(run) {
  if (process.env.ROADS_CLIP === '0') return null;
  let names;
  if (process.env.ROADS_CLIP_TABLE) names = process.env.ROADS_CLIP_TABLE.split(',').map(x => splitName(x.trim())).filter(x => x[1]);
  else {
    // the districts + every polygon table whose name speaks of quartiers (quartier, quartiers_yaounde…)
    const polys = (await run(`SELECT f_table_schema AS s, f_table_name AS t FROM geometry_columns
        WHERE f_table_schema NOT IN ('pg_catalog', 'information_schema', 'topology', 'tiger', 'tiger_data')
          AND (type ILIKE '%POLYGON%' OR upper(type) = 'GEOMETRY')`)).rows;
    names = polys.filter(p => /^yaound[eé]$/i.test(p.t) || /quart/i.test(p.t)).map(p => [p.s, p.t]);
  }
  const buf = Math.min(Math.max(parseFloat(process.env.ROADS_CLIP_BUFFER ?? '300') || 0, 0), 5000);
  const parts = [], used = [];
  // each table is read on its own, so one bad table (no SRID, broken shapes) does not stop the others
  for (const [s, t] of names) {
    try {
      const g = (await run(`SELECT f_geometry_column AS g FROM geometry_columns WHERE f_table_schema = $1 AND f_table_name = $2 LIMIT 1`, [s, t])).rows[0];
      if (!g) continue;
      const G = qi(g.g);
      // a layer saved without SRID: degrees -> 4326, metres -> UTM 32N
      const fixed = `CASE WHEN ST_SRID(${G}) = 0 THEN ST_SetSRID(${G}, CASE WHEN abs(ST_X(ST_PointOnSurface(${G}))) <= 180 THEN 4326 ELSE 32632 END) ELSE ${G} END`;
      const m = (await run(`SELECT ST_AsGeoJSON(ST_Transform(ST_Union(ST_Buffer(ST_Transform(ST_MakeValid(${fixed}), 32632), 0)), 4326), 7) AS j
                              FROM ${qi(s)}.${qi(t)} WHERE ${G} IS NOT NULL AND NOT ST_IsEmpty(${G})`)).rows[0];
      if (m && m.j) { parts.push(m.j); used.push(`${s}.${t}`); }
    } catch (e) { console.warn(`Roads: ${s}.${t} not used for the limit of Yaoundé -`, e.message.split('\n')[0]); }
  }
  if (!parts.length) return null;
  try {
    const m = (await run(`SELECT ST_AsGeoJSON(ST_Transform(ST_SimplifyPreserveTopology(ST_Buffer(ST_Union(g), ${buf}), 15), 4326), 6) AS j
        FROM (SELECT ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON(x), 4326), 32632) AS g FROM unnest($1::text[]) AS x) z`, [parts])).rows[0];
    if (m && m.j) return { table: used.join(' + ') + (buf ? ` (+${buf} m)` : ''), geojson: m.j };
  } catch (e) { console.warn('Roads: limit of Yaoundé not built -', e.message.split('\n')[0]); }
  return null;
}

// road geometry in UTM 32N (metres), whatever the SRID of the table
const roadRaw = (c) => c.fix || !(c.use > 0) ? `ST_SetSRID(r.${qi(c.geom)}, ${c.use > 0 ? c.use : 32632})` : `r.${qi(c.geom)}`;
const roadGeom = (c) => `ST_Transform(ST_Force2D(${roadRaw(c)}), 32632)`;
const roadFrom = (c) => `${qi(c.schema)}.${qi(c.table)} r`;
const roadName = (c) => c.name ? `NULLIF(trim(r.${qi(c.name)}::text), '')` : 'NULL::text';

// ---- ROADS ADDED BY HAND (table route_ajoutee, Supabase first, local database as fallback) ----
async function addedCounts() {
  try { const { r } = await docQuery(`SELECT classe, COUNT(*)::int AS n FROM route_ajoutee GROUP BY classe`); return Object.fromEntries(r.rows.map(x => [x.classe, x.n])); }
  catch (e) { return {}; }
}
async function addedInBox(k, env) {
  try {
    const { r } = await docQuery(`SELECT id, nom, auteur, to_char(date_ajout, 'DD/MM/YYYY') AS le, ST_AsGeoJSON(ST_Transform(geom, 4326), 7) AS g
        FROM route_ajoutee WHERE classe = $1 AND geom && ST_Transform(ST_MakeEnvelope($2, $3, $4, $5, 4326), 32632) LIMIT 2000`, [k, ...env]);
    return r.rows.map(x => ({ type: 'Feature', properties: { name: x.nom, cls: k, added: true, id: x.id, by: x.auteur, on: x.le }, geometry: JSON.parse(x.g) }));
  } catch (e) { return []; }
}
async function addedNearest(k, txt) {
  try {
    const { r } = await docQuery(`
      WITH s AS (SELECT ST_Transform(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($1::text), 4326)), 32632) AS g)
      SELECT a.id, a.nom AS name, ST_Distance(a.geom, s.g) AS d, ST_AsGeoJSON(ST_Transform(ST_ShortestLine(s.g, a.geom), 4326), 7) AS line
        FROM route_ajoutee a, s WHERE a.classe = $2 ORDER BY a.geom <-> s.g LIMIT 6`, [txt, k]);
    return r.rows.map(y => { const l = JSON.parse(y.line).coordinates; return { d: Number(y.d), name: y.name, from: l[0], at: l[l.length - 1], line: l, added: true }; }).sort((a, b) => a.d - b.d);
  } catch (e) { return []; }
}
app.get('/api/roads/added', requireStaff, async (req, res) => {
  try { const { r } = await docQuery(`SELECT id, classe, nom, auteur, date_ajout, ROUND(ST_Length(geom)::numeric, 1) AS longueur_m FROM route_ajoutee ORDER BY date_ajout DESC`); res.json(r.rows); }
  catch (e) { res.status(500).json({ error: errText(e) }); }
});
// Body: { classe: 'primary'|'secondary'|'tertiary', nom, coords: [[lng, lat], ...] } (2 points or more)
app.post('/api/roads/added', requireStaff, async (req, res) => {
  const { classe, nom = null, coords } = req.body || {};
  if (!ROAD_CLASSES[classe]) return res.status(400).json({ error: 'Type de route : primary, secondary ou tertiary.' });
  if (!Array.isArray(coords) || coords.length < 2 || coords.length > 2000) return res.status(400).json({ error: 'Il faut au moins 2 points pour une route.' });
  const pts = coords.map(p => [+(p && p[0]), +(p && p[1])]);
  if (pts.some(([x, y]) => !Number.isFinite(x) || !Number.isFinite(y) || x < CMR.minLng || x > CMR.maxLng || y < CMR.minLat || y > CMR.maxLat)) return res.status(400).json({ error: 'Points hors du Cameroun.' });
  try {
    const { r, where } = await docQuery(`INSERT INTO route_ajoutee (classe, nom, geom, auteur)
        VALUES ($1, $2, ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON($3::text), 4326), 32632), $4)
        RETURNING id, classe, nom, ROUND(ST_Length(geom)::numeric, 1) AS longueur_m`,
      [classe, nom ? String(nom).trim().slice(0, 120) || null : null, JSON.stringify({ type: 'LineString', coordinates: pts }), String(req.user && req.user.name || '').slice(0, 100) || null]);
    microClear();
    logEvent(req, 'route ajoutée', null, `${ROAD_CLASSES[classe].label} ${nom || ''} (${r.rows[0].longueur_m} m)`);
    res.status(201).json({ ...r.rows[0], where });
  } catch (e) { res.status(500).json({ error: 'Enregistrement de la route impossible', details: errText(e) }); }
});
app.delete('/api/roads/added/:id', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  try {
    const { r } = await docQuery('DELETE FROM route_ajoutee WHERE id = $1 RETURNING id, classe, nom', [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Route introuvable' });
    microClear();
    logEvent(req, 'route supprimée', null, `${r.rows[0].classe} ${r.rows[0].nom || ''}`);
    res.json({ deleted: id });
  } catch (e) { res.status(500).json({ error: errText(e) }); }
});

// ---- CITIZEN REPORTS (table signalement). Anyone can send one (limited per address); only the staff read them.
const SIG_TYPES = ['Construction sans permis visible', 'Construction en zone à risque', 'Route ou caniveau dégradé', 'Dépôt d\'ordures / insalubrité', 'Idée de projet', 'Avis / suggestion', 'Autre'];
const SIG_STATUS = ['nouveau', 'en_cours', 'traite', 'rejete'];
const sigHits = new Map();   // ip -> [times]: 5 reports per 10 minutes at most
function sigLimited(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim(), now = Date.now();
  const t = (sigHits.get(ip) || []).filter(x => now - x < 10 * 60e3);
  if (t.length >= 5) return true;
  t.push(now); sigHits.set(ip, t);
  if (sigHits.size > 5000) sigHits.clear();
  return false;
}
app.get('/api/signalements/types', (req, res) => res.json({ types: SIG_TYPES, statuts: SIG_STATUS }));
app.post('/api/signalements', async (req, res) => {
  if (sigLimited(req)) return res.status(429).json({ error: 'Trop de signalements envoyés : réessayez dans quelques minutes.' });
  const b = req.body || {};
  const type = SIG_TYPES.includes(b.type) ? b.type : null;
  const desc = String(b.description || '').trim().slice(0, 1500);
  const lng = +b.lng, lat = +b.lat;
  if (!type) return res.status(400).json({ error: 'Choisissez le type de signalement.' });
  if (desc.length < 5) return res.status(400).json({ error: 'Décrivez le problème en quelques mots.' });
  if (!Number.isFinite(lng) || !Number.isFinite(lat) || lng < CMR.minLng || lng > CMR.maxLng || lat < CMR.minLat || lat > CMR.maxLat) return res.status(400).json({ error: 'Position hors du Cameroun.' });
  let photo = null;
  if (b.photo) {
    photo = String(b.photo);
    if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(photo) || photo.length > 700000) return res.status(400).json({ error: 'Photo refusée (image JPEG/PNG de moins de 500 Ko).' });
  }
  const contact = b.contact ? String(b.contact).trim().slice(0, 80) || null : null;
  try {
    const { r } = await docQuery(`INSERT INTO signalement (type, description, geom, photo, contact)
      VALUES ($1, $2, ST_SetSRID(ST_MakePoint($3, $4), 4326), $5, $6) RETURNING id, date_signal`, [type, desc, lng, lat, photo, contact]);
    res.status(201).json({ id: r.rows[0].id, date: r.rows[0].date_signal });
  } catch (e) { res.status(500).json({ error: 'Envoi impossible pour le moment', details: errText(e) }); }
});
app.get('/api/signalements', requireStaff, async (req, res) => {
  try {
    const { r } = await docQuery(`SELECT id, type, description, contact, statut, note_agent, agent, date_signal, date_maj, (photo IS NOT NULL) AS a_photo,
        ST_X(geom) AS lng, ST_Y(geom) AS lat FROM signalement ORDER BY date_signal DESC LIMIT 3000`);
    res.json(r.rows);
  } catch (e) { res.status(500).json({ error: errText(e) }); }
});
app.get('/api/signalements/:id/photo', requireStaff, async (req, res) => {
  try {
    const { r } = await docQuery('SELECT photo FROM signalement WHERE id = $1', [parseInt(req.params.id, 10)]);
    if (!r.rows.length || !r.rows[0].photo) return res.status(404).json({ error: 'Pas de photo' });
    res.json({ photo: r.rows[0].photo });
  } catch (e) { res.status(500).json({ error: errText(e) }); }
});
app.patch('/api/signalements/:id', requireStaff, async (req, res) => {
  const id = parseInt(req.params.id, 10), b = req.body || {};
  if (b.statut && !SIG_STATUS.includes(b.statut)) return res.status(400).json({ error: 'Statut inconnu' });
  try {
    const { r } = await docQuery(`UPDATE signalement SET statut = COALESCE($2, statut), note_agent = COALESCE($3, note_agent), agent = $4, date_maj = now()
      WHERE id = $1 RETURNING id, statut, note_agent, agent, date_maj`,
      [id, b.statut || null, b.note_agent !== undefined ? String(b.note_agent).slice(0, 1000) : null, String(req.user && req.user.name || '').slice(0, 100) || null]);
    if (!r.rows.length) return res.status(404).json({ error: 'Signalement introuvable' });
    logEvent(req, 'signalement mis à jour', null, `n° ${id} → ${r.rows[0].statut}`);
    res.json(r.rows[0]);
  } catch (e) { res.status(500).json({ error: errText(e) }); }
});
app.delete('/api/signalements/:id', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  try {
    const { r } = await docQuery('DELETE FROM signalement WHERE id = $1 RETURNING id', [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Signalement introuvable' });
    logEvent(req, 'signalement supprimé', null, `n° ${id}`);
    res.json({ deleted: id });
  } catch (e) { res.status(500).json({ error: errText(e) }); }
});

app.get('/api/roads/info', async (req, res) => {
  if (req.query.refresh) microClear();
  const src = await roadSource(!!req.query.refresh);
  const added = await addedCounts();
  res.json({
    database: src.where,
    limited_to: src.mask ? src.mask.table : 'aucune limite (toutes les routes)',
    classes: Object.fromEntries(Object.entries(src.classes).map(([k, c]) => [k, { label: ROAD_CLASSES[k].label, table: `${c.schema}.${c.table}`, filter: c.where, name_column: c.name, srid: c.srid, srid_used: c.use, corrected: c.fix, rows: c.rows, centre: c.centre, note: c.note }])),
    added,
    errors: src.errors && src.errors.length ? src.errors : undefined,
    message: Object.keys(src.classes).length || Object.keys(added).length ? undefined : 'Aucune table de routes trouvée (ni en local ni dans Supabase). ' + ((src.errors || []).join(' | ') || 'Voir les variables ROADS_* dans server.js.')
  });
});

// Roads of one class inside the map view, simplified according to the zoom (GeoJSON, WGS84)
app.get('/api/roads', async (req, res) => {
  const k = String(req.query.class || ''), env = ['minLng', 'minLat', 'maxLng', 'maxLat'].map(x => parseFloat(req.query[x]));
  if (!ROAD_CLASSES[k]) return res.status(400).json({ error: 'class = primary, secondary ou tertiary' });
  if (env.some(v => !Number.isFinite(v))) return res.status(400).json({ error: 'bbox manquante' });
  const z = parseFloat(req.query.z) || 14;
  const tol = z >= 17 ? 0.3 : z >= 15 ? 1.5 : z >= 13 ? 5 : z >= 11 ? 15 : 40;     // metres
  try {
    const src = await roadSource();
    const c = src.classes[k];
    const extra = await addedInBox(k, env);
    if (!c) {
      if (extra.length) return res.json({ type: 'FeatureCollection', features: extra });
      return res.status(503).json({ error: 'Table des routes introuvable pour le moment' + ((src.errors || []).length ? ' : ' + src.errors.join(' | ') : ''), available: Object.keys(src.classes) });
    }
    const use = c.use > 0 ? c.use : 32632;
    const bbox = `${roadRaw(c)} && ST_Transform(ST_MakeEnvelope($1, $2, $3, $4, 4326), ${use})`;
    const filt = c.where ? 'AND ' + c.where.replace(/"([^"]+)"::text/, 'r."$1"::text') : '';
    const r = src.mask
      ? await src.run(`
      WITH m AS (SELECT ST_SetSRID(ST_GeomFromGeoJSON($6::text), 4326) AS g),
           mu AS (SELECT ST_Transform(g, ${use}) AS gu, ST_Transform(g, 32632) AS gm FROM m),
           x AS (SELECT ${roadName(c)} AS name, ${roadGeom(c)} AS rg, mu.gm FROM ${roadFrom(c)}, mu
                  WHERE ${bbox} AND ST_Intersects(${roadRaw(c)}, mu.gu) ${filt} LIMIT 6000)
      SELECT name, ST_AsGeoJSON(ST_Transform(ST_SimplifyPreserveTopology(CASE WHEN ST_Within(rg, gm) THEN rg ELSE ST_CollectionExtract(ST_Intersection(rg, gm), 2) END, $5), 4326), 6) AS g FROM x`, [...env, tol, src.mask.geojson])
      : await src.run(`
      SELECT ${roadName(c)} AS name, ST_AsGeoJSON(ST_Transform(ST_SimplifyPreserveTopology(${roadGeom(c)}, $5), 4326), 6) AS g
        FROM ${roadFrom(c)} WHERE ${bbox} ${filt} LIMIT 6000`, [...env, tol]);
    res.set('Cache-Control', 'public, max-age=600');
    res.json({ type: 'FeatureCollection', features: r.rows.filter(x => x.g && !/"coordinates":\[\]/.test(x.g)).map(x => ({ type: 'Feature', properties: { name: x.name, cls: k }, geometry: JSON.parse(x.g) })).concat(extra) });
  } catch (e) {
    logOnce('Roads Query Error:' + errText(e), 'Roads Query Error:', errText(e));
    res.status(500).json({ error: 'Lecture des routes impossible', details: errText(e) });
  }
});

// Shortest distance from a building / parcel (GeoJSON, WGS84) to the nearest road of each class.
// Body: { geometry: {type: 'Polygon' | 'MultiPolygon', coordinates}, classes: ['primary', ...] }
// Answer per class: { d (m), name, line: [[lng, lat] on the shape, [lng, lat] on the road] }
app.post('/api/roads/distance', async (req, res) => {
  const g = req.body && req.body.geometry;
  const txt = typeof g === 'string' ? g : JSON.stringify(g || null);
  if (!g || txt.length > 300000 || !/"(Multi)?Polygon"|"Point"|"(Multi)?LineString"/.test(txt)) return res.status(400).json({ error: 'Géométrie invalide' });
  const want = (Array.isArray(req.body.classes) && req.body.classes.length ? req.body.classes : Object.keys(ROAD_CLASSES)).filter(k => ROAD_CLASSES[k]);
  try {
    const src = await roadSource();
    const added = await addedCounts();
    if (!Object.keys(src.classes).length && !Object.keys(added).length) return res.status(503).json({ error: 'Le serveur ne trouve pas les tables des routes pour le moment' + ((src.errors || []).length ? ' : ' + src.errors.join(' | ') : '') + '. Réessayez.' });
    const out = {};
    await Promise.all(want.map(async (k) => {
      const c = src.classes[k];
      const add = added[k] ? await addedNearest(k, txt) : [];
      const merge = (o) => {                   // the roads drawn by hand compete with the roads of the layer
        if (!add.length) return o;
        const cands = ((o && o.cands) || []).concat(add.map(({ line, ...y }) => y)).sort((a, b) => a.d - b.d).slice(0, 8);
        if (!o || add[0].d < o.d) return { label: ROAD_CLASSES[k].label, d: add[0].d, name: add[0].name, line: add[0].line, added: true, cands };
        return { ...o, cands };
      };
      if (!c) { out[k] = merge(null); return; }
      const use = c.use > 0 ? c.use : 32632;
      const target = `ST_Transform(s.g, ${use})`;
      const conds = [];
      if (c.where) conds.push(c.where.replace(/"([^"]+)"::text/, 'r."$1"::text'));
      if (src.mask) conds.push(`ST_Intersects(${roadRaw(c)}, ST_Transform(ST_SetSRID(ST_GeomFromGeoJSON($2::text), 4326), ${use}))`);
      const r = await src.run(`
        WITH s AS (SELECT ST_Transform(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON($1::text), 4326)), 32632) AS g),
        c AS (SELECT ${roadName(c)} AS name, ${roadGeom(c)} AS rg FROM ${roadFrom(c)}, s
               ${conds.length ? 'WHERE ' + conds.join(' AND ') : ''}
               ORDER BY ${roadRaw(c)} <-> ${target} LIMIT 12)
        SELECT c.name, ST_Distance(c.rg, s.g) AS d, ST_AsGeoJSON(ST_Transform(ST_ShortestLine(s.g, c.rg), 4326), 7) AS line
          FROM c, s ORDER BY 2 LIMIT 8`, src.mask ? [txt, src.mask.geojson] : [txt]);
      const x = r.rows[0];
      // the nearest road, and the nearest points of the other close roads (candidates for a distance by the road network)
      out[k] = merge(x ? { label: ROAD_CLASSES[k].label, d: Number(x.d), name: x.name, line: JSON.parse(x.line).coordinates,
        cands: r.rows.map(y => { const l = JSON.parse(y.line).coordinates; return { d: Number(y.d), name: y.name, from: l[0], at: l[l.length - 1] }; }) } : null);
    }));
    res.json({ database: src.where, available: [...new Set(Object.keys(src.classes).concat(Object.keys(added)))], roads: out });
  } catch (e) {
    logOnce('Road Distance Error:' + errText(e), 'Road Distance Error:', errText(e));
    res.status(/geojson|parse/i.test(e.message) ? 400 : 500).json({ error: 'Mesure de distance impossible', details: errText(e) });
  }
});

// =====================================================================
// BUILDINGS BY YEAR OF APPEARANCE (Google Open Buildings + Open Buildings 2.5D Temporal, 2016-2023)
// Table imported from QGIS: name starting with "batiment_annee" (any schema), one polygon per building,
// a column of the year (annee / year / first_year), optional hauteur_m, surface_m2, confiance.
// The year 2016 means "already there in 2016" (older buildings).
// =====================================================================
const BATI = { src: null, t: 0, stats: null, st: 0 };
async function batiSource() {
  if (BATI.src && Date.now() - BATI.t < 1800e3) return BATI.src;
  for (const [where, run] of [['local', db.localQuery], ['cloud', cloudQ]]) {
    try {
      const g = (await run(`SELECT f_table_schema AS s, f_table_name AS t, f_geometry_column AS g, srid FROM geometry_columns
          WHERE f_table_name ILIKE 'batiment_annee%' OR f_table_name ILIKE 'batiments_annee%' OR f_table_name ILIKE 'mbani_batiments_par_annee%' ORDER BY f_table_name LIMIT 1`)).rows[0];
      if (!g) continue;
      const cols = (await run(`SELECT column_name AS c FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2`, [g.s, g.t])).rows.map(x => x.c);
      const pick = (rx) => cols.find(c => rx.test(c)) || null;
      const year = pick(/^(annee|année|year|first_year|annee_apparition)$/i);
      if (!year) continue;
      BATI.src = { where, run, s: g.s, t: g.t, g: g.g, srid: Number(g.srid) || 4326, year, h: pick(/^(hauteur_m|hauteur|height|building_height)$/i),
        area: pick(/^(surface_m2|surface|area_in_meters|area)$/i), conf: pick(/^(confiance|confidence)$/i) };
      BATI.t = Date.now();
      // spatial index on the imported table (once; nothing happens if it exists)
      run(`CREATE INDEX IF NOT EXISTS ${bq(g.t + '_geom_gix')} ON ${bq(g.s)}.${bq(g.t)} USING GIST (${bq(g.g)})`).catch(() => {});
      return BATI.src;
    } catch (e) { /* this database does not answer: next */ }
  }
  BATI.src = null; BATI.t = Date.now() - 1800e3 + 60e3;      // not found: tried again in 1 minute
  return null;
}
const bq = (c) => `"${String(c).replace(/"/g, '""')}"`;
// Counts per year (and per district), with how many stand on a parcel that has a building permit; kept 12 h
app.get('/api/bati/annees', async (req, res) => {
  try {
    const b = await batiSource();
    if (!b) return res.json({ available: false, message: 'Table « batiment_annee » introuvable : importez les bâtiments par année (voir le script Earth Engine).' });
    if (BATI.stats && Date.now() - BATI.st < 12 * 3600e3 && !req.query.refresh) return res.json(BATI.stats);
    const T = `${bq(b.s)}.${bq(b.t)}`, G = `ST_Transform(ST_PointOnSurface(x.${bq(b.g)}), 32632)`;
    const years = (await b.run(`SELECT x.${bq(b.year)}::int AS annee, COUNT(*)::int AS n FROM ${T} x WHERE x.${bq(b.year)} IS NOT NULL GROUP BY 1 ORDER BY 1`)).rows;
    let byArr = [], permits = [];
    try {
      byArr = (await b.run(`SELECT COALESCE(y."ARRODISSEM", 'Hors Yaoundé') AS arrondissement, x.${bq(b.year)}::int AS annee, COUNT(*)::int AS n
          FROM ${T} x LEFT JOIN "Yaounde" y ON ST_Intersects(ST_Transform(y.geom, 32632), ${G})
          WHERE x.${bq(b.year)} IS NOT NULL GROUP BY 1, 2 ORDER BY 1, 2`)).rows;
    } catch (e) { /* no district table in this database */ }
    try {
      permits = (await b.run(`SELECT x.${bq(b.year)}::int AS annee, COUNT(DISTINCT x.ctid)::int AS n
          FROM ${T} x JOIN parcelle pa ON ST_Intersects(pa.geom, ${G}) JOIN permis_construire bp ON bp.parcelle_id = pa.parcelle_id
          WHERE x.${bq(b.year)} IS NOT NULL GROUP BY 1`)).rows;
    } catch (e) { /* no permit tables in this database */ }
    BATI.stats = { available: true, table: `${b.s}.${b.t}`, database: b.where, years, by_arrondissement: byArr, with_permit: permits, computed_at: new Date().toISOString() };
    BATI.st = Date.now();
    res.json(BATI.stats);
  } catch (e) { res.status(500).json({ error: 'Statistiques des bâtiments impossibles', details: errText(e) }); }
});
// Buildings in the map view: polygons from zoom 15, points below; ?annee=2022 or all; &sans_permis=1
app.get('/api/bati/bbox', async (req, res) => {
  const env = ['minLng', 'minLat', 'maxLng', 'maxLat'].map(x => parseFloat(req.query[x]));
  if (env.some(v => !Number.isFinite(v))) return res.status(400).json({ error: 'bbox manquante' });
  const z = parseFloat(req.query.z) || 14, yr = parseInt(req.query.annee, 10), nop = req.query.sans_permis === '1';
  try {
    const b = await batiSource();
    if (!b) return res.status(404).json({ error: 'Table « batiment_annee » introuvable' });
    const T = `${bq(b.s)}.${bq(b.t)}`, X = `x.${bq(b.g)}`;
    const where = [`${X} && ST_Transform(ST_MakeEnvelope($1, $2, $3, $4, 4326), ${b.srid})`];
    const vals = [...env];
    if (Number.isInteger(yr)) { vals.push(yr); where.push(`x.${bq(b.year)}::int = $${vals.length}`); }
    else where.push(`x.${bq(b.year)} IS NOT NULL`);
    const poly = z >= 15, lim = poly ? 9000 : 12000;
    const permit = `EXISTS (SELECT 1 FROM parcelle pa JOIN permis_construire bp ON bp.parcelle_id = pa.parcelle_id WHERE ST_Intersects(pa.geom, ST_Transform(ST_PointOnSurface(${X}), 32632)))`;
    const sql = (withPermit) => `SELECT x.${bq(b.year)}::int AS a, ${b.h ? `ROUND(x.${bq(b.h)}::numeric, 1)` : 'NULL'} AS h, ${b.area ? `ROUND(x.${bq(b.area)}::numeric)` : 'NULL'} AS s,
        ${withPermit ? permit : 'NULL'} AS p,
        ST_AsGeoJSON(${poly ? `ST_Transform(${X}, 4326)` : `ST_Transform(ST_PointOnSurface(${X}), 4326)`}, 6) AS g
      FROM ${T} x WHERE ${where.join(' AND ')}${withPermit && nop ? ` AND NOT ${permit}` : ''} ORDER BY x.${bq(b.year)} DESC LIMIT ${lim}`;
    let r;
    try { r = await b.run(sql(true), vals); } catch (e) { r = await b.run(sql(false), vals); }
    res.set('Cache-Control', 'public, max-age=300');
    res.json({ type: 'FeatureCollection', truncated: r.rows.length >= lim, features: r.rows.map(x => ({ type: 'Feature', properties: { a: x.a, h: x.h !== null ? Number(x.h) : null, s: x.s !== null ? Number(x.s) : null, p: x.p }, geometry: JSON.parse(x.g) })) });
  } catch (e) { res.status(500).json({ error: 'Lecture des bâtiments impossible', details: errText(e) }); }
});

// At start: are the two databases reachable, and do they hold the map tables? Written only when
// something is wrong, with what to do.
async function checkDatabases() {
  const want = ['Zonage_pos', 'Zonage_pduy', 'quartier', 'Yaounde', 'permis_construire', 'parcelle'];
  const sql = `SELECT current_database() AS db, ${want.map((t, i) => `to_regclass('public."${t}"') IS NOT NULL AS t${i}`).join(', ')}`;
  const res = {};
  for (const [where, run] of [['locale', db.localQuery], ['Supabase', cloudQ]]) {
    try { const r = (await run(sql)).rows[0]; res[where] = { db: r.db, missing: want.filter((t, i) => !r['t' + i]) }; }
    catch (e) { res[where] = { err: errText(e), code: e.code || (e.errors && e.errors[0] && e.errors[0].code) }; }
  }
  const L = res.locale, C = res.Supabase, out = [];
  if (C.err) out.push(`⚠️ Supabase injoignable (${C.err}).` + (/ENOTFOUND|EAI_AGAIN/.test(C.err + C.code) ? ' Adresse introuvable : pas d\'Internet, ou projet Supabase en pause (ouvrez supabase.com > votre projet > "Restore").'
    : /ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|ECONNREFUSED/.test(C.err + C.code) ? ' Le réseau ne passe pas : utilisez dans .env l\'adresse du "Session pooler" de Supabase (…pooler.supabase.com:5432, IPv4) au lieu de db.xxx.supabase.co.'
    : /password|authentication/i.test(C.err) ? ' Mot de passe Supabase refusé : vérifiez .env.' : ''));
  else if (C.missing.length) out.push(`⚠️ Supabase (${C.db}) : tables absentes : ${C.missing.join(', ')}.`);
  if (L.err && !/ECONNREFUSED/.test(L.err + L.code)) out.push(`⚠️ Base locale : ${L.err}`);
  else if (!L.err && L.missing.length === want.length) out.push(`ℹ️ La base locale "${L.db}" ne contient pas les tables de MBANI : vérifiez le nom de la base dans .env (celle où QGIS a importé les couches)${C.err ? ', ou rendez Supabase joignable' : ''}.`);
  else if (!L.err && L.missing.length) out.push(`ℹ️ Base locale "${L.db}" : tables absentes (lues dans Supabase) : ${L.missing.join(', ')}.`);
  if (out.length) console.warn(out.join('\n'));
}

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`Server running smoothly on http://localhost:${PORT}`);
  checkDatabases();
  ensureSchema();   // adds the missing columns and tables (proprietaire_id, decisions, documents, users, journal, satellite)
});
