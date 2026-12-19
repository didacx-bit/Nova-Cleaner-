'use strict';
/*
 * Gestión de incidencias de Nova Cleaner
 * - Producción (Render + Neon): usa PostgreSQL si existe DATABASE_URL.
 *   Las fotos se guardan DENTRO de la base de datos, porque el disco del
 *   plan gratuito de Render se borra al reiniciar/dormir el servicio.
 * - Local (sin DATABASE_URL): usa SQLite (node:sqlite) en data/local.db,
 *   para poder probarla sin cuentas ni servicios externos.
 * - Urbanizaciones (v1.3): cada incidencia pertenece a una urbanización
 *   (NovaTerra y dos de ejemplo al principio; Juanan y el administrador
 *   pueden crear más). Las incidencias que un vecino registra en la app
 *   de NovaTerra aparecen aquí dentro de la urbanización NovaTerra, y el
 *   cambio de estado que se haga aquí se refleja allí. Las notas de
 *   aquí son personales de Nova Cleaner: nunca viajan a NovaTerra. Las
 *   incidencias dadas de alta aquí se quedan solo aquí. La sincronización
 *   es por API interna con secreto compartido (SYNC_SECRET) y cola de
 *   reintentos; ver README, «Integración con NovaTerra».
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
// Versión de la aplicación: se define en UN solo sitio, el campo
// "version" de package.json (ej. "1.1.0" se muestra como «Versión 1.1»).
// Para publicar una versión nueva, subir ese número antes de subir el
// código a GitHub (ver README, «Versión y cómo echar para atrás»).
const APP_VERSION = require('./package.json').version.replace(/\.0$/, '');
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_DAYS = 30;
const MAX_BODY = 4 * 1024 * 1024; // 4 MB (foto ya comprimida en el móvil)
const MAX_PHOTO = 1536 * 1024; // 1,5 MB por foto

/* Integración con NovaTerra (v1.3): secreto compartido y dirección de
 * la otra app, SOLO en variables de entorno (en Render las pega Diego;
 * nunca en el código ni en el repo). Sin ellas la app funciona igual,
 * sin sincronizar, y los avisos de estado quedan en cola. */
const SYNC_SECRET = (process.env.SYNC_SECRET || '').trim();
const NOVATERRA_URL = (process.env.NOVATERRA_URL || '').trim().replace(/\/+$/, '');
const SYNC_TIMEOUT_MS = Math.max(500, Number(process.env.SYNC_TIMEOUT_MS) || 20000);
const SYNC_RETRY_MS = Math.max(250, Number(process.env.SYNC_RETRY_MS) || 60000);
const syncConfigured = SYNC_SECRET.length >= 16 && /^https?:\/\/[^/\s]+/.test(NOVATERRA_URL);
if ((SYNC_SECRET || NOVATERRA_URL) && !syncConfigured) {
  console.log('Sincronización con NovaTerra desactivada: revisa SYNC_SECRET ' +
    '(16+ caracteres) y NOVATERRA_URL en el entorno (sin valores en los logs).');
}

/* Correo al administrador (v1.3.4): en la ventana de la incidencia,
 * al finalizarla se habilita el botón «Enviar al administrador», que
 * manda su ficha por correo al administrador de la urbanización
 * (communities.admin_email, v1.3.3), si lo tiene, con copia oculta
 * (bcc, v1.3.5) al propio remitente EMAIL_FROM: el administrador no
 * ve que va copia. Nada se envía solo.
 * El envío va por la API de Brevo (plan gratuito, sin dependencias:
 * fetch de Node) y SOLO si Diego ha pegado en Render BREVO_API_KEY y
 * EMAIL_FROM (remitente verificado en Brevo). Sin esas variables la
 * app funciona igual: finalizar no se bloquea y el botón avisa de que
 * el envío no está configurado; queda anotado en el historial.
 * Resolución (v1.3.6, petición de Diego): en la ventana de la
 * incidencia se indica la descripción de la resolución y una foto
 * anterior y otra posterior a la reparación; las tres cosas viajan
 * en la ficha por correo al administrador. Como las notas, NO viajan
 * a NovaTerra: son de Nova Cleaner.
 * EMAIL_API_URL solo sirve para probar en local con un servidor de
 * captura; en producción no se pone y se usa la API de Brevo. */
const BREVO_API_KEY = (process.env.BREVO_API_KEY || '').trim();
const EMAIL_FROM = (process.env.EMAIL_FROM || '').trim();
const EMAIL_FROM_NAME = cleanTextEnv(process.env.EMAIL_FROM_NAME, 80) || 'Nova Cleaner';
const EMAIL_API_URL = (process.env.EMAIL_API_URL || 'https://api.brevo.com/v3/smtp/email').trim();
const EMAIL_TIMEOUT_MS = Math.max(500, Number(process.env.EMAIL_TIMEOUT_MS) || 10000);
function cleanTextEnv(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}
const emailConfigured = BREVO_API_KEY.length >= 8 &&
  /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(EMAIL_FROM) &&
  /^https?:\/\/[^/\s]+/.test(EMAIL_API_URL);
if ((BREVO_API_KEY || EMAIL_FROM) && !emailConfigured) {
  console.log('Correo al administrador desactivado: revisa BREVO_API_KEY y ' +
    'EMAIL_FROM en el entorno (sin valores en los logs).');
}

/* ---------------- Base de datos (Postgres o SQLite) ---------------- */
let db;
async function initDb() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: /sslmode=require/.test(process.env.DATABASE_URL) ? { rejectUnauthorized: false } : undefined,
      max: 3,
    });
    db = {
      kind: 'postgres',
      async query(sql, params = []) {
        const r = await pool.query(sql, params);
        return r.rows;
      },
    };
  } else {
    const { DatabaseSync } = require('node:sqlite');
    const dbPath = process.env.SQLITE_PATH || path.join(__dirname, 'data', 'local.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const sqlite = new DatabaseSync(dbPath);
    db = {
      kind: 'sqlite',
      async query(sql, params = []) {
        const translated = sql.replace(/\$\d+/g, '?');
        const stmt = sqlite.prepare(translated);
        if (/^\s*(select|with|pragma)/i.test(translated)) return stmt.all(...params);
        stmt.run(...params);
        return [];
      },
    };
  }

  const blob = db.kind === 'postgres' ? 'BYTEA' : 'BLOB';
  const tables = [
    `CREATE TABLE IF NOT EXISTS users (
       id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL,
       password_hash TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS sessions (
       token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS incidents (
       id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
       location TEXT NOT NULL DEFAULT '', priority TEXT NOT NULL DEFAULT 'media',
       status TEXT NOT NULL DEFAULT 'pendiente', created_by TEXT NOT NULL,
       community_id TEXT NOT NULL DEFAULT '',
       external_source TEXT NOT NULL DEFAULT '', external_id TEXT NOT NULL DEFAULT '',
       external_type TEXT NOT NULL DEFAULT '', external_author TEXT NOT NULL DEFAULT '',
       resolution TEXT NOT NULL DEFAULT '',
       created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS photos (
       id TEXT PRIMARY KEY, incident_id TEXT NOT NULL, data ${blob} NOT NULL,
       mime TEXT NOT NULL, uploaded_by TEXT NOT NULL, created_at TEXT NOT NULL,
       external_id TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT '')`,
    `CREATE TABLE IF NOT EXISTS events (
       id TEXT PRIMARY KEY, incident_id TEXT NOT NULL, username TEXT NOT NULL,
       type TEXT NOT NULL, message TEXT NOT NULL, created_at TEXT NOT NULL,
       external_id TEXT NOT NULL DEFAULT '')`,
    // Urbanizaciones a las que Nova Cleaner da servicio (v1.3).
    `CREATE TABLE IF NOT EXISTS communities (
       id TEXT PRIMARY KEY, name TEXT NOT NULL,
       active INTEGER NOT NULL DEFAULT 1, is_example INTEGER NOT NULL DEFAULT 0,
       admin_email TEXT NOT NULL DEFAULT '',
       created_by TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL DEFAULT '')`,
    // Cola de avisos de estado hacia NovaTerra: si la otra app duerme
    // (Render Free) o falla, el aviso se reintenta sin bloquear a Juanan.
    `CREATE TABLE IF NOT EXISTS sync_outbox (
       id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL,
       attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT '',
       created_at TEXT NOT NULL)`,
    // Copias de NovaTerra eliminadas aquí por el administrador: no deben
    // resucitar si el vecino edita después su incidencia en NovaTerra.
    `CREATE TABLE IF NOT EXISTS sync_tombstones (
       external_id TEXT PRIMARY KEY, created_at TEXT NOT NULL)`,
  ];
  for (const t of tables) await db.query(t);

  await migrateColumns(blob);
  await seedCommunities();

  // Usuarios iniciales pedidos por Diego. Solo se crean la primera vez;
  // después las contraseñas se cambian desde Ajustes dentro de la app.
  await seedUser('admin', process.env.ADMIN_PASSWORD || 'admin', 'administrador');
  await seedUser('juanan', process.env.JUANAN_PASSWORD || 'juanan', 'usuario');
}

