// Prueba automática en local: arranca el servidor, entra como admin y
// como juanan, crea una incidencia con foto, cambia estados, edita,
// comprueba permisos, reinicia el servidor (persistencia) y elimina.
import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';

const PORT = 3456;
const BASE = `http://localhost:${PORT}`;
let server;
const results = [];
function check(name, ok, extra = '') {
  results.push(`${ok ? 'OK  ' : 'FALLO'} ${name}${extra ? ' — ' + extra : ''}`);
  if (!ok) process.exitCode = 1;
}
async function start(extraEnv = {}) {
  server = spawn('node', ['server.js'], {
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: '', SQLITE_PATH: new URL('./data/test.db', import.meta.url).pathname, SYNC_SECRET: '', NOVATERRA_URL: '', BREVO_API_KEY: '', EMAIL_FROM: '', EMAIL_API_URL: '', ...extraEnv },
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

/* Servidor de captura del correo (v1.3.4): hace de Brevo en local,
   sin mandar ningún correo real. captureMode decide si acepta o falla:
   'ok' acepta, 'fail' rechaza todo y 'fail-bcc' rechaza solo si el
   correo lleva copia oculta (para probar el reintento sin copia). */
const capturedEmails = [];
let captureMode = 'ok';
const captureServer = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    capturedEmails.push({ headers: req.headers, body });
    const ok = captureMode === 'ok' ||
      (captureMode === 'fail-bcc' && !body.bcc);
    res.writeHead(ok ? 201 : 500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(ok
      ? { messageId: 'capturado-en-local' } : { code: 'account_not_activated', message: 'fallo simulado' }));
  });
});
await new Promise((r) => captureServer.listen(3457, r));

rmSync(new URL('./data/test.db', import.meta.url), { force: true });
const health = await start();
check('Servidor arranca en local', health.ok, `BD: ${health.db}`);
check('/healthz devuelve la versión 1.3.8 sin sincronización ni correo configurados', health.version === '1.3.8' && health.sync === false && health.email === false, health.version);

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

const detailNew = await call(`/api/incidents/${id}`, { token: A });
check('Sin enviar todavía, la ficha no marca correo enviado',
  detailNew.data.emailSent === null);
check('La foto al registrar queda como «antes de la reparación», sin duplicar en seguimiento',
  detailNew.data.photos.length === 1 &&
  detailNew.data.photos[0].kind === 'antes');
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
const sendTooEarly = await call(`/api/incidents/${id}/send-email`, { method: 'POST', token: J });
check('Enviar al administrador antes de finalizar, rechazado', sendTooEarly.status === 400, sendTooEarly.data.error);
const finished = await call(`/api/incidents/${id}/status`, { method: 'POST', token: A, body: { status: 'finalizada' } });
check('Estado iniciada → finalizada', finished.data.incident.status === 'finalizada');
check('Al finalizar no se envía nada solo (botón manual)', capturedEmails.length === 0);
const sendNoRecipient = await call(`/api/incidents/${id}/send-email`, { method: 'POST', token: J });
check('Sin e-mail en la urbanización, enviar avisa y no rompe',
  sendNoRecipient.status === 400 && capturedEmails.length === 0, sendNoRecipient.data.error);
const reopen = await call(`/api/incidents/${id}/status`, { method: 'POST', token: J, body: { status: 'iniciada' } });
check('Juanan no puede reabrir una finalizada', reopen.status === 403);
const delByJuanan = await call(`/api/incidents/${id}`, { method: 'DELETE', token: J });
check('Juanan no puede eliminar', delByJuanan.status === 403);

/* Botón «Enviar al administrador» (v1.3.4) con envío capturado */
await stop();
const healthEmail = await start({
  BREVO_API_KEY: 'clave-de-prueba-local', EMAIL_FROM: 'avisos@ejemplo.es',
  EMAIL_API_URL: 'http://localhost:3457/email',
});
check('/healthz marca el correo configurado con las variables', healthEmail.email === true);
await call(`/api/communities/${newCommunity.data.community.id}`,
  { method: 'PUT', token: A, body: { admin_email: 'contacto@ejemplo.es' } });
