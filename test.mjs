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
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: '', SQLITE_PATH: new URL('./data/test.db', import.meta.url).pathname, SYNC_SECRET: '', NOVATERRA_URL: '' },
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

rmSync(new URL('./data/test.db', import.meta.url), { force: true });
const health = await start();
check('Servidor arranca en local', health.ok, `BD: ${health.db}`);
check('/healthz devuelve la versión 1.3.3 sin sincronización configurada', health.version === '1.3.3' && health.sync === false, health.version);

const bad = await call('/api/login', { method: 'POST', body: { username: 'admin', password: 'mal' } });
check('Login incorrecto rechazado', bad.status === 401);

const admin = await call('/api/login', { method: 'POST', body: { username: 'admin', password: 'admin' } });
check('Login admin/admin', admin.status === 200 && admin.data.user.role === 'administrador');
const juanan = await call('/api/login', { method: 'POST', body: { username: 'juanan', password: 'juanan' } });
check('Login juanan/juanan', juanan.status === 200 && juanan.data.user.role === 'usuario');
const A = admin.data.token, J = juanan.data.token;

/* Urbanizaciones (v1.3) */
const communities = await call('/api/communities', { token: J });
check('Urbanizaciones iniciales: NovaTerra + dos de ejemplo',
  communities.data.communities.length === 3 &&
  communities.data.communities[0].id === 'novaterra' &&
  communities.data.communities.filter((c) => c.is_example).length === 2,
  communities.data.communities.map((c) => c.name).join(' · '));
const newCommunity = await call('/api/communities', { method: 'POST', token: J,
  body: { name: 'Residencial Las Palmeras' } });
check('Juanan puede crear una urbanización', newCommunity.status === 201);
const dupCommunity = await call('/api/communities', { method: 'POST', token: A,
  body: { name: 'residencial las palmeras' } });
check('Urbanización duplicada rechazada', dupCommunity.status === 409);
const lockedCommunity = await call('/api/communities/novaterra', { method: 'PUT', token: A,
  body: { name: 'Otra cosa' } });
check('NovaTerra no se puede renombrar ni desactivar', lockedCommunity.status === 400);
const renamed = await call('/api/communities/residencial-mirador', { method: 'PUT', token: J,
  body: { name: 'Residencial Mirador Real' } });
check('Renombrar una de ejemplo la deja de ser ejemplo',
  renamed.status === 200 && renamed.data.community.is_example === false);
await call('/api/communities/residencial-mirador', { method: 'PUT', token: J,
  body: { name: 'Residencial Mirador (ejemplo)' } });

/* E-mail de contacto del administrador (v1.3.3) */
const withEmail = await call('/api/communities', { method: 'POST', token: J,
  body: { name: 'Residencial Con Correo', admin_email: 'administrador@ejemplo.es' } });
check('Crear urbanización con e-mail de contacto',
  withEmail.status === 201 && withEmail.data.community.admin_email === 'administrador@ejemplo.es');
const badEmail = await call('/api/communities', { method: 'POST', token: J,
  body: { name: 'Residencial Mal Correo', admin_email: 'esto-no-es-un-email' } });
check('E-mail mal formado rechazado al crear', badEmail.status === 400, badEmail.data.error);
const editedEmail = await call(`/api/communities/${withEmail.data.community.id}`,
  { method: 'PUT', token: A, body: { admin_email: 'contacto@ejemplo.es' } });
check('Editar el e-mail de contacto',
  editedEmail.status === 200 && editedEmail.data.community.admin_email === 'contacto@ejemplo.es');
const badEditEmail = await call(`/api/communities/${withEmail.data.community.id}`,
  { method: 'PUT', token: A, body: { admin_email: 'sin-arroba.es' } });
check('E-mail mal formado rechazado al editar', badEditEmail.status === 400, badEditEmail.data.error);
const clearedEmail = await call(`/api/communities/${withEmail.data.community.id}`,
  { method: 'PUT', token: A, body: { admin_email: '' } });
check('E-mail de contacto se puede dejar vacío',
  clearedEmail.status === 200 && clearedEmail.data.community.admin_email === '');
const novaterraEmail = await call('/api/communities/novaterra', { method: 'PUT', token: A,
  body: { admin_email: 'admin-novaterra@ejemplo.es' } });
check('NovaTerra admite e-mail aunque no se pueda renombrar',
  novaterraEmail.status === 200 && novaterraEmail.data.community.admin_email === 'admin-novaterra@ejemplo.es' &&
  novaterraEmail.data.community.name === 'NovaTerra');
const listed = await call('/api/communities', { token: J });
check('La lista de urbanizaciones trae el e-mail',
  listed.data.communities.find((c) => c.id === 'novaterra').admin_email === 'admin-novaterra@ejemplo.es');

const logo = readFileSync(new URL('./public/logo.jpg', import.meta.url));
const photoDataUrl = 'data:image/jpeg;base64,' + logo.toString('base64');
const created = await call('/api/incidents', { method: 'POST', token: J, body: {
  title: 'Fuga de agua (prueba)', location: 'Portal 3, planta 2, baño',
  priority: 'alta', description: 'Gotea la cisterna', community_id: 'residencial-mirador', photoDataUrl } });
check('Juanan crea incidencia con foto', created.status === 201, created.data.incident?.status);
const id = created.data.incident.id;
check('Hora automática guardada', !!created.data.incident.created_at, created.data.incident.created_at);
check('La incidencia queda en su urbanización',
  created.data.incident.community_id === 'residencial-mirador' &&
  created.data.incident.community_name.includes('Mirador'));
const byCommunity = await call('/api/incidents?community=residencial-mirador', { token: A });
const otherCommunity = await call('/api/incidents?community=novaterra', { token: A });
check('Filtro por urbanización', byCommunity.data.incidents.length === 1 &&
  otherCommunity.data.incidents.length === 0);
const badCommunity = await call('/api/incidents', { method: 'POST', token: J, body: {
  title: 'X', location: 'Y', community_id: 'no-existe' } });
check('Urbanización inexistente rechazada', badCommunity.status === 400);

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
  priority: 'media', description: 'Gotea la cisterna, ya localizada', community_id: newCommunity.data.community.id } });
check('Editar incidencia y moverla de urbanización', edited.data.incident.title.includes('editada') && edited.data.incident.community_id === newCommunity.data.community.id);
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
