const express = require('express');
const cors = require('cors');
const compression = require('compression'); // Compresses large GeoJSON payloads for performance
require('dotenv').config();

const db = require('./db'); // must export localQuery(sql, params) and cloudQuery(sql, params)

const app = express();

app.use(compression());
app.use(cors());
app.use(express.json({ limit: '6mb' }));   // scanned documents are sent as base64 text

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

// OPEN READING (as before the security changes): every GET address answers without login, in the browser bar
// and in the app, on localhost and on Render. Actions that CHANGE data (create, modify, delete, decide, upload)
// still need the administrator login. To lock the reading again, add OPEN_READ=0 to .env / Render Environment.
const OPEN_READ = String(process.env.OPEN_READ ?? '1') !== '0';
const openRead = (req) => OPEN_READ && (req.method === 'GET' || req.method === 'HEAD');
if (OPEN_READ) console.log('ℹ️  OPEN_READ: all GET addresses answer without login (set OPEN_READ=0 to lock them).');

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
  try { out.cloud = await db.cloudQuery(sql, params); } catch (e) { out.cloudError = e.message; }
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
async function queryWithLocalFirst(queryText, params = []) {
  try {
    return await db.localQuery(queryText, params);
  } catch (localErr) {
    try {
      return await db.cloudQuery(queryText, params);
    } catch (cloudErr) {
      console.error('Local error:', localErr.message, '| Cloud error:', cloudErr.message);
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
    const result = await queryWithLocalFirst(getBuildingPermitQuery(true))
      .catch(() => queryWithLocalFirst(getBuildingPermitQuery(false)));
    result.rows.forEach(r => { r.code_personnel = personalCode(r.proprietaire_id); });   // shown to staff only, to give to the owner
    res.status(200).json(result.rows);
  } catch (err) {
    console.error('Building Permit Query Error:', err.message);
    res.status(500).json({ error: 'Server error fetching building permit data', details: err.message });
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
app.get('/api/version', (req, res) => res.json({ version: 40, app: 'MBANI WebGIS', admin_configured: !!(process.env.ADMIN_USER && process.env.ADMIN_CODE), token_secret: !!process.env.TOKEN_SECRET }));

app.get('/api/public/permits', (req, res) => sendPublicPermits(res));
async function sendPublicPermits(res) {
  try {
    const result = await queryWithLocalFirst(getBuildingPermitQuery(true))
      .catch(() => queryWithLocalFirst(getBuildingPermitQuery(false)));
    const rows = result.rows.filter(r => r.permis_id).map(r => {
      const o = { ...r, _public: true };
      PERSONAL.forEach(k => delete o[k]);
      return o;
    });
    res.set('Cache-Control', 'no-store');
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'Server error fetching building permits', details: err.message }); }
}

// Explicit cloud / local endpoints (handy to compare both databases in Chrome)
app.get('/api/cloud-building-permit', adminOrLocal, async (req, res) => {
  try {
    const result = await db.cloudQuery(getBuildingPermitQuery());
    res.status(200).json(result.rows);
  } catch (err) {
    console.error('Cloud Database Query Error:', err.message);
    res.status(500).json({ error: 'Server error fetching cloud building permit', details: err.message });
  }
});

app.get('/api/local-building-permit', adminOrLocal, async (req, res) => {
  try {
    const result = await db.localQuery(getBuildingPermitQuery());
    res.status(200).json(result.rows);
  } catch (err) {
    console.error('Local Database Query Error:', err.message);
    res.status(500).json({ error: 'Server error fetching local building permit', details: err.message });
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
        "Hauteur_m_" AS hauteur_max,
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
        "Hauteur_m_" AS hauteur_max,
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
        hauteur_max: row.hauteur_max
      }
    }));

    res.json({ type: 'FeatureCollection', features });
  } catch (err) {
    console.error('Zoning BBox Query Error:', err.message);
    res.status(500).json({ error: 'Failed to fetch unified zoning data', details: err.message });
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
    console.error('Quartiers BBox Query Error:', err.message);
    res.status(500).json({ error: 'Failed to fetch quartiers data', details: err.message });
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
    console.error('Arrondissements Query Error:', err.message);
    res.status(500).json({ error: 'Failed to fetch arrondissements data', details: err.message });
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
    console.error('Yaounde Outline Query Error:', err.message);
    res.status(500).json({ error: 'Failed to fetch the outline of Yaoundé', details: err.message });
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
    const result = await db.cloudQuery(query, [Number.isInteger(year) ? year : null]);
    res.json(result.rows);
  } catch (err) {
    console.error('Permit Statistics Error:', err.message);
    res.status(500).json({ error: 'Failed to compute permit statistics', details: err.message });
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
    console.error('Parcelles BBox Query Error:', err.message);
    res.status(500).json({ error: 'Failed to fetch parcelles data', details: err.message });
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

// SITE ANALYSIS of a plot given by its corner coordinates (new file, before any parcel exists):
// arrondissement and quartier that contain the plot, POS zone(s) it lies in (with the share of the plot), constructibility.
// Body: { parcelle: [[lng, lat], ...] }
app.post('/api/analyse/site', requireStaff, async (req, res) => {
  const gj = ringGeoJSON(req.body && req.body.parcelle);
  if (!gj) return res.status(400).json({ error: 'Il faut au moins 3 bornes valides pour former la parcelle.' });
  const G = PLOT_SQL(1);
  const rows = async (sql) => { try { return (await queryWithLocalFirst(sql, [gj])).rows; } catch (e) { console.warn('Analyse site:', e.message.split('\n')[0]); return null; } };
  const zoneSql = (table, source) => `
    WITH g AS (SELECT ST_Transform(${G}, 32632) AS g)
    SELECT '${source}' AS source, z."Code" AS code, z."Vocation_1" AS vocation, z."CES" AS ces, z."COS" AS cos, z."Hauteur_m_" AS hauteur_max,
           ROUND((100 * ST_Area(ST_Intersection(ST_MakeValid(z.geom), g.g)) / NULLIF(ST_Area(g.g), 0))::numeric, 1) AS part
      FROM "${table}" z, g WHERE ST_Intersects(z.geom, g.g) ORDER BY part DESC NULLS LAST LIMIT 6`;
  const [arr, qua, pos, pdu] = await Promise.all([
    rows(`SELECT "ARRODISSEM" AS nom FROM "Yaounde" y WHERE ST_Intersects(y.geom, ST_Transform(ST_PointOnSurface(${G}), ST_SRID(y.geom))) LIMIT 1`),
    rows(`SELECT name, commune FROM quartier q WHERE ST_Intersects(q.geom, ST_Transform(ST_PointOnSurface(${G}), ST_SRID(q.geom))) LIMIT 1`),
    rows(zoneSql('Zonage_pos', 'POS')),
    rows(zoneSql('Zonage_pduy', 'PDU'))
  ]);
  if (!arr && !qua && !pos && !pdu) return res.status(503).json({ error: 'Couches spatiales (arrondissements, quartiers, zonage) injoignables.' });
  const zones = [...(pos || []), ...(pdu || [])].map(z => ({ ...z, part: z.part !== null ? Number(z.part) : null }));
  const main = (pos && pos[0]) || (pdu && pdu[0]) || null;    // the POS (detailed plan) has priority over the PDU
  const c = constructibility(main && main.vocation);
  const q = qua && qua[0];
  res.json({
    arrondissement: (arr && arr[0] && arr[0].nom) || (q && q.commune) || null,
    quartier: (q && q.name) || null,
    commune: (q && q.commune) || null,
    zone: main && { ...main, part: main.part !== null ? Number(main.part) : null },
    zones,
    constructibility_status: main ? c.status : 'Zone non couverte par le POS / PDU',
    status_color: main ? c.color : '#64748b'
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
        COALESCE(z_pos."Hauteur_m_", z_pdu."Hauteur_m_") AS zone_hauteur_max
      FROM parcelle pa
      LEFT JOIN "quartier" q ON ST_Intersects(ST_Transform(pa.geom, 4326), q.geom)
      LEFT JOIN "Zonage_pos" z_pos ON ST_Intersects(pa.geom, z_pos.geom)
      LEFT JOIN "Zonage_pduy" z_pdu ON ST_Intersects(pa.geom, z_pdu.geom)
      WHERE pa.parcelle_id = $1
      LIMIT 1;
    `;

    const result = await queryWithLocalFirst(query, [parcelId]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Parcel not found or outside covered spatial data limits.' });
    }

    const info = result.rows[0];
    const { status: constructibilityStatus, color: statusColor } = constructibility(info.zone_type);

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
      status_color: statusColor
    });
  } catch (err) {
    console.error('Spatial Info Error:', err.message);
    res.status(500).json({ error: 'Failed to evaluate spatial overlap', details: err.message });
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
        await db.cloudQuery(
          `INSERT INTO permis_construire (permis_id, numero_permis, proprietaire_id, personne_id, parcelle_id, usage_bati, status, arrondissement)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (permis_id) DO UPDATE SET
             numero_permis = EXCLUDED.numero_permis, proprietaire_id = EXCLUDED.proprietaire_id, personne_id = EXCLUDED.personne_id,
             parcelle_id = EXCLUDED.parcelle_id, usage_bati = EXCLUDED.usage_bati,
             status = EXCLUDED.status, arrondissement = EXCLUDED.arrondissement;`,
          [saved.permis_id, numero_permis, proprietaire_id, personne_id, parcelle_id, usage_bati, status, arrondissement]
        );
      } else {
        saved = (await db.cloudQuery(queryText, values)).rows[0];
      }
      cloudOk = true;
    } catch (e) { console.error('Cloud insert failed:', e.message); }

    if (!localOk && !cloudOk) throw new Error('Could not save in the local or the cloud database');

    res.status(201).json({
      message: localOk && cloudOk ? 'Permit saved in local and Supabase cloud databases.' : 'Permit saved in one database only.',
      local: localOk,
      cloud: cloudOk,
      record: saved
    });
  } catch (err) {
    console.error('Database Insertion Error:', err);
    res.status(500).json({ error: 'Failed to insert record', details: err.message });
  }
});

// Auto-Create Tables in Supabase Cloud from Backend
app.get('/api/setup-cloud-tables', adminOrLocal, async (req, res) => {
  try {
    await db.cloudQuery(`CREATE EXTENSION IF NOT EXISTS postgis;`);

    await db.cloudQuery(`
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

    await db.cloudQuery(`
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

    await db.cloudQuery(`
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

    await db.cloudQuery(`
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

    await db.cloudQuery(`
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
          geom GEOMETRY(Polygon, 32632),
          superficie_calculee NUMERIC GENERATED ALWAYS AS (ST_Area(geom)) STORED
      );
    `);

    res.status(200).json({ message: 'All Supabase tables and PostGIS schemas created successfully by the backend!' });
  } catch (err) {
    console.error('Table setup error:', err);
    res.status(500).json({ error: 'Failed to create tables', details: err.message });
  }
});

// Helpers for the migration route: one upsert on the cloud that records any row error
// Runs one INSERT ... ON CONFLICT DO UPDATE on the cloud and records any row error
async function cloudUpsert(stats, id, sql, params) {
  try { await db.cloudQuery(sql, params); stats.ok++; }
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
      await db.cloudQuery(`SELECT setval(pg_get_serial_sequence('${t}', '${pk}'), COALESCE(MAX(${pk}), 1)) FROM ${t};`).catch(() => {});
    }

    const failed = sProp.errors.length + sPerson.errors.length + sParcel.errors.length + sCU.errors.length + sPermit.errors.length;
    res.status(200).json({
      message: `Migrated ${sProp.ok} proprietaires, ${sPerson.ok} personnes, ${sParcel.ok} parcelles, ${sCU.ok} certificats d'urbanisme, and ${sPermit.ok} permis de construire to Supabase Cloud (existing rows updated). Failed rows: ${failed}.`,
      errors: { proprietaire: sProp.errors, personne: sPerson.errors, parcelle: sParcel.errors, certificat_urbanisme: sCU.errors, permis_construire: sPermit.errors }
    });
  } catch (err) {
    console.error('Migration error:', err);
    res.status(500).json({ error: 'Migration failed', details: err.message });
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
      const [l, c] = await Promise.all([db.localQuery(sql), db.cloudQuery(sql)]);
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
    res.status(500).json({ error: 'Could not compare databases', details: err.message });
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
  `CREATE INDEX IF NOT EXISTS batiment_satellite_geom_idx ON batiment_satellite USING GIST (geom)`
];
async function ensureSchema() {
  for (const [name, run] of [['local', db.localQuery], ['cloud', db.cloudQuery]]) {
    for (const sql of SCHEMA_SQL) {
      try { await run(sql); } catch (e) { console.warn(`Schema (${name}):`, e.message.split('\n')[0]); }
    }
  }
}

// Documents: Supabase first, local database as fallback
async function docQuery(sql, params = []) {
  try { return { r: await db.cloudQuery(sql, params), where: 'cloud' }; }
  catch (cloudErr) {
    try { return { r: await db.localQuery(sql, params), where: 'local' }; }
    catch (localErr) { console.error('Cloud error:', cloudErr.message, '| Local error:', localErr.message); throw localErr; }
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
  } catch (e) { res.status(500).json({ error: 'Could not read the archive', details: e.message }); }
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
  } catch (e) { res.status(500).json({ error: 'Could not read the document', details: e.message }); }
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
    logEvent(req, 'document ajouté', col === 'permis_id' ? id : null, `${col === 'dossier_id' ? 'dossier ' + id + ' · ' : ''}${type} · ${name}`);
    res.status(201).json({ where, document: r.rows[0] });
  } catch (e) { res.status(500).json({ error: 'Could not save the document', details: e.message }); }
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
  } catch (e) { res.status(500).json({ error: 'Could not read the archive', details: e.message }); }
});