const sent = await call(`/api/incidents/${id}/send-email`, { method: 'POST', token: J });
check('Botón envía la ficha al administrador de la urbanización',
  sent.status === 200 && sent.data.email.status === 'sent' &&
  sent.data.email.to === 'contacto@ejemplo.es' && capturedEmails.length === 1);
const mail = capturedEmails[0];
check('El correo lleva remitente, destino y clave por cabecera',
  mail.body.sender.email === 'avisos@ejemplo.es' &&
  mail.body.to[0].email === 'contacto@ejemplo.es' &&
  mail.headers['api-key'] === 'clave-de-prueba-local');
check('Copia oculta (bcc) al propio remitente, sin cc visible',
  Array.isArray(mail.body.bcc) && mail.body.bcc.length === 1 &&
  mail.body.bcc[0].email === 'avisos@ejemplo.es' && !mail.body.cc &&
  sent.data.email.copy === 'sent' &&
  sent.data.email.copyTo === 'avisos@ejemplo.es');
check('La ficha lleva título, urbanización, ubicación, prioridad y finalización',
  mail.body.subject.includes('Fuga de agua') &&
  mail.body.textContent.includes('Residencial Las Palmeras') &&
  mail.body.textContent.includes('Portal 3, planta 2, baño') &&
  mail.body.textContent.includes('Prioridad: media') &&
  mail.body.textContent.includes('por admin') &&
  mail.body.htmlContent.includes('Fuga de agua'));
check('La foto inicial va adjunta como anterior a la reparación',
  Array.isArray(mail.body.attachment) && mail.body.attachment.length === 1 &&
  mail.body.attachment[0].name === 'foto-antes-de-la-reparacion.jpg' &&
  Buffer.from(mail.body.attachment[0].content, 'base64').length === logo.length &&
  mail.body.textContent.includes('Fotos antes/después'));
const detailSent = await call(`/api/incidents/${id}`, { token: A });
check('El envío queda en el historial, con la copia oculta',
  detailSent.data.events.some((e) => e.type === 'correo' &&
    e.message.includes('Ficha enviada por correo a contacto@ejemplo.es, con copia oculta al remitente (avisos@ejemplo.es)')));
check('La descripción registrada viaja en la ficha (no se pierde)',
  mail.body.textContent.includes('Descripción: Gotea la cisterna, ya localizada'));
/* Asunto único por envío (v1.3.8): fecha y hora con segundos al final,
   sin cabeceras de hilo, para que Gmail/Outlook no agrupen las fichas
   en una misma conversación. */
check('El asunto lleva la fecha y hora de envío con segundos',
  /· \d{2}\/\d{2}\/\d{4},? \d{2}:\d{2}:\d{2}$/.test(mail.body.subject),
  mail.body.subject);
check('Sin cabeceras de hilo (References/In-Reply-To) en el envío',
  !mail.body.headers);
/* Constancia permanente de ficha enviada (v1.3.8): al volver a entrar
   en la ficha se ve enviada, con destino, fecha/hora y quién. */
check('Al reentrar, la ficha consta como enviada (destino, fecha, quién)',
  detailSent.data.emailSent &&
  detailSent.data.emailSent.to === 'contacto@ejemplo.es' &&
  detailSent.data.emailSent.by === 'juanan' &&
  detailSent.data.emailSent.copy === 'sent' &&
  !!detailSent.data.emailSent.at,
  JSON.stringify(detailSent.data.emailSent));

/* Resolución y fotos antes/después (v1.3.6) */
const resolution = await call(`/api/incidents/${id}/resolution`, { method: 'POST', token: J,
  body: { resolution: 'Se cambió el mecanismo de la cisterna y se comprobó que ya no gotea.' } });
check('Juanan guarda la descripción de la resolución',
  resolution.status === 200 &&
  resolution.data.incident.resolution.includes('Se cambió el mecanismo'));
const photoAntes = await call(`/api/incidents/${id}/photos`, { method: 'POST', token: J,
  body: { photoDataUrl, kind: 'antes' } });
const photoDespues = await call(`/api/incidents/${id}/photos`, { method: 'POST', token: J,
  body: { photoDataUrl, kind: 'despues' } });
check('Foto anterior y posterior a la reparación',
  photoAntes.status === 201 && photoAntes.data.kind === 'antes' &&
  photoDespues.status === 201 && photoDespues.data.kind === 'despues');