/*
 * Migración de la base actual (v1.3): la base de producción ya tiene
 * users/sessions/incidents/photos/events sin las columnas nuevas, y
 * CREATE TABLE IF NOT EXISTS no las añade (lección de NovaTerra
 * v1.1.1). Aquí se añaden las que falten, con DEFAULT, sin tocar ni
 * borrar datos. Idempotente: en una base al día no hace nada.
 */
async function existingColumns(table) {
  if (db.kind === 'postgres') {
    const rows = await db.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = $1`, [table]);
    return new Set(rows.map((r) => r.column_name));
  }
  const rows = await db.query(`PRAGMA table_info(${table})`);
  return new Set(rows.map((r) => r.name));
}
async function migrateColumns(blob) {
  const additions = {
    users: [
      ['username', "TEXT NOT NULL DEFAULT ''"],
      ['password_hash', "TEXT NOT NULL DEFAULT ''"],
      ['role', "TEXT NOT NULL DEFAULT 'usuario'"],
      ['created_at', "TEXT NOT NULL DEFAULT ''"],
    ],
    sessions: [
      ['user_id', "TEXT NOT NULL DEFAULT ''"],
      ['expires_at', "TEXT NOT NULL DEFAULT ''"],
    ],
    incidents: [
      ['title', "TEXT NOT NULL DEFAULT ''"],
      ['description', "TEXT NOT NULL DEFAULT ''"],
      ['location', "TEXT NOT NULL DEFAULT ''"],
      ['priority', "TEXT NOT NULL DEFAULT 'media'"],
      ['status', "TEXT NOT NULL DEFAULT 'pendiente'"],
      ['created_by', "TEXT NOT NULL DEFAULT ''"],
      ['community_id', "TEXT NOT NULL DEFAULT ''"],
      ['external_source', "TEXT NOT NULL DEFAULT ''"],
      ['external_id', "TEXT NOT NULL DEFAULT ''"],
      ['external_type', "TEXT NOT NULL DEFAULT ''"],
      ['external_author', "TEXT NOT NULL DEFAULT ''"],
      // Descripción de la resolución (v1.3.6): cómo se resolvió, para
      // la ficha que se envía al administrador.
      ['resolution', "TEXT NOT NULL DEFAULT ''"],
      ['created_at', "TEXT NOT NULL DEFAULT ''"],
      ['updated_at', "TEXT NOT NULL DEFAULT ''"],
    ],
    photos: [
      ['incident_id', "TEXT NOT NULL DEFAULT ''"],
      ['data', `${blob} NOT NULL DEFAULT ''`],
      ['mime', "TEXT NOT NULL DEFAULT ''"],
      ['uploaded_by', "TEXT NOT NULL DEFAULT ''"],
      ['created_at', "TEXT NOT NULL DEFAULT ''"],
      ['external_id', "TEXT NOT NULL DEFAULT ''"],
      // '' = foto normal/de seguimiento; 'antes' y 'despues' = foto
      // anterior y posterior a la reparación (v1.3.6), una de cada.
      ['kind', "TEXT NOT NULL DEFAULT ''"],
    ],
    events: [
      ['incident_id', "TEXT NOT NULL DEFAULT ''"],
      ['username', "TEXT NOT NULL DEFAULT ''"],
      ['type', "TEXT NOT NULL DEFAULT ''"],
      ['message', "TEXT NOT NULL DEFAULT ''"],
      ['created_at', "TEXT NOT NULL DEFAULT ''"],
      ['external_id', "TEXT NOT NULL DEFAULT ''"],
    ],
    communities: [
      ['name', "TEXT NOT NULL DEFAULT ''"],
      ['active', 'INTEGER NOT NULL DEFAULT 1'],
      ['is_example', 'INTEGER NOT NULL DEFAULT 0'],
      // E-mail de contacto del administrador de la urbanización (v1.3.3).
      ['admin_email', "TEXT NOT NULL DEFAULT ''"],
      ['created_by', "TEXT NOT NULL DEFAULT ''"],
      ['created_at', "TEXT NOT NULL DEFAULT ''"],
    ],
    sync_outbox: [
      ['kind', "TEXT NOT NULL DEFAULT ''"],
      ['payload', "TEXT NOT NULL DEFAULT ''"],
      ['attempts', 'INTEGER NOT NULL DEFAULT 0'],
      ['last_error', "TEXT NOT NULL DEFAULT ''"],
      ['created_at', "TEXT NOT NULL DEFAULT ''"],
    ],
  };
  for (const [table, columns] of Object.entries(additions)) {
    const existing = await existingColumns(table);
    for (const [column, definition] of columns) {
      if (existing.has(column)) continue;
      const ifNotExists = db.kind === 'postgres' ? 'IF NOT EXISTS ' : '';
      await db.query(`ALTER TABLE ${table} ADD COLUMN ${ifNotExists}${column} ${definition}`);
      console.log(`Migración: columna ${table}.${column} añadida.`);
    }
  }
  // Una copia de NovaTerra por incidencia de origen (idempotencia), y
  // lo mismo para sus fotos y notas sincronizadas.
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS incidents_external_idx
    ON incidents (external_source, external_id) WHERE external_id <> ''`);
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS photos_external_idx
    ON photos (external_id) WHERE external_id <> ''`);
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS events_external_idx
    ON events (external_id) WHERE external_id <> ''`);
}

/* Urbanizaciones iniciales (decisión de Diego, 2026-12-17): NovaTerra
 * y dos ficticias de ejemplo, que Juanan/Diego pueden renombrar o
 * desactivar cuando quieran. La siembra es por id: no duplica ni pisa
 * cambios. «Sin asignar» solo aparece si hay incidencias anteriores a
 * las urbanizaciones (o si se crea una sin elegir): así ninguna
 * incidencia vieja se atribuye a una urbanización que no es la suya;
 * se puede mover editándola. */
const NOVATERRA_COMMUNITY_ID = 'novaterra';
const UNASSIGNED_COMMUNITY_ID = 'sin-asignar';
async function ensureCommunity(id, name, isExample = 0, createdBy = '') {
  const rows = await db.query('SELECT id FROM communities WHERE id = $1', [id]);
  if (rows.length) return false;
  await db.query(
    `INSERT INTO communities (id, name, active, is_example, created_by, created_at)
     VALUES ($1,$2,1,$3,$4,$5)`,
    [id, name, isExample, createdBy, new Date().toISOString()]);
  return true;
}
async function seedCommunities() {
  await ensureCommunity(NOVATERRA_COMMUNITY_ID, 'NovaTerra');
  await ensureCommunity('residencial-mirador', 'Residencial Mirador (ejemplo)', 1);
  await ensureCommunity('jardines-del-sur', 'Jardines del Sur (ejemplo)', 1);
  const orphans = await db.query(
    "SELECT COUNT(*) AS n FROM incidents WHERE community_id = ''");
  if (Number(orphans[0].n) > 0) {
    await ensureCommunity(UNASSIGNED_COMMUNITY_ID, 'Sin asignar');
    await db.query(
      "UPDATE incidents SET community_id = $1 WHERE community_id = ''",
      [UNASSIGNED_COMMUNITY_ID]);
    console.log(`Urbanizaciones: ${orphans[0].n} incidencia(s) anteriores ` +
      'quedan en «Sin asignar» (se pueden mover editándolas).');
  }
}
async function getCommunity(id) {
  const rows = await db.query('SELECT * FROM communities WHERE id = $1', [id]);
  return rows[0] || null;
}
function publicCommunity(row) {
  return {
    id: row.id, name: row.name, active: Number(row.active) !== 0,
    is_example: Number(row.is_example) === 1,
    locked: row.id === NOVATERRA_COMMUNITY_ID || row.id === UNASSIGNED_COMMUNITY_ID,
    admin_email: row.admin_email || '',
    incident_count: Number(row.incident_count || 0),
    created_by: row.created_by || '', created_at: row.created_at,
  };
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64);
  return crypto.timingSafeEqual(candidate, Buffer.from(hash, 'hex'));
}
async function seedUser(username, password, role) {
  const rows = await db.query('SELECT id FROM users WHERE username = $1', [username]);
  if (rows.length) return;
  await db.query(
    'INSERT INTO users (id, username, password_hash, role, created_at) VALUES ($1,$2,$3,$4,$5)',
    [crypto.randomUUID(), username, hashPassword(password), role, new Date().toISOString()]
  );
}

