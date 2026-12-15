'use strict';
/*
 * Gestión de incidencias de Nova Cleaner
 * - Producción (Render + Neon): usa PostgreSQL si existe DATABASE_URL.
 *   Las fotos se guardan DENTRO de la base de datos, porque el disco del
 *   plan gratuito de Render se borra al reiniciar/dormir el servicio.
 * - Local (sin DATABASE_URL): usa SQLite (node:sqlite) en data/local.db,
 *   para poder probarla sin cuentas ni servicios externos.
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
    fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
    const sqlite = new DatabaseSync(path.join(__dirname, 'data', 'local.db'));
    db = {
      kind: 'sqlite',
      async query(sql, params = []) {
        const translated = sql.replace(/\$\d+/g, '?');
        const stmt = sqlite.prepare(translated);
        if (/^\s*(select|with)/i.test(translated)) return stmt.all(...params);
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
       created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS photos (
       id TEXT PRIMARY KEY, incident_id TEXT NOT NULL, data ${blob} NOT NULL,
       mime TEXT NOT NULL, uploaded_by TEXT NOT NULL, created_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS events (
       id TEXT PRIMARY KEY, incident_id TEXT NOT NULL, username TEXT NOT NULL,
       type TEXT NOT NULL, message TEXT NOT NULL, created_at TEXT NOT NULL)`,
  ];
  for (const t of tables) await db.query(t);

  // Usuarios iniciales pedidos por Diego. Solo se crean la primera vez;
  // después las contraseñas se cambian desde Ajustes dentro de la app.
  await seedUser('admin', process.env.ADMIN_PASSWORD || 'admin', 'administrador');
  await seedUser('juanan', process.env.JUANAN_PASSWORD || 'juanan', 'usuario');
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
function parsePhoto(dataUrl) {
  if (!dataUrl) return null;
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl));
  if (!m) throw Object.assign(new Error('Formato de foto no válido'), { status: 400 });
  const data = Buffer.from(m[2], 'base64');
  if (data.length > MAX_PHOTO) throw Object.assign(new Error('La foto supera 1,5 MB'), { status: 413 });
  return { mime: m[1], data };
}
async function addEvent(incidentId, username, type, message) {
  await db.query(
    'INSERT INTO events (id, incident_id, username, type, message, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
    [crypto.randomUUID(), incidentId, username, type, message, new Date().toISOString()]);
}
async function getIncident(id) {
  const rows = await db.query('SELECT * FROM incidents WHERE id = $1', [id]);
  return rows[0] || null;
}
const STATUSES = ['pendiente', 'iniciada', 'finalizada'];
const PRIORITIES = ['baja', 'media', 'alta'];

/* ---------------- API ---------------- */
async function api(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const method = req.method;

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
    let rows = await db.query('SELECT * FROM incidents ORDER BY created_at DESC');
    const covers = await db.query(
      'SELECT incident_id, id FROM photos ORDER BY created_at ASC');
    const cover = {};
    for (const c of covers) if (!cover[c.incident_id]) cover[c.incident_id] = c.id;
    rows = rows
      .filter((r) => !status || r.status === status)
      .filter((r) => !q || `${r.title} ${r.description} ${r.location}`.toLowerCase().includes(q))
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
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await db.query(
      `INSERT INTO incidents (id, title, description, location, priority, status, created_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,'pendiente',$6,$7,$8)`,
      [id, title, cleanText(body.description, 2000), location, priority, user.username, now, now]);
    if (photo) {
      await db.query(
        'INSERT INTO photos (id, incident_id, data, mime, uploaded_by, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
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
        'SELECT id, mime, uploaded_by, created_at FROM photos WHERE incident_id = $1 ORDER BY created_at ASC', [id]);
      const events = await db.query(
        'SELECT username, type, message, created_at FROM events WHERE incident_id = $1 ORDER BY created_at ASC', [id]);
      return sendJson(res, 200, { incident, photos, events });
    }
    if (!parts[3] && method === 'PUT') {
      if (user.role !== 'administrador' && incident.created_by !== user.username) {
        return sendJson(res, 403, { error: 'Solo quien la registró o el administrador puede editarla' });
      }
      const body = await readBody(req);
      const title = cleanText(body.title, 140) || incident.title;
      const location = cleanText(body.location, 200) || incident.location;
      const priority = PRIORITIES.includes(body.priority) ? body.priority : incident.priority;
      await db.query(
        'UPDATE incidents SET title=$1, description=$2, location=$3, priority=$4, updated_at=$5 WHERE id=$6',
        [title, cleanText(body.description, 2000), location, priority, new Date().toISOString(), id]);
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
      return sendJson(res, 200, { incident: await getIncident(id) });
    }
    if (parts[3] === 'notes' && method === 'POST') {
      const body = await readBody(req);
      const message = cleanText(body.message, 1000);
      if (!message) return sendJson(res, 400, { error: 'Escribe la nota' });
      await addEvent(id, user.username, 'nota', message);
      await db.query('UPDATE incidents SET updated_at=$1 WHERE id=$2', [new Date().toISOString(), id]);
      return sendJson(res, 201, { ok: true });
    }
    if (parts[3] === 'photos' && method === 'POST') {
      const body = await readBody(req);
      const photo = parsePhoto(body.photoDataUrl);
      if (!photo) return sendJson(res, 400, { error: 'Falta la foto' });
      const photoId = crypto.randomUUID();
      await db.query(
        'INSERT INTO photos (id, incident_id, data, mime, uploaded_by, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
        [photoId, id, photo.data, photo.mime, user.username, new Date().toISOString()]);
      await addEvent(id, user.username, 'foto', 'Foto de seguimiento añadida');
      return sendJson(res, 201, { photo_id: photoId });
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
    if (url.pathname === '/healthz') return sendJson(res, 200, { ok: true, db: db.kind, version: APP_VERSION });
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    return serveStatic(req, res, url);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendJson(res, err.status || 500, { error: err.message || 'Error interno' });
  }
});

initDb()
  .then(() => server.listen(PORT, () => console.log(`Nova Cleaner Incidencias en http://localhost:${PORT} (BD: ${db.kind})`)))
  .catch((err) => { console.error('No se pudo iniciar la base de datos:', err); process.exit(1); });