const photoAntes2 = await call(`/api/incidents/${id}/photos`, { method: 'POST', token: J,
  body: { photoDataUrl, kind: 'antes' } });
const detailRepair = await call(`/api/incidents/${id}`, { token: A });
check('Subir otra foto «antes» sustituye a la inicial (una de cada, sin duplicar)',
  photoAntes2.status === 201 &&
  detailRepair.data.photos.length === 2 &&
  detailRepair.data.photos.filter((p) => p.kind === 'antes').length === 1 &&
  detailRepair.data.photos.filter((p) => p.kind === 'despues').length === 1 &&
  detailRepair.data.incident.resolution.includes('Se cambió el mecanismo') &&
  detailRepair.data.events.some((e) => e.type === 'resolucion') &&
  detailRepair.data.events.some((e) => e.message.includes('Foto anterior a la reparación')) &&
  detailRepair.data.events.some((e) => e.message.includes('Foto posterior a la reparación')));
await new Promise((r) => setTimeout(r, 1100)); // que cambie el segundo del asunto
const sentRepair = await call(`/api/incidents/${id}/send-email`, { method: 'POST', token: J });
const mailRepair = capturedEmails[capturedEmails.length - 1];
check('La ficha lleva la descripción de la resolución',
  sentRepair.status === 200 &&
  mailRepair.body.textContent.includes(
    'Descripción de la resolución: Se cambió el mecanismo de la cisterna') &&
  mailRepair.body.htmlContent.includes('Descripción de la resolución'));
check('Reenviar la misma ficha da un asunto distinto (no se agrupa en hilo)',
  mailRepair.body.subject !== mail.body.subject &&
  mailRepair.body.subject.includes('Fuga de agua'),
  mailRepair.body.subject);
const detailResent = await call(`/api/incidents/${id}`, { token: A });
check('Al reenviar, la constancia se actualiza a la última vez',
  detailResent.data.emailSent &&
  detailResent.data.emailSent.at > detailSent.data.emailSent.at &&
  detailResent.data.emailSent.to === 'contacto@ejemplo.es',
  detailResent.data.emailSent?.at);
check('Las fotos antes/después van adjuntas con su nombre y primero, sin duplicar la inicial',
  mailRepair.body.attachment.length === 2 &&
  mailRepair.body.attachment[0].name === 'foto-antes-de-la-reparacion.jpg' &&
  mailRepair.body.attachment[1].name === 'foto-despues-de-la-reparacion.jpg' &&
  mailRepair.body.textContent.includes('Fotos antes/después'));
const clearedResolution = await call(`/api/incidents/${id}/resolution`, { method: 'POST', token: J,
  body: { resolution: '' } });
check('La descripción de la resolución se puede borrar',
  clearedResolution.status === 200 && clearedResolution.data.incident.resolution === '');
await call(`/api/incidents/${id}/resolution`, { method: 'POST', token: J,
  body: { resolution: 'Se cambió el mecanismo de la cisterna y se comprobó que ya no gotea.' } });

/* Copia oculta (v1.3.5): sin duplicar si el administrador es el
   remitente, y reintento sin copia si Brevo la rechaza. */
await call(`/api/communities/${newCommunity.data.community.id}`,
  { method: 'PUT', token: A, body: { admin_email: 'AVISOS@ejemplo.es' } });
const sentSame = await call(`/api/incidents/${id}/send-email`, { method: 'POST', token: J });
const mailSame = capturedEmails[capturedEmails.length - 1];
check('Si el administrador es el remitente, no se duplica la copia',
  sentSame.status === 200 && sentSame.data.email.copy === 'same' &&
  mailSame.body.to[0].email === 'AVISOS@ejemplo.es' && !mailSame.body.bcc);
const detailSame = await call(`/api/incidents/${id}`, { token: A });
check('El historial dice que no hubo copia duplicada',
  detailSame.data.events.some((e) => e.type === 'correo' &&
    e.message.includes('es el propio remitente, sin copia duplicada')));
await call(`/api/communities/${newCommunity.data.community.id}`,
  { method: 'PUT', token: A, body: { admin_email: 'contacto@ejemplo.es' } });