/* ---------------- Utilidades HTTP ---------------- */
function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('La foto es demasiado grande'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('Datos no válidos'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
async function currentUser(req) {
  const token = parseCookies(req).session ||
    (String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') || null);
  if (!token) return null;
  const rows = await db.query(
    `SELECT u.id, u.username, u.role, s.expires_at FROM sessions s
     JOIN users u ON u.id = s.user_id WHERE s.token = $1`, [token]);
  if (!rows.length || new Date(rows[0].expires_at) < new Date()) return null;
  return { id: rows[0].id, username: rows[0].username, role: rows[0].role, token };
}
function cleanText(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}
/* E-mail de contacto del administrador de una urbanización (v1.3.3):
 * opcional; vacío vale. Si se pone algo, que tenga forma de e-mail. */
function parseAdminEmail(value) {
  const email = cleanText(value, 120);
  if (!email) return { email: '' };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return { error: 'Ese e-mail no parece válido. Revísalo o déjalo vacío.' };
  }
  return { email };
}
function parsePhoto(dataUrl) {
  if (!dataUrl) return null;
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl));
  if (!m) throw Object.assign(new Error('Formato de foto no válido'), { status: 400 });
  const data = Buffer.from(m[2], 'base64');
  if (data.length > MAX_PHOTO) throw Object.assign(new Error('La foto supera 1,5 MB'), { status: 413 });
  return { mime: m[1], data };
}
async function addEvent(incidentId, username, type, message, externalId = '') {
  const id = crypto.randomUUID();
  await db.query(
    `INSERT INTO events (id, incident_id, username, type, message, created_at, external_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [id, incidentId, username, type, message, new Date().toISOString(), externalId]);
  return id;
}
async function getIncident(id) {
  const rows = await db.query(
    `SELECT i.*, c.name AS community_name FROM incidents i
     LEFT JOIN communities c ON c.id = i.community_id WHERE i.id = $1`, [id]);
  return rows[0] || null;
}
async function getIncidentByExternal(externalId) {
  const rows = await db.query(
    `SELECT i.*, c.name AS community_name FROM incidents i
     LEFT JOIN communities c ON c.id = i.community_id
     WHERE i.external_source = 'novaterra' AND i.external_id = $1`, [externalId]);
  return rows[0] || null;
}
const STATUSES = ['pendiente', 'iniciada', 'finalizada'];
const PRIORITIES = ['baja', 'media', 'alta'];

/* ---------------- Correo de ficha al administrador (v1.3.4) ---------------- */
const fmtDateEmail = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso || '') :
    new Intl.DateTimeFormat('es-ES', {
      timeZone: 'Europe/Madrid', day: '2-digit', month: '2-digit',
      year: 'numeric', hour: '2-digit', minute: '2-digit',
    }).format(d);
};
const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Fecha y hora de envío con segundos, para el asunto (v1.3.8).
const fmtSentEmail = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' :
    new Intl.DateTimeFormat('es-ES', {
      timeZone: 'Europe/Madrid', day: '2-digit', month: '2-digit',
      year: 'numeric', hour: '2-digit', minute: '2-digit',
      second: '2-digit',
    }).format(d);
};

// Ficha de la incidencia para el correo (texto y HTML con los mismos
// datos). photoInfo: { total, attached, antes, despues } — si la foto
// anterior/posterior a la reparación va adjunta (v1.3.6).
function incidentEmail(incident, finishedBy, finishedAt, photoInfo, sentAt) {
  const author = incident.external_id && incident.external_author
    ? incident.external_author : incident.created_by;
  const rows = [
    ['Incidencia', incident.title],
    ['Urbanización', incident.community_name || 'Sin asignar'],
    ['Ubicación', incident.location || '—'],
    ['Prioridad', incident.priority || 'sin asignar'],
    ['Descripción', incident.description || '—'],
    ['Registrada', `${fmtDateEmail(incident.created_at)} por ${author}`],
    ['Finalizada', `${fmtDateEmail(finishedAt)} por ${finishedBy}`],
    ['Descripción de la resolución', incident.resolution || '—'],
  ];
  if (incident.external_source === 'novaterra') {
    rows.push(['Origen', 'Registrada por un vecino en NovaTerra']);
  }
  if (photoInfo.antes || photoInfo.despues) {
    const cuales = [
      photoInfo.antes ? 'anterior a la reparación (foto-antes-de-la-reparacion)' : '',
      photoInfo.despues ? 'posterior a la reparación (foto-despues-de-la-reparacion)' : '',
    ].filter(Boolean).join(' y ');
    rows.push(['Fotos antes/después', `Adjunta(s): ${cuales}`]);
  }
  if (photoInfo.total > photoInfo.attached) {
    rows.push(['Fotos', `${photoInfo.attached} adjunta(s) de ${photoInfo.total}; el resto se ve en Nova Cleaner`]);
  } else if (photoInfo.attached) {
    rows.push(['Fotos', `${photoInfo.attached} adjunta(s)`]);
  }
  /* Asunto único por envío (v1.3.8): Gmail y Outlook agrupan en un
     mismo hilo los correos con el mismo asunto entre el mismo
     remitente y destinatario, y al reenviar una ficha (o mandar dos
     con el mismo título y urbanización) llegaban como un solo hilo
     en vez de correos independientes (Diego, 2026-12-19). Añadir la
     fecha y hora de envío, con segundos, hace cada asunto distinto
     sin dejar de entenderse de un vistazo. No se manda ninguna
     cabecera References/In-Reply-To: el Message-ID único lo pone
     Brevo en cada envío. */
  const sent = fmtSentEmail(sentAt || new Date());
  const subject = `[Nova Cleaner] Incidencia finalizada: ${incident.title}` +
    (incident.community_name ? ` (${incident.community_name})` : '') +
    (sent ? ` · ${sent}` : '');
  const text = 'Hola,\n\nSe ha finalizado esta incidencia en Nova Cleaner:\n\n' +
    rows.map(([k, v]) => `${k}: ${v}`).join('\n') +
    '\n\n— Nova Cleaner\n';
  const html = '<p>Hola,</p><p>Se ha finalizado esta incidencia en Nova Cleaner:</p>' +
    '<table cellpadding="6" cellspacing="0" border="1" ' +
    'style="border-collapse:collapse;border-color:#d7e8eb;font-family:sans-serif">' +
    rows.map(([k, v]) =>
      `<tr><td><strong>${escHtml(k)}</strong></td><td>${escHtml(v)}</td></tr>`).join('') +
    '</table><p>— Nova Cleaner</p>';
  return { subject, text, html };
}

/* Manda la ficha al administrador de la urbanización cuando se pulsa
 * el botón, con copia oculta (bcc) al propio remitente EMAIL_FROM
 * (decisión de Diego, 2026-12-19): el administrador no ve la copia.
 * Si el administrador es el propio remitente no se duplica. Nunca
 * lanza. Devuelve el resultado para enseñarlo en la interfaz y
 * anotarlo en el historial:
 *  sent (+ copy: sent/failed/same) / no-recipient / not-configured /
 *  failed. Si Brevo rechazara el correo con la copia oculta, se
 * reintenta una vez sin ella: el envío principal no se pierde por la
 * copia, y el resultado dice que la copia falló. */
async function sendIncidentEmail(incident, finishedBy, finishedAt) {
  const community = incident.community_id
    ? await getCommunity(incident.community_id) : null;
  const to = community ? (community.admin_email || '').trim() : '';
  if (!to) return { status: 'no-recipient' };
  if (!emailConfigured) return { status: 'not-configured', to };
  try {
    // Fotos adjuntas: hasta 3 y 4 MB en total (cada una ya viene
    // comprimida del móvil, máx. 1,5 MB); el resto se avisa en la
    // ficha. La anterior y la posterior a la reparación (v1.3.6) van
    // primero y con su nombre, para que siempre quepan y se sepa
    // cuál es cuál; después, las demás por orden de subida.
    const photos = await db.query(
      `SELECT data, mime, kind FROM photos WHERE incident_id = $1
       ORDER BY created_at ASC`, [incident.id]);
    const ordered = [
      ...photos.filter((p) => p.kind === 'antes'),
      ...photos.filter((p) => p.kind === 'despues'),
      ...photos.filter((p) => p.kind !== 'antes' && p.kind !== 'despues'),
    ];
    const attachments = [];
    const attachedKinds = { antes: false, despues: false };
    let total = 0;
    let plainCount = 0;
    for (const p of ordered) {
      const data = Buffer.isBuffer(p.data) ? p.data : Buffer.from(p.data);
      if (attachments.length >= 3 || total + data.length > 4 * 1024 * 1024) break;
      total += data.length;
      const ext = p.mime === 'image/png' ? 'png' : p.mime === 'image/webp' ? 'webp' : 'jpg';
      const name = p.kind === 'antes' ? `foto-antes-de-la-reparacion.${ext}`
        : p.kind === 'despues' ? `foto-despues-de-la-reparacion.${ext}`
        : `foto-${++plainCount}.${ext}`;
      if (p.kind === 'antes' || p.kind === 'despues') attachedKinds[p.kind] = true;
      attachments.push({ name, content: data.toString('base64') });
    }
    const mail = incidentEmail(incident, finishedBy, finishedAt, {
      total: photos.length, attached: attachments.length,
      antes: attachedKinds.antes, despues: attachedKinds.despues,
    }, new Date());
    const copyTo = EMAIL_FROM;
    const sameAsSender = to.toLowerCase() === copyTo.toLowerCase();
    const payload = {
      sender: { name: EMAIL_FROM_NAME, email: EMAIL_FROM },
      to: [{ email: to }],
      subject: mail.subject,
      textContent: mail.text,
      htmlContent: mail.html,
    };
    if (!sameAsSender) payload.bcc = [{ email: copyTo }];
    if (attachments.length) payload.attachment = attachments;
    const postEmail = (body) => fetch(EMAIL_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'api-key': BREVO_API_KEY,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(EMAIL_TIMEOUT_MS),
    });
    /* El cuerpo de la respuesta de Brevo se guarda (recortado y sin
       secretos) para poder diagnosticar: si acepta, su messageId
       permite buscar el correo en los registros de Brevo; si rechaza
       (cuenta aún en revisión, IP no autorizada, remitente no válido…),
       su código y mensaje quedan en el historial y en la ventana, en
       vez de un «no se pudo» genérico (v1.3.7). */
    const readBrevo = async (res) => {
      const data = await res.json().catch(() => ({}));
      const detail = [data.code, data.message].filter(Boolean).join(': ')
        .replace(/\s+/g, ' ').slice(0, 200);
      return { messageId: String(data.messageId || '').slice(0, 120), detail };
    };
    let res = await postEmail(payload);
    if (!res.ok && payload.bcc) {
      // La copia oculta no debe tumbar el envío principal: reintento
      // una vez sin bcc y se avisa de que la copia falló.
      const first = await readBrevo(res);
      console.log(`Correo con copia oculta rechazado (HTTP ${res.status}` +
        `${first.detail ? `, ${first.detail}` : ''}); reintentando sin copia.`);
      const { bcc, ...withoutCopy } = payload;
      res = await postEmail(withoutCopy);
      const second = await readBrevo(res);
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status}`);
        err.detail = second.detail || first.detail;
        throw err;
      }
      return { status: 'sent', to, copy: 'failed', copyTo,
        messageId: second.messageId, detail: first.detail };
    }
    const body = await readBrevo(res);
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.detail = body.detail;
      throw err;
    }
    return { status: 'sent', to, copy: sameAsSender ? 'same' : 'sent', copyTo,
      messageId: body.messageId };
  } catch (err) {
    const detail = String(err.detail || err.message || err)
      .replace(/\s+/g, ' ').slice(0, 200);
    console.log(`Correo de ficha no enviado: ${detail}`);
    return { status: 'failed', to, detail };
  }
}

