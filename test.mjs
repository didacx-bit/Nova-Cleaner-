// Prueba automática en local: arranca el servidor, entra como admin y
// como juanan, crea una incidencia con foto, cambia estados, edita,
// comprueba permisos, reinicia el servidor (persistencia) y elimina.
import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';

const PORT = 3456;
const BASE = `http://localhost:${PORT}`;
let server;
const results = [];
function check(name, ok, extra = '') {
  results.push(`${ok ? 'OK  ' : 'FALLO'} ${name}${extra ? ' — ' + extra : ''}`);
  if (!ok) process.exitCode = 1;
}
async function start() {
  server = spawn('node', ['server.js'], {
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`${BASE}/healthz`); if (r.ok) return await r.json(); } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('El servidor no arrancó');
}
async function stop() {
  server.kill('SIGTERM');
  await new Promise((r) => server.on('exit', r));
}
async function call(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

rmSync(new URL('./data/local.db', import.meta.url), { force: true });
const health = await start();
check('Servidor arranca en local', health.ok, `BD: ${health.db}`);

const bad = await call('/api/login', { method: 'POST', body: { username: 'admin', password: 'mal' } });
check('Login incorrecto rechazado', bad.status === 401);

const admin = await call('/api/login', { method: 'POST', body: { username: 'admin', password: 'admin' } });
check('Login admin/admin', admin.status === 200 && admin.data.user.role === 'administrador');
const juanan = await call('/api/login', { method: 'POST', body: { username: 'juanan', password: 'juanan' } });
check('Login juanan/juanan', juanan.status === 200 && juanan.data.user.role === 'usuario');
const A = admin.data.token, J = juanan.data.token;

const logo = readFileSync(new URL('./public/logo.jpg', import.meta.url));
const photoDataUrl = 'data:image/jpeg;base64,' + logo.toString('base64');
const created = await call('/api/incidents', { method: 'POST', token: J, body: {
  title: 'Fuga de agua (prueba)', location: 'Portal 3, planta 2, baño',
  priority: 'alta', description: 'Gotea la cisterna', photoDataUrl } });
check('Juanan crea incidencia con foto', created.status === 201, created.data.incident?.status);
const id = created.data.incident.id;
check('Hora automática guardada', !!created.data.incident.created_at, created.data.incident.created_at);

const list = await call('/api/incidents?status=pendiente', { token: A });
check('Admin ve la incidencia en la lista con portada',
  list.data.incidents.length === 1 && !!list.data.incidents[0].cover_photo_id);
const photoRes = await fetch(`${BASE}/api/photos/${list.data.incidents[0].cover_photo_id}`,
  { headers: { Authorization: `Bearer ${A}` } });
check('La foto se sirve', photoRes.status === 200 && (await photoRes.arrayBuffer()).byteLength === logo.length);

const started = await call(`/api/incidents/${id}/status`, { method: 'POST', token: J, body: { status: 'iniciada' } });
check('Estado pendiente → iniciada', started.data.incident.status === 'iniciada');
const note = await call(`/api/incidents/${id}/notes`, { method: 'POST', token: J, body: { message: 'Voy a verlo esta tarde' } });
check('Nota de seguimiento', note.status === 201);
const edited = await call(`/api/incidents/${id}`, { method: 'PUT', token: J, body: {
  title: 'Fuga de agua (prueba editada)', location: 'Portal 3, planta 2, baño',
  priority: 'media', description: 'Gotea la cisterna, ya localizada' } });
check('Editar incidencia', edited.data.incident.title.includes('editada'));
const finished = await call(`/api/incidents/${id}/status`, { method: 'POST', token: A, body: { status: 'finalizada' } });
check('Estado iniciada → finalizada', finished.data.incident.status === 'finalizada');
const reopen = await call(`/api/incidents/${id}/status`, { method: 'POST', token: J, body: { status: 'iniciada' } });
check('Juanan no puede reabrir una finalizada', reopen.status === 403);
const delByJuanan = await call(`/api/incidents/${id}`, { method: 'DELETE', token: J });
check('Juanan no puede eliminar', delByJuanan.status === 403);

await stop();
await start();
const afterRestart = await call('/api/incidents', { token: A });
check('Los datos persisten tras reiniciar el servidor',
  afterRestart.data.incidents.length === 1 &&
  afterRestart.data.incidents[0].status === 'finalizada');
const detail = await call(`/api/incidents/${id}`, { token: A });
check('Historial completo tras reinicio', detail.data.events.length >= 5,
  `${detail.data.events.length} eventos, ${detail.data.photos.length} foto(s)`);

const deleted = await call(`/api/incidents/${id}`, { method: 'DELETE', token: A });
const finalList = await call('/api/incidents', { token: A });
check('Admin elimina la incidencia', deleted.status === 200 && finalList.data.incidents.length === 0);

const home = await fetch(BASE + '/');
check('La página principal se sirve con el título',
  (await home.text()).includes('Gestión de incidencias'));

await stop();
console.log(results.join('\n'));
console.log(process.exitCode ? '\nALGUNA PRUEBA FALLÓ' : '\nTODAS LAS PRUEBAS OK');