captureMode = 'fail-bcc';
const capturedBeforeBcc = capturedEmails.length;
const sentCopyFailed = await call(`/api/incidents/${id}/send-email`, { method: 'POST', token: J });
check('Si la copia oculta falla, el envío principal sale igual',
  sentCopyFailed.status === 200 &&
  sentCopyFailed.data.email.status === 'sent' &&
  sentCopyFailed.data.email.copy === 'failed' &&
  capturedEmails.length === capturedBeforeBcc + 2 &&
  !!capturedEmails[capturedBeforeBcc].body.bcc &&
  !capturedEmails[capturedBeforeBcc + 1].body.bcc &&
  capturedEmails[capturedBeforeBcc + 1].body.to[0].email === 'contacto@ejemplo.es');
const detailCopyFailed = await call(`/api/incidents/${id}`, { token: A });
check('El historial distingue envío hecho y copia fallida',
  detailCopyFailed.data.events.some((e) => e.type === 'correo' &&
    e.message.includes('la copia oculta al remitente (avisos@ejemplo.es) falló')));
captureMode = 'fail';
const sendFailed = await call(`/api/incidents/${id}/send-email`, { method: 'POST', token: J });
const stillFinished = await call(`/api/incidents/${id}`, { token: A });
check('Si el envío falla, avisa y la incidencia sigue finalizada',
  sendFailed.status === 200 && sendFailed.data.email.status === 'failed' &&
  sendFailed.data.email.detail.includes('account_not_activated') &&
  stillFinished.data.incident.status === 'finalizada' &&
  stillFinished.data.events.some((e) => e.type === 'correo' &&
    e.message.includes('No se pudo enviar') &&
    e.message.includes('Brevo respondió: account_not_activated')));
check('Un intento fallido no borra la constancia del envío que sí salió',
  stillFinished.data.emailSent &&
  stillFinished.data.emailSent.to === 'contacto@ejemplo.es' &&
  stillFinished.data.emailSent.copy === 'failed',
  JSON.stringify(stillFinished.data.emailSent));
captureMode = 'ok';
await stop();
await start();
const capturedBefore = capturedEmails.length;
const sendNotConfigured = await call(`/api/incidents/${id}/send-email`, { method: 'POST', token: J });
check('Sin variables de envío, el botón avisa y no manda nada',
  sendNotConfigured.status === 200 &&
  sendNotConfigured.data.email.status === 'not-configured' &&
  capturedEmails.length === capturedBefore);

/* Foto inicial de NovaTerra (v1.3.8): también es la de antes. */
await stop();
await start({ SYNC_SECRET: 'secreto-de-prueba-local' });
const syncRes = await fetch(`${BASE}/api/sync/novaterra`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'x-sync-secret': 'secreto-de-prueba-local' },
  body: JSON.stringify({ kind: 'upsert', external_id: 'nt-prueba-foto-antes',
    type: 'incidencia', title: 'Farola fundida', location: 'Jardín',
    description: 'No enciende', priority: 'media', author: 'Vecina B2F',
    photo: { dataUrl: photoDataUrl, external_photo_id: 'nt-foto-1' } }),
});
const syncData = await syncRes.json().catch(() => ({}));
const detailSync = syncData.incident_id
  ? await call(`/api/incidents/${syncData.incident_id}`, { token: A }) : { data: {} };
check('La foto inicial de NovaTerra queda como «antes de la reparación»',
  syncRes.status === 201 && detailSync.data.photos?.length === 1 &&
  detailSync.data.photos[0].kind === 'antes');
const replaceSyncAntes = await call(`/api/incidents/${syncData.incident_id}/photos`,
  { method: 'POST', token: J, body: { photoDataUrl, kind: 'antes' } });
const detailSync2 = await call(`/api/incidents/${syncData.incident_id}`, { token: A });
check('Cambiar la foto «antes» sustituye también la inicial de NovaTerra',
  replaceSyncAntes.status === 201 && detailSync2.data.photos.length === 1 &&
  detailSync2.data.photos[0].kind === 'antes' &&
  detailSync2.data.photos[0].uploaded_by === 'juanan');
await call(`/api/incidents/${syncData.incident_id}`, { method: 'DELETE', token: A });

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
captureServer.close();
console.log(results.join('\n'));
console.log(process.exitCode ? '\nALGUNA PRUEBA FALLÓ' : '\nTODAS LAS PRUEBAS OK');