/* ---------------- Sincronización con NovaTerra ----------------
 * Entrada: NovaTerra avisa por POST /api/sync/novaterra con el secreto
 * compartido en la cabecera x-sync-secret. Todo es idempotente por el
 * id de origen: reintentar no duplica incidencias, fotos ni notas.
 * Salida: solo el cambio de estado de una copia de NovaTerra vuelve
 * allí, por la cola sync_outbox con reintentos. Las notas y fotos que
 * Juanan añada aquí NO viajan (son personales de Nova Cleaner), y las
 * incidencias dadas de alta aquí tampoco.
 * Las PETICIONES de NovaTerra no llegan aquí (decisión de Diego,
 * 2026-12-17): son para el presidente y el administrador. NovaTerra
 * ya no las manda; como segunda barrera, aquí se ignora cualquier
 * aviso de una petición (y si quedara una copia anterior, se retira
 * como al eliminarla en NovaTerra).
 */
function syncSecretOk(req) {
  const given = String(req.headers['x-sync-secret'] || '');
  if (!SYNC_SECRET || given.length !== SYNC_SECRET.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(SYNC_SECRET));
}
async function enqueueSync(kind, payload) {
  await db.query(
    'INSERT INTO sync_outbox (id, kind, payload, created_at) VALUES ($1,$2,$3,$4)',
    [crypto.randomUUID(), kind, JSON.stringify(payload), new Date().toISOString()]);
}
let syncProcessing = false;
async function processSyncOutbox() {
  if (!syncConfigured || syncProcessing) return { pending: -1 };
  syncProcessing = true;
  try {
    const rows = await db.query(
      'SELECT * FROM sync_outbox ORDER BY created_at ASC, id ASC');
    for (const row of rows) {
      let payload;
      try { payload = JSON.parse(row.payload); } catch { payload = {}; }
      try {
        const res = await fetch(`${NOVATERRA_URL}/api/sync/nova-cleaner/status`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-sync-secret': SYNC_SECRET },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
        });
        if (res.ok) {
          await db.query('DELETE FROM sync_outbox WHERE id = $1', [row.id]);
          continue;
        }
        // 400/404: el aviso ya no tiene destino (p. ej. el vecino la
        // eliminó en NovaTerra); reintentarlo no lo arregla.
        if (res.status === 400 || res.status === 404) {
          await db.query('DELETE FROM sync_outbox WHERE id = $1', [row.id]);
          console.log(`Aviso de estado a NovaTerra descartado (HTTP ${res.status}).`);
          continue;
        }
        throw new Error(`HTTP ${res.status}`);
      } catch (err) {
        await db.query(
          'UPDATE sync_outbox SET attempts = attempts + 1, last_error = $1 WHERE id = $2',
          [String(err.message || err).slice(0, 200), row.id]).catch(() => {});
        console.log('Aviso de estado a NovaTerra pendiente de reintento.');
        break; // en orden: el siguiente espera a este
      }
    }
  } finally {
    syncProcessing = false;
  }
  const left = await db.query('SELECT COUNT(*) AS n FROM sync_outbox');
  return { pending: Number(left[0].n) || 0 };
}
function triggerSync() {
  processSyncOutbox().catch((err) =>
    console.log(`Sincronización con NovaTerra: ${err.message}`));
}

// Retira la copia de NovaTerra: si aún está pendiente se elimina; si
// Juanan ya la inició o finalizó, se conserva desvinculada como
// historial de trabajo. Devuelve 'deleted' o 'kept'.
async function retireNovaTerraCopy(incident, reason) {
  if (incident.status === 'pendiente') {
    await db.query('DELETE FROM photos WHERE incident_id = $1', [incident.id]);
    await db.query('DELETE FROM events WHERE incident_id = $1', [incident.id]);
    await db.query('DELETE FROM incidents WHERE id = $1', [incident.id]);
    return 'deleted';
  }
  await db.query(
    "UPDATE incidents SET external_id = '', updated_at = $1 WHERE id = $2",
    [new Date().toISOString(), incident.id]);
  await addEvent(incident.id, 'NovaTerra', 'sistema',
    `${reason}; se conserva aquí porque ya estaba ` +
    `${incident.status}. Ya no se sincroniza.`);
  return 'kept';
}