// Delete a document (administrators only)
app.delete('/api/documents/:docId', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.docId, 10);
  try {
    const { r } = await docQuery('DELETE FROM document_scan WHERE doc_id = $1 RETURNING doc_id, permis_id, nom_fichier', [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Document not found' });
    logEvent(req, 'document supprimé', r.rows[0].permis_id, r.rows[0].nom_fichier);
    res.json({ deleted: id });
  } catch (e) { res.status(500).json({ error: 'Could not delete the document', details: e.message }); }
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
  } catch (e) { res.status(500).json({ error: 'Recherche impossible', details: e.message }); }
});

// The citizen's own permits (same columns as the staff register, but only his rows)
app.get('/api/citoyen/permits', requireRole('citoyen'), async (req, res) => {
  try {
    const wrap = (q) => `SELECT * FROM (${q.trim().replace(/;$/, '')}) v WHERE v.permis_id = ANY($1::int[])`;
    const ids = req.user.permits || [];
    const result = await queryWithLocalFirst(wrap(getBuildingPermitQuery(true)), [ids])
      .catch(() => queryWithLocalFirst(wrap(getBuildingPermitQuery(false)), [ids]));
    res.json(result.rows);
  } catch (e) { res.status(500).json({ error: 'Lecture du dossier impossible', details: e.message }); }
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
  usage_bati: 30, nombre_niveaux: 30, cout_estime: 30, architecte: 100, observations: 500, zone_code: 30, zone_vocation: 150 };
function cleanDossier(b = {}) {
  const o = {};
  for (const [f, t] of Object.entries(DOSSIER_FIELDS)) {
    if (!(f in b)) continue;
    let v = b[f];
    if (v === '' || v === null || v === undefined) { o[f] = null; continue; }
    if (t === 'date') v = /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v) : null;
    else if (t === 'num') v = Number.isFinite(+v) ? +v : null;
    else v = String(v).trim().slice(0, t);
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
         x.nombre_niveaux, x.cout_estime, x.architecte, x.decision, x.date_decision, x.motif_decision, x.permis_id,
         x.numero_permis, x.observations, x.agent, x.date_creation, x.date_maj,
         ST_Y(x.geom) AS lat, ST_X(x.geom) AS lng,
         x.zone_code, x.zone_vocation, ST_AsGeoJSON(x.geom_parcelle, 9) AS parcelle_geojson,
         (SELECT COUNT(*) FROM document_scan d WHERE d.dossier_id = x.dossier_id)::int AS nb_docs
    FROM instruction.dossier x`;
const getDossier = async (id) => (await docQuery(`${DOSSIER_SELECT} WHERE x.dossier_id = $1`, [id])).r.rows[0];

app.get('/api/dossiers', requireStaff, async (req, res) => {
  try {
    const { r, where } = await docQuery(`${DOSSIER_SELECT} ORDER BY x.date_depot DESC, x.dossier_id DESC`);
    res.json({ where, dossiers: r.rows });
  } catch (e) { res.status(500).json({ error: 'Registre des dossiers indisponible', details: e.message }); }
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
  vals.push(String(req.user.name || '').slice(0, 100));
  try {
    const { r } = await docQuery(`INSERT INTO instruction.dossier (${cols.concat(['geom', 'geom_parcelle', 'agent']).join(', ')})
      VALUES (${cols.map((_, i) => '$' + (i + 1)).concat([geomSql, plotSql, '$' + vals.length]).join(', ')}) RETURNING dossier_id`, vals);
    const id = r.rows[0].dossier_id;
    // automatic file number when none was typed, e.g. D2026-00042
    if (!d.numero_dossier) await docQuery(`UPDATE instruction.dossier SET numero_dossier = 'D' || to_char(date_depot, 'YYYY') || '-' || lpad(dossier_id::text, 5, '0') WHERE dossier_id = $1`, [id]);
    logEvent(req, 'dossier déposé', null, `dossier ${id} · ${d.proprietaire_nom}`);
    res.status(201).json(await getDossier(id));
  } catch (e) {
    res.status(/unique|duplicate/i.test(e.message) ? 409 : 500).json({ error: /unique|duplicate/i.test(e.message) ? 'Ce N° de dossier existe déjà.' : 'Enregistrement impossible', details: e.message });
  }
});

// Correct a file (not after authorisation: the permit is then the reference)
app.put('/api/dossiers/:id', requireStaff, async (req, res) => {
  const id = parseInt(req.params.id, 10), d = cleanDossier(req.body);
  try {
    const cur = await getDossier(id);
    if (!cur) return res.status(404).json({ error: 'Dossier introuvable' });
    if (cur.decision === 'Accordé') return res.status(409).json({ error: 'Dossier déjà accordé : modifiez le permis de construire.' });
    if ('proprietaire_nom' in d && !d.proprietaire_nom) return res.status(400).json({ error: 'Le nom du propriétaire est obligatoire.' });
    const sets = Object.keys(d).map((k, i) => `${k} = $${i + 2}`), vals = [id, ...Object.values(d)];
    const { lat, lng } = req.body || {};
    if (okLatLng(lat, lng)) { vals.push(+lng, +lat); sets.push(`geom = ST_SetSRID(ST_MakePoint($${vals.length - 1}, $${vals.length}), 4326)`); }
    else if (lat === null) sets.push('geom = NULL');
    const plot = ringGeoJSON(req.body && req.body.parcelle);
    if (plot) { vals.push(plot); sets.push(`geom_parcelle = ${PLOT_SQL(vals.length)}`); }
    else if (req.body && req.body.parcelle === null) sets.push('geom_parcelle = NULL');
    sets.push('date_maj = now()');
    await docQuery(`UPDATE instruction.dossier SET ${sets.join(', ')} WHERE dossier_id = $1`, vals);
    res.json(await getDossier(id));
  } catch (e) { res.status(/unique|duplicate/i.test(e.message) ? 409 : 500).json({ error: /unique|duplicate/i.test(e.message) ? 'Ce N° de dossier existe déjà.' : 'Modification impossible', details: e.message }); }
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
    await docQuery(`UPDATE instruction.dossier SET decision = $2, motif_decision = $3,
        date_decision = CASE WHEN $2 = 'En attente' THEN NULL ELSE COALESCE($4::date, CURRENT_DATE) END, date_maj = now()
      WHERE dossier_id = $1`, [id, decision, motif ? String(motif).slice(0, 500) : null, /^\d{4}-\d{2}-\d{2}$/.test(date_decision || '') ? date_decision : null]);
    logEvent(req, decision === 'Refusé' ? 'dossier refusé' : 'dossier remis en attente', null, `${cur.numero_dossier}${motif ? ' — ' + motif : ''}`);
    res.json(await getDossier(id));
  } catch (e) { res.status(500).json({ error: 'Enregistrement impossible', details: e.message }); }
});

// AUTHORISATION: the file becomes a building permit in the main tables of Supabase
app.post('/api/dossiers/:id/accorder', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const { numero_permis, arrete_number = null, observation = null } = req.body || {};
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body && req.body.date_decision || '') ? req.body.date_decision : new Date().toISOString().slice(0, 10);
  if (!String(numero_permis || '').trim()) return res.status(400).json({ error: 'Le N° du permis de construire est obligatoire.' });
  const num = String(numero_permis).trim().slice(0, 60);
  let d;
  try { d = await getDossier(id); } catch (e) { return res.status(500).json({ error: 'Registre des dossiers indisponible', details: e.message }); }
  if (!d) return res.status(404).json({ error: 'Dossier introuvable' });
  if (d.decision === 'Accordé') return res.status(409).json({ error: 'Ce dossier est déjà accordé (permis ' + (d.numero_permis || '') + ').' });
  const C = db.cloudQuery;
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
    // 3. the building permit, linked to its parcel when there is one
    let permit;
    try {
      permit = (await C(`INSERT INTO permis_construire (proprietaire_id, numero_permis, arrondissement, arrete_number,
            nature_travaux, usage_bati, nombre_planchers, status, input_database_date, issue_date, date_depot, dossier_id, parcelle_id)
          VALUES ($1, $2, $3, $4, $5, $6, $7, 'Délivré', CURRENT_DATE, $8, $9, $10, $11) RETURNING *`,
        [owner.proprietaire_id, num, d.arrondissement, arrete_number ? String(arrete_number).slice(0, 60) : null,
         d.nature_travaux, d.usage_bati, d.nombre_niveaux, date, d.date_depot, id, parcel ? parcel.parcelle_id : null])).rows[0];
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
          nature_travaux, usage_bati, nombre_planchers, status, input_database_date, issue_date, date_depot, dossier_id, parcelle_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) ON CONFLICT (permis_id) DO NOTHING`,
        [permit.permis_id, owner.proprietaire_id, num, permit.arrondissement, permit.arrete_number, permit.nature_travaux,
         permit.usage_bati, permit.nombre_planchers, permit.status, permit.input_database_date, permit.issue_date, permit.date_depot, id, permit.parcelle_id]);
      local = true;
    } catch (e) { /* no local database (Render) or offline: "Copier la base locale" / migrate keeps them in step later */ }
    logEvent(req, 'dossier accordé → permis', permit.permis_id, `${d.numero_dossier} → permis ${num}${parcel ? ' (parcelle ' + parcel.plot_no + ')' : ''}`);
    res.json({ dossier: await getDossier(id), permis_id: permit.permis_id, proprietaire_id: owner.proprietaire_id, parcelle_id: parcel ? parcel.parcelle_id : null,
      parcel_created: !!parcel, saved_cloud: true, saved_local: local });
  } catch (e) {
    res.status(503).json({ error: 'Supabase injoignable ou refus de la base : le permis n\'a pas été créé. Réessayez quand la connexion revient.', details: e.message });
  }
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
    try { r = await db.cloudQuery(sql, [minConf]); } catch (e) { r = await db.localQuery(sql, [minConf]); }
    const data = { available: r.rows.length > 0, confiance: minConf, computed_at: new Date().toISOString(), rows: r.rows };
    if (!data.available) data.message = 'La table batiment_satellite est vide : importez les bâtiments (voir LISEZ-MOI).';
    SAT_CACHE.set(key, { t: Date.now(), data });
    res.json(data);
  } catch (e) {
    res.json({ available: false, message: 'Analyse satellite indisponible : ' + e.message.split('\n')[0] });
  }
});

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`Server running smoothly on http://localhost:${PORT}`);
  ensureSchema();   // adds the missing columns and tables (proprietaire_id, decisions, documents, users, journal, satellite)
});