// Recibe un aviso de NovaTerra (alta/edición, estado del administrador,
// eliminación, foto o nota del vecino). Devuelve siempre JSON.
async function syncFromNovaTerra(req, res) {
  if (!SYNC_SECRET) {
    return sendJson(res, 503, { error: 'Sincronización no configurada en el servidor' });
  }
  if (!syncSecretOk(req)) return sendJson(res, 401, { error: 'Secreto no válido' });
  const body = await readBody(req);
  const kind = cleanText(body.kind, 30);
  const externalId = cleanText(body.external_id, 100);
  if (!externalId) return sendJson(res, 400, { error: 'Falta el id de origen' });
  await ensureCommunity(NOVATERRA_COMMUNITY_ID, 'NovaTerra');

  if (kind === 'upsert') {
    if (body.type === 'peticion') {
      // Segunda barrera: las peticiones no van a Nova Cleaner. Si
      // quedara una copia de antes de la corrección, se retira.
      const stale = await getIncidentByExternal(externalId);
      if (!stale) return sendJson(res, 200, { ok: true, skipped: 'peticion' });
      const result = await retireNovaTerraCopy(stale,
        'Es una petición de NovaTerra y las peticiones no van a Nova Cleaner');
      return sendJson(res, 200, { ok: true, skipped: 'peticion', [result]: true });
    }
    const tomb = await db.query(
      'SELECT external_id FROM sync_tombstones WHERE external_id = $1', [externalId]);
    if (tomb.length) return sendJson(res, 200, { ok: true, skipped: 'eliminada-en-nova-cleaner' });
    const title = cleanText(body.title, 140);
    if (!title) return sendJson(res, 400, { error: 'Falta el título' });
    const fields = {
      title,
      description: cleanText(body.description, 2000),
      location: cleanText(body.location, 300) || 'NovaTerra',
      priority: PRIORITIES.includes(body.priority) ? body.priority : '',
      external_type: 'incidencia',
      external_author: cleanText(body.author, 200),
    };
    const existing = await getIncidentByExternal(externalId);
    const now = new Date().toISOString();
    if (existing) {
      // Edición del vecino: se actualizan los datos, pero NO el estado
      // (lo lleva Juanan aquí) ni las notas/fotos de Nova Cleaner.
      await db.query(
        `UPDATE incidents SET title=$1, description=$2, location=$3, priority=$4,
           external_type=$5, external_author=$6, community_id=$7, updated_at=$8
         WHERE id=$9`,
        [fields.title, fields.description, fields.location, fields.priority,
         fields.external_type, fields.external_author, NOVATERRA_COMMUNITY_ID,
         now, existing.id]);
      await addEvent(existing.id, 'NovaTerra', 'editada', 'Actualizada desde NovaTerra');
      return sendJson(res, 200, { ok: true, incident_id: existing.id, created: false });
    }
    const id = crypto.randomUUID();
    const createdAt = cleanText(body.created_at, 40) || now;
    await db.query(
      `INSERT INTO incidents (id, title, description, location, priority, status,
         created_by, community_id, external_source, external_id, external_type,
         external_author, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,'novaterra',$7,'novaterra',$8,$9,$10,$11,$12)`,
      [id, fields.title, fields.description, fields.location, fields.priority,
       STATUSES.includes(body.status) ? body.status : 'pendiente',
       NOVATERRA_COMMUNITY_ID, externalId, fields.external_type,
       fields.external_author, createdAt, now]);
    await addEvent(id, 'NovaTerra', 'creada',
      'Incidencia registrada en NovaTerra' +
      (fields.external_author ? ` por ${fields.external_author}` : ''));
    if (body.photo && body.photo.dataUrl) {
      const photo = parsePhoto(body.photo.dataUrl);
      if (photo) {
        const extPhotoId = cleanText(body.photo.external_photo_id, 100);
        const dup = extPhotoId
          ? await db.query('SELECT id FROM photos WHERE external_id = $1', [extPhotoId])
          : [];
        // La foto con la que el vecino registra en NovaTerra también
        // es la de antes de la reparación (v1.3.8), igual que al
        // crearla aquí: va a ese hueco, no a seguimiento.
        await db.query(
          `INSERT INTO photos (id, incident_id, data, mime, uploaded_by, created_at, external_id, kind)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'antes')`,
          [crypto.randomUUID(), id, photo.data, photo.mime,
           fields.external_author || 'NovaTerra', createdAt,
           dup.length ? '' : extPhotoId]);
      }
    }
    return sendJson(res, 201, { ok: true, incident_id: id, created: true });
  }

  const incident = await getIncidentByExternal(externalId);

  if (incident && incident.external_type === 'peticion' && kind !== 'delete') {
    // Copia de una petición anterior a la corrección: sus notas,
    // fotos y estados ya no se sincronizan. El 'delete' sí se atiende
    // para poder retirarla.
    return sendJson(res, 200, { ok: true, skipped: 'peticion' });
  }

  if (kind === 'status') {
    // El administrador cambió el estado en NovaTerra: se refleja aquí
    // sin generar aviso de vuelta (esto ya es el aviso).
    if (!incident) return sendJson(res, 200, { ok: true, skipped: 'sin-copia' });
    const status = body.status;
    if (!STATUSES.includes(status)) return sendJson(res, 400, { error: 'Estado no válido' });
    if (incident.status !== status) {
      await db.query('UPDATE incidents SET status=$1, updated_at=$2 WHERE id=$3',
        [status, new Date().toISOString(), incident.id]);
      await addEvent(incident.id, 'NovaTerra', 'estado',
        `Estado cambiado a «${status}» en NovaTerra`);
    }
    return sendJson(res, 200, { ok: true, incident_id: incident.id });
  }

  if (kind === 'delete') {
    // El vecino (o el administrador) la eliminó en NovaTerra. Si aquí
    // aún está pendiente, la copia se elimina también: Juanan no debe
    // trabajar en algo retirado. Si ya está iniciada o finalizada, la
    // copia se conserva como historial de trabajo, desvinculada.
    if (!incident) return sendJson(res, 200, { ok: true, skipped: 'sin-copia' });
    const result = await retireNovaTerraCopy(incident,
      body.reason === 'convertida-en-peticion'
        ? 'Convertida en petición en NovaTerra (las peticiones no van a Nova Cleaner)'
        : 'Eliminada en NovaTerra');
    return sendJson(res, 200, { ok: true, [result]: true });
  }

  if (kind === 'photo') {
    if (!incident) return sendJson(res, 404, { error: 'Copia no encontrada' });
    const externalPhotoId = cleanText(body.photo && body.photo.external_photo_id, 100);
    if (!externalPhotoId) return sendJson(res, 400, { error: 'Falta el id de la foto' });
    const dup = await db.query(
      'SELECT id, incident_id FROM photos WHERE external_id = $1', [externalPhotoId]);
    if (dup.length && dup[0].incident_id === incident.id) {
      return sendJson(res, 200, { ok: true, photo_id: dup[0].id, created: false });
    }
    const photo = parsePhoto(body.photo.dataUrl);
    if (!photo) return sendJson(res, 400, { error: 'Falta la foto' });
    const photoId = crypto.randomUUID();
    await db.query(
      `INSERT INTO photos (id, incident_id, data, mime, uploaded_by, created_at, external_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [photoId, incident.id, photo.data, photo.mime,
       cleanText(body.author, 200) || 'NovaTerra', new Date().toISOString(),
       dup.length ? '' : externalPhotoId]);
    await addEvent(incident.id, 'NovaTerra', 'foto', 'Foto añadida en NovaTerra');
    return sendJson(res, 201, { ok: true, photo_id: photoId, created: true });
  }

  if (kind === 'photo-delete') {
    const externalPhotoId = cleanText(body.external_photo_id, 100);
    if (externalPhotoId) {
      await db.query('DELETE FROM photos WHERE external_id = $1', [externalPhotoId]);
    }
    return sendJson(res, 200, { ok: true });
  }

  if (kind === 'note') {
    // Nota del vecino en NovaTerra: Juanan la ve aquí. Al revés no:
    // las notas de Nova Cleaner son personales y no viajan.
    if (!incident) return sendJson(res, 404, { error: 'Copia no encontrada' });
    const externalNoteId = cleanText(body.external_note_id, 100);
    const message = cleanText(body.message, 1000);
    if (!externalNoteId || !message) return sendJson(res, 400, { error: 'Nota no válida' });
    const dup = await db.query(
      'SELECT id, incident_id FROM events WHERE external_id = $1', [externalNoteId]);
    if (dup.length && dup[0].incident_id === incident.id) {
      return sendJson(res, 200, { ok: true, created: false });
    }
    await addEvent(incident.id, cleanText(body.author, 200) || 'NovaTerra',
      'nota', message, dup.length ? '' : externalNoteId);
    await db.query('UPDATE incidents SET updated_at=$1 WHERE id=$2',
      [new Date().toISOString(), incident.id]);
    return sendJson(res, 201, { ok: true, created: true });
  }

  return sendJson(res, 400, { error: 'Tipo de aviso no válido' });
}

/* ---------------- API ---------------- */
async function api(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const method = req.method;

  // Aviso interno de NovaTerra (sin sesión: secreto compartido).
  if (parts[1] === 'sync' && parts[2] === 'novaterra' && method === 'POST') {
    return syncFromNovaTerra(req, res);
  }

  if (parts[1] === 'login' && method === 'POST') {
    const body = await readBody(req);
    const username = cleanText(body.username, 50).toLowerCase();
    const rows = await db.query('SELECT * FROM users WHERE username = $1', [username]);
    const user = rows[0];
    if (!user || !verifyPassword(String(body.password || ''), user.password_hash)) {
      return sendJson(res, 401, { error: 'Usuario o contraseña incorrectos' });
    }
    const token = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString();
    await db.query('INSERT INTO sessions (token, user_id, expires_at) VALUES ($1,$2,$3)', [token, user.id, expires]);
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    return sendJson(res, 200,
      { user: { username: user.username, role: user.role }, token },
      { 'Set-Cookie': `session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${secure}` });
  }

  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Tienes que iniciar sesión' });

  if (parts[1] === 'me' && method === 'GET') {
    return sendJson(res, 200, { user: { username: user.username, role: user.role } });
  }
  if (parts[1] === 'logout' && method === 'POST') {
    await db.query('DELETE FROM sessions WHERE token = $1', [user.token]);
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'session=; HttpOnly; Path=/; Max-Age=0' });
  }
  if (parts[1] === 'change-password' && method === 'POST') {
    const body = await readBody(req);
    const rows = await db.query('SELECT * FROM users WHERE id = $1', [user.id]);
    if (!verifyPassword(String(body.currentPassword || ''), rows[0].password_hash)) {
      return sendJson(res, 400, { error: 'La contraseña actual no es correcta' });
    }
    const next = String(body.newPassword || '');
    if (next.length < 6) return sendJson(res, 400, { error: 'La nueva contraseña debe tener al menos 6 caracteres' });
    await db.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hashPassword(next), user.id]);
    return sendJson(res, 200, { ok: true });
  }
  if (parts[1] === 'reset-password' && method === 'POST') {
    if (user.role !== 'administrador') return sendJson(res, 403, { error: 'Solo el administrador puede hacerlo' });
    const body = await readBody(req);
    const next = String(body.newPassword || '');
    if (next.length < 6) return sendJson(res, 400, { error: 'La nueva contraseña debe tener al menos 6 caracteres' });
    const rows = await db.query('SELECT id FROM users WHERE username = $1', [cleanText(body.username, 50).toLowerCase()]);
    if (!rows.length) return sendJson(res, 404, { error: 'Usuario no encontrado' });
    await db.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hashPassword(next), rows[0].id]);
    await db.query('DELETE FROM sessions WHERE user_id = $1', [rows[0].id]);
    return sendJson(res, 200, { ok: true });
  }

  /* ---------- Urbanizaciones (v1.3) ----------
   * Juanan y el administrador pueden crear urbanizaciones nuevas y
   * renombrar/desactivar las de ejemplo o las creadas. NovaTerra y
   * «Sin asignar» están bloqueadas (la primera es la sincronizada).
   * No se borran: se desactivan, para no perder el historial. */
  if (parts[1] === 'communities' && !parts[2] && method === 'GET') {
    const rows = await db.query(
      `SELECT c.*, COUNT(i.id) AS incident_count FROM communities c
       LEFT JOIN incidents i ON i.community_id = c.id
       GROUP BY c.id, c.name, c.active, c.is_example, c.admin_email, c.created_by, c.created_at`);
    const order = (c) => c.id === NOVATERRA_COMMUNITY_ID ? 0
      : c.id === UNASSIGNED_COMMUNITY_ID ? 2 : 1;
    const communities = rows.map(publicCommunity)
      .sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name, 'es'));
    return sendJson(res, 200, { communities });
  }
  if (parts[1] === 'communities' && !parts[2] && method === 'POST') {
    const body = await readBody(req);
    const name = cleanText(body.name, 80);
    if (name.length < 2) return sendJson(res, 400, { error: 'Pon el nombre de la urbanización' });
    const parsedEmail = parseAdminEmail(body.admin_email);
    if (parsedEmail.error) return sendJson(res, 400, { error: parsedEmail.error });
    const all = await db.query('SELECT name FROM communities');
    if (all.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
      return sendJson(res, 409, { error: `Ya existe una urbanización «${name}»` });
    }
    const slug = name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'urbanizacion';
    let id = slug;
    if (await getCommunity(id)) id = `${slug}-${crypto.randomBytes(3).toString('hex')}`;
    await db.query(
      `INSERT INTO communities (id, name, active, is_example, admin_email, created_by, created_at)
       VALUES ($1,$2,1,0,$3,$4,$5)`,
      [id, name, parsedEmail.email, user.username, new Date().toISOString()]);
    return sendJson(res, 201, { community: publicCommunity(await getCommunity(id)) });
  }
  if (parts[1] === 'communities' && parts[2] && method === 'PUT') {
    const community = await getCommunity(parts[2]);
    if (!community) return sendJson(res, 404, { error: 'Urbanización no encontrada' });
    const body = await readBody(req);
    const locked = community.id === NOVATERRA_COMMUNITY_ID ||
      community.id === UNASSIGNED_COMMUNITY_ID;
    // Las bloqueadas no se renombran ni se desactivan, pero sí se les
    // puede poner o cambiar el e-mail de contacto (v1.3.3).
    if (locked && ((body.name !== undefined &&
        cleanText(body.name, 80) !== community.name) ||
        (body.active !== undefined &&
        (body.active ? 1 : 0) !== Number(community.active)))) {
      return sendJson(res, 400, { error: 'Esta urbanización no se puede renombrar ni desactivar' });
    }
    const parsedEmail = body.admin_email === undefined
      ? { email: community.admin_email || '' } : parseAdminEmail(body.admin_email);
    if (parsedEmail.error) return sendJson(res, 400, { error: parsedEmail.error });
    const name = body.name === undefined ? community.name : cleanText(body.name, 80);
    if (name.length < 2) return sendJson(res, 400, { error: 'Pon el nombre de la urbanización' });
    if (name.toLowerCase() !== community.name.toLowerCase()) {
      const all = await db.query('SELECT name FROM communities WHERE id <> $1', [community.id]);
      if (all.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
        return sendJson(res, 409, { error: `Ya existe una urbanización «${name}»` });
      }
    }
    const active = body.active === undefined ? Number(community.active) : (body.active ? 1 : 0);
    // Al renombrarla de verdad deja de ser «de ejemplo».
    const isExample = name === community.name ? Number(community.is_example) : 0;
    await db.query(
      'UPDATE communities SET name=$1, active=$2, is_example=$3, admin_email=$4 WHERE id=$5',
      [name, active, isExample, parsedEmail.email, community.id]);
    return sendJson(res, 200, { community: publicCommunity(await getCommunity(community.id)) });
  }

  // Reintentar ahora los avisos de estado pendientes hacia NovaTerra.
  if (parts[1] === 'sync' && parts[2] === 'retry' && method === 'POST') {
    const result = await processSyncOutbox();
    const left = await db.query('SELECT COUNT(*) AS n FROM sync_outbox');
    return sendJson(res, 200, {
      ok: true, configured: syncConfigured,
      pending: result.pending >= 0 ? result.pending : Number(left[0].n) || 0,
    });
  }

  if (parts[1] === 'photos' && parts[2] && method === 'GET') {
    const rows = await db.query('SELECT data, mime FROM photos WHERE id = $1', [parts[2]]);
    if (!rows.length) return sendJson(res, 404, { error: 'Foto no encontrada' });
    const data = Buffer.isBuffer(rows[0].data) ? rows[0].data : Buffer.from(rows[0].data);
    res.writeHead(200, { 'Content-Type': rows[0].mime, 'Content-Length': data.length, 'Cache-Control': 'private, max-age=86400' });
    return res.end(data);
  }
  if (parts[1] === 'photos' && parts[2] && method === 'DELETE') {
    const rows = await db.query('SELECT * FROM photos WHERE id = $1', [parts[2]]);
    if (!rows.length) return sendJson(res, 404, { error: 'Foto no encontrada' });
    if (user.role !== 'administrador' && rows[0].uploaded_by !== user.username) {
      return sendJson(res, 403, { error: 'No puedes eliminar esta foto' });
    }
    await db.query('DELETE FROM photos WHERE id = $1', [parts[2]]);
    await addEvent(rows[0].incident_id, user.username, 'foto', 'Foto eliminada');
    return sendJson(res, 200, { ok: true });
  }

  if (parts[1] === 'incidents' && !parts[2] && method === 'GET') {
    const q = cleanText(url.searchParams.get('q'), 100).toLowerCase();
    const status = url.searchParams.get('status') || '';
    const community = url.searchParams.get('community') || '';
    let rows = await db.query(
      `SELECT i.*, c.name AS community_name FROM incidents i
       LEFT JOIN communities c ON c.id = i.community_id
       ORDER BY i.created_at DESC`);
    const covers = await db.query(
      'SELECT incident_id, id FROM photos ORDER BY created_at ASC');
    const cover = {};
    for (const c of covers) if (!cover[c.incident_id]) cover[c.incident_id] = c.id;
    rows = rows
      .filter((r) => !status || r.status === status)
      .filter((r) => !community || r.community_id === community)
      .filter((r) => !q || `${r.title} ${r.description} ${r.location} ${r.community_name || ''} ${r.external_author || ''}`.toLowerCase().includes(q))
      .map((r) => ({ ...r, cover_photo_id: cover[r.id] || null }));
    return sendJson(res, 200, { incidents: rows });
  }

  if (parts[1] === 'incidents' && !parts[2] && method === 'POST') {
    const body = await readBody(req);
    const title = cleanText(body.title, 140);
    const location = cleanText(body.location, 200);
    if (!title) return sendJson(res, 400, { error: 'Pon un título a la incidencia' });
    if (!location) return sendJson(res, 400, { error: 'Escribe la ubicación' });
    const priority = PRIORITIES.includes(body.priority) ? body.priority : 'media';
    const photo = parsePhoto(body.photoDataUrl);
    // Urbanización: la interfaz la pide siempre; si la API no la trae
    // (clientes antiguos), queda en «Sin asignar» y se puede mover.
    // Ojo: darla de alta aquí en NovaTerra NO la crea en la app de
    // NovaTerra (decisión de Diego: solo se guarda aquí).
    let communityId = cleanText(body.community_id, 80);
    if (communityId) {
      const community = await getCommunity(communityId);
      if (!community) return sendJson(res, 400, { error: 'Urbanización no encontrada' });
      if (Number(community.active) === 0) {
        return sendJson(res, 400, { error: 'Esa urbanización está desactivada. Elige otra o actívala en Urbanizaciones.' });
      }
    } else {
      await ensureCommunity(UNASSIGNED_COMMUNITY_ID, 'Sin asignar');
      communityId = UNASSIGNED_COMMUNITY_ID;
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await db.query(
      `INSERT INTO incidents (id, title, description, location, priority, status, created_by, community_id, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,'pendiente',$6,$7,$8,$9)`,
      [id, title, cleanText(body.description, 2000), location, priority, user.username, communityId, now, now]);
    if (photo) {
      // La foto al registrar es la de antes de la reparación
      // (v1.3.8, Diego 2026-12-19): queda en ese hueco de la
      // Resolución, sin duplicarla en seguimiento. Si luego se sube
      // otra en el hueco «antes», la sustituye como hasta ahora.
      await db.query(
        `INSERT INTO photos (id, incident_id, data, mime, uploaded_by, created_at, kind)
         VALUES ($1,$2,$3,$4,$5,$6,'antes')`,
        [crypto.randomUUID(), id, photo.data, photo.mime, user.username, now]);
    }
    await addEvent(id, user.username, 'creada', 'Incidencia registrada');
    return sendJson(res, 201, { incident: await getIncident(id) });
  }

  if (parts[1] === 'incidents' && parts[2]) {
    const id = parts[2];
    const incident = await getIncident(id);
    if (!incident) return sendJson(res, 404, { error: 'Incidencia no encontrada' });

    if (!parts[3] && method === 'GET') {
      const photos = await db.query(
        'SELECT id, mime, uploaded_by, created_at, kind FROM photos WHERE incident_id = $1 ORDER BY created_at ASC', [id]);
      const events = await db.query(
        'SELECT username, type, message, created_at FROM events WHERE incident_id = $1 ORDER BY created_at ASC', [id]);
      /* Constancia permanente de ficha enviada (v1.3.8, Diego
         2026-12-19): la ventana debe decir «enviada» también al salir
         y volver a entrar, no solo al pulsar el botón. Se lee del
         historial (último evento correo con envío hecho), así vale
         también para fichas enviadas antes de esta versión y al
         reenviar se actualiza a la última vez. Un intento fallido
         posterior no borra el envío que sí salió. */
      const lastSent = [...events].reverse().find((e) =>
        e.type === 'correo' && e.message.startsWith('Ficha enviada por correo a '));
      const sentTo = lastSent
        ? (/^Ficha enviada por correo a ([^,;(]+)/.exec(lastSent.message) || [])[1]
        : '';
      const emailSent = lastSent ? {
        to: (sentTo || '').trim(),
        at: lastSent.created_at,
        by: lastSent.username,
        copy: lastSent.message.includes('falló') ? 'failed'
          : lastSent.message.includes('sin copia duplicada') ? 'same'
          : lastSent.message.includes('con copia oculta') ? 'sent' : '',
      } : null;
      return sendJson(res, 200, { incident, photos, events, emailSent });
    }
    if (!parts[3] && method === 'PUT') {
      if (user.role !== 'administrador' && incident.created_by !== user.username) {
        return sendJson(res, 403, { error: 'Solo quien la registró o el administrador puede editarla' });
      }
      const body = await readBody(req);
      const title = cleanText(body.title, 140) || incident.title;
      const location = cleanText(body.location, 200) || incident.location;
      const priority = body.priority === '' || body.priority === null ? '' : (PRIORITIES.includes(body.priority) ? body.priority : incident.priority);
      // Mover de urbanización al editar (p. ej. sacar de «Sin asignar»
      // las anteriores a v1.3). La copia sincronizada de NovaTerra se
      // queda en NovaTerra: moverla rompería la correspondencia.
      let communityId = incident.community_id || UNASSIGNED_COMMUNITY_ID;
      if (body.community_id !== undefined && cleanText(body.community_id, 80) !== communityId) {
        if (incident.external_id) {
          return sendJson(res, 400, {
            error: 'Esta incidencia viene de NovaTerra y se queda en su urbanización.' });
        }
        const community = await getCommunity(cleanText(body.community_id, 80));
        if (!community) return sendJson(res, 400, { error: 'Urbanización no encontrada' });
        if (Number(community.active) === 0) {
          return sendJson(res, 400, { error: 'Esa urbanización está desactivada.' });
        }
        communityId = community.id;
      }
      await db.query(
        'UPDATE incidents SET title=$1, description=$2, location=$3, priority=$4, community_id=$5, updated_at=$6 WHERE id=$7',
        [title, cleanText(body.description, 2000), location, priority, communityId, new Date().toISOString(), id]);
      await addEvent(id, user.username, 'editada', 'Incidencia editada');
      return sendJson(res, 200, { incident: await getIncident(id) });
    }
    if (!parts[3] && method === 'DELETE') {
      if (user.role !== 'administrador') {
        return sendJson(res, 403, { error: 'Solo el administrador puede eliminar incidencias' });
      }
      await db.query('DELETE FROM photos WHERE incident_id = $1', [id]);
      await db.query('DELETE FROM events WHERE incident_id = $1', [id]);
      await db.query('DELETE FROM incidents WHERE id = $1', [id]);
      // Si era la copia de NovaTerra, eliminar aquí NO la elimina allí
      // (el vecino y el presidente la siguen viendo); la marca evita
      // que resucite si el vecino la edita después en NovaTerra.
      if (incident.external_id) {
        await db.query(
          `INSERT INTO sync_tombstones (external_id, created_at) VALUES ($1,$2)
           ON CONFLICT (external_id) DO NOTHING`,
          [incident.external_id, new Date().toISOString()]).catch(async () => {
            // SQLite antiguo sin ON CONFLICT DO NOTHING no debería pasar
            // (Node 22 lo soporta); se ignora si ya existía.
          });
      }
      return sendJson(res, 200, { ok: true });
    }
    if (parts[3] === 'status' && method === 'POST') {
      const body = await readBody(req);
      const status = body.status;
      if (!STATUSES.includes(status)) return sendJson(res, 400, { error: 'Estado no válido' });
      if (incident.status === 'finalizada' && status !== 'finalizada' && user.role !== 'administrador') {
        return sendJson(res, 403, { error: 'Solo el administrador puede reabrir una incidencia finalizada' });
      }
      await db.query('UPDATE incidents SET status=$1, updated_at=$2 WHERE id=$3',
        [status, new Date().toISOString(), id]);
      await addEvent(id, user.username, 'estado', `Estado cambiado a «${status}»`);
      // Si es la copia de NovaTerra, el estado se refleja allí (vecino
      // y presidente lo ven). Va por cola: si NovaTerra duerme, se
      // reintenta solo y a Juanan no se le bloquea nada.
      if (incident.external_id && incident.external_type !== 'peticion' &&
          incident.status !== status) {
        await enqueueSync('status', {
          external_id: incident.external_id, status, actor: user.username });
        triggerSync();
      }
      // Nada se envía solo al finalizar (decisión de Diego,
      // 2026-12-19): en la ventana de la incidencia se habilita el
      // botón «Enviar al administrador» y la ficha sale al pulsarlo.
      return sendJson(res, 200, { incident: await getIncident(id) });
    }
    if (parts[3] === 'send-email' && method === 'POST') {
      // Botón «Enviar al administrador» (v1.3.4): manda la ficha por
      // correo al e-mail del administrador de la urbanización. Solo
      // con la incidencia finalizada. Es «además» de la sincronización
      // con NovaTerra, que no cambia. El resultado queda en el
      // historial y se devuelve para enseñarlo en la ventana.
      if (incident.status !== 'finalizada') {
        return sendJson(res, 400, {
          error: 'Primero finaliza la incidencia y luego podrás enviarla al administrador.' });
      }
      const community = incident.community_id
        ? await getCommunity(incident.community_id) : null;
      if (!community || !(community.admin_email || '').trim()) {
        return sendJson(res, 400, {
          error: 'Esta urbanización no tiene e-mail de administrador guardado. ' +
            'Ponlo en Urbanizaciones → Editar.' });
      }
      // Quién y cuándo la finalizó, del historial (si el botón se
      // pulsa días después, la ficha sigue diciendo la fecha real).
      const finished = await db.query(
        `SELECT username, created_at FROM events
         WHERE incident_id = $1 AND type = 'estado'
           AND message = 'Estado cambiado a «finalizada»'
         ORDER BY created_at DESC`, [id]);
      const finishedBy = finished.length ? finished[0].username : user.username;
      const finishedAt = finished.length ? finished[0].created_at : incident.updated_at;
      const email = await sendIncidentEmail(incident, finishedBy, finishedAt);
      const sentMessage = email.copy === 'sent'
        ? `Ficha enviada por correo a ${email.to}, con copia oculta al remitente (${email.copyTo})`
        : email.copy === 'failed'
          ? `Ficha enviada por correo a ${email.to}; la copia oculta al remitente (${email.copyTo}) falló`
          : email.copy === 'same'
            ? `Ficha enviada por correo a ${email.to} (es el propio remitente, sin copia duplicada)`
            : `Ficha enviada por correo a ${email.to}`;
      const messages = {
        sent: sentMessage + (email.messageId
          ? ` (id. Brevo: ${email.messageId})` : ''),
        'not-configured': `Sin correo: el envío no está configurado en el servidor (destino ${email.to})`,
        failed: `No se pudo enviar la ficha por correo a ${email.to}` +
          (email.detail ? ` — Brevo respondió: ${email.detail}` : ''),
      };
      if (messages[email.status]) {
        await addEvent(id, user.username, 'correo', messages[email.status]);
      }
      return sendJson(res, 200, { ok: email.status === 'sent', email });
    }
    if (parts[3] === 'notes' && method === 'POST') {
      const body = await readBody(req);
      const message = cleanText(body.message, 1000);
      if (!message) return sendJson(res, 400, { error: 'Escribe la nota' });
      await addEvent(id, user.username, 'nota', message);
      await db.query('UPDATE incidents SET updated_at=$1 WHERE id=$2', [new Date().toISOString(), id]);
      return sendJson(res, 201, { ok: true });
    }
    if (parts[3] === 'resolution' && method === 'POST') {
      // Descripción de la resolución (v1.3.6): la escribe quien la
      // repara (Juanan o el administrador), también en copias de
      // NovaTerra, y viaja en la ficha por correo al administrador.
      // No viaja a NovaTerra, como las notas.
      const body = await readBody(req);
      const resolution = cleanText(body.resolution, 2000);
      await db.query('UPDATE incidents SET resolution=$1, updated_at=$2 WHERE id=$3',
        [resolution, new Date().toISOString(), id]);
      await addEvent(id, user.username, 'resolucion', resolution
        ? 'Descripción de la resolución guardada'
        : 'Descripción de la resolución borrada');
      return sendJson(res, 200, { incident: await getIncident(id) });
    }
    if (parts[3] === 'photos' && method === 'POST') {
      const body = await readBody(req);
      const photo = parsePhoto(body.photoDataUrl);
      if (!photo) return sendJson(res, 400, { error: 'Falta la foto' });
      // kind: '' seguimiento; 'antes'/'despues' foto anterior y
      // posterior a la reparación (v1.3.6), una de cada: subir otra
      // del mismo tipo sustituye a la anterior de ese hueco.
      const kind = ['antes', 'despues'].includes(body.kind) ? body.kind : '';
      if (kind) {
        // Sustituye a la que hubiera en el hueco, incluida la foto
        // inicial de NovaTerra (v1.3.8): se borra solo la copia de
        // aquí; en NovaTerra la foto del vecino sigue como estaba.
        await db.query(
          'DELETE FROM photos WHERE incident_id = $1 AND kind = $2', [id, kind]);
      }
      const photoId = crypto.randomUUID();
      await db.query(
        'INSERT INTO photos (id, incident_id, data, mime, uploaded_by, created_at, kind) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [photoId, id, photo.data, photo.mime, user.username, new Date().toISOString(), kind]);
      await addEvent(id, user.username, 'foto', kind === 'antes'
        ? 'Foto anterior a la reparación añadida'
        : kind === 'despues'
          ? 'Foto posterior a la reparación añadida'
          : 'Foto de seguimiento añadida');
      return sendJson(res, 201, { photo_id: photoId, kind });
    }
  }

  return sendJson(res, 404, { error: 'Ruta no encontrada' });
}

/* ---------------- Archivos estáticos ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8' };
// Imágenes que viajan como texto base64 (*.b64.txt) para poder subir el
// proyecto a GitHub sin archivos binarios: el logo y los iconos de la
// pantalla de inicio (icon-180/192/512 y maskable). Si falta el archivo
// binario, se sirve decodificando ese texto; si existe, como siempre.
const base64ImageCache = new Map();
function serveIndex(res) {
  const index = path.join(PUBLIC_DIR, 'index.html');
  const html = fs.readFileSync(index, 'utf8').split('__APP_VERSION__').join(APP_VERSION);
  res.writeHead(200, {
    'Content-Type': MIME['.html'],
    'Cache-Control': 'no-store, no-cache, must-revalidate',
  });
  return res.end(html);
}
function serveStatic(req, res, url) {
  let file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  file = path.normalize(file).replace(/^(\.\.[/\\])+/, '');
  const full = path.join(PUBLIC_DIR, file);
  const ext0 = path.extname(file);
  if ((ext0 === '.jpg' || ext0 === '.png') && !fs.existsSync(full)) {
    const b64File = path.join(PUBLIC_DIR, file.replace(/\.(jpg|png)$/, '.b64.txt'));
    if (b64File.startsWith(PUBLIC_DIR) && fs.existsSync(b64File)) {
      if (!base64ImageCache.has(file)) {
        base64ImageCache.set(file,
          Buffer.from(fs.readFileSync(b64File, 'utf8').replace(/\s+/g, ''), 'base64'));
      }
      const data = base64ImageCache.get(file);
      res.writeHead(200, {
        'Content-Type': MIME[ext0],
        'Content-Length': data.length,
        'Cache-Control': 'public, max-age=86400',
      });
      return res.end(data);
    }
  }
  if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    // SPA: cualquier ruta desconocida devuelve la app
    return serveIndex(res);
  }
  if (file === 'index.html') return serveIndex(res);
  // HTML/JS/CSS sin caché larga: son archivos pequeños y así cada
  // corrección llega al móvil al momento (antes app.js se cacheaba 24 h
  // y el iPhone seguía ejecutando la versión antigua que forzaba la cámara).
  // Además index.html referencia app.js/styles.css con ?v=N como
  // segunda barrera frente a cachés ya guardadas. El logo sí se cachea.
  const ext = path.extname(full);
  const cacheControl = (file === 'index.html' || ext === '.js' || ext === '.css' || ext === '.webmanifest')
    ? 'no-store, no-cache, must-revalidate'
    : 'public, max-age=86400';
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': cacheControl,
  });
  res.end(fs.readFileSync(full));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/healthz') return sendJson(res, 200, { ok: true, db: db.kind, version: APP_VERSION, sync: syncConfigured, email: emailConfigured });
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    return serveStatic(req, res, url);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendJson(res, err.status || 500, { error: err.message || 'Error interno' });
  }
});

initDb()
  .then(() => server.listen(PORT, () => {
    console.log(`Nova Cleaner Incidencias en http://localhost:${PORT} (BD: ${db.kind}, sincronización NovaTerra: ${syncConfigured ? 'sí' : 'no'}, correo al administrador: ${emailConfigured ? 'sí' : 'no'})`);
    triggerSync();
    setInterval(triggerSync, SYNC_RETRY_MS).unref();
  }))
  .catch((err) => { console.error('No se pudo iniciar la base de datos:', err); process.exit(1); });
