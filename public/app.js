'use strict';
/* Inputs de foto: solo accept="image/*", sin forzar la cámara.
   Forzándola, iOS no ofrece la Fototeca; sin forzar, Safari ofrece
   «Fototeca», «Hacer foto» y «Seleccionar archivo». */
const $ = (s) => document.querySelector(s);
const APP_VERSION = document.body.dataset.appVersion || '';
let me = null;
let incidents = [];
let communities = [];

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Algo ha fallado');
  return data;
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const priorityBadge = (i) => i.priority ? `<span class="badge prioridad-${i.priority}">prioridad ${esc(i.priority)}</span>` : '';
const fmtDate = (iso) => new Intl.DateTimeFormat('es-ES', {
  timeZone: 'Europe/Madrid', day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit',
}).format(new Date(iso));

/* Comprime la foto en el móvil antes de subirla (máx. 1280 px, JPEG),
   para que quepan miles en la base de datos gratuita. */
function compressPhoto(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 1280 / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(img.src);
      resolve(canvas.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = () => reject(new Error('No se pudo leer la foto'));
    img.src = URL.createObjectURL(file);
  });
}

function openModal(html) {
  $('#modalContent').innerHTML = html;
  $('#modal').classList.remove('hidden');
}
function closeModal() { $('#modal').classList.add('hidden'); }
$('#modalClose').onclick = closeModal;
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });

/* ---------- Visor de fotos ampliadas ----------
   Al pinchar cualquier foto (miniatura de la lista, fotos del detalle
   y vista previa al crear) se abre a pantalla completa. Se cierra con
   la ✕, tocando fuera de la foto o con Escape. Doble toque o pellizco
   con dos dedos amplía (hasta 4×) y arrastrando se mueve la foto
   ampliada; con la rueda del ratón también se amplía en escritorio. */
const lightbox = $('#lightbox');
const lightboxImg = $('#lightboxImg');
let lbScale = 1, lbX = 0, lbY = 0;
const lbPointers = new Map();
let lbPinchDist = 0, lbPinchScale = 1, lbLastTap = 0, lbSuppressClick = false;

function lbApply() {
  const maxX = Math.max(0, (lbScale - 1) * window.innerWidth / 2);
  const maxY = Math.max(0, (lbScale - 1) * window.innerHeight / 2);
  lbX = Math.min(maxX, Math.max(-maxX, lbX));
  lbY = Math.min(maxY, Math.max(-maxY, lbY));
  lightboxImg.style.transform = `translate(${lbX}px, ${lbY}px) scale(${lbScale})`;
}
function lbReset() {
  lbScale = 1; lbX = 0; lbY = 0;
  lbPointers.clear();
  lbApply();
}
function openLightbox(src, alt) {
  lightboxImg.src = src;
  lightboxImg.alt = alt || 'Foto ampliada';
  lbReset();
  lightbox.classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}
function closeLightbox() {
  lightbox.classList.add('hidden');
  lightboxImg.removeAttribute('src');
  document.body.style.overflow = '';
  lbReset();
}
$('#lightboxClose').onclick = closeLightbox;
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !lightbox.classList.contains('hidden')) closeLightbox();
});
/* En fase de captura para que pinchar la miniatura de la lista abra la
   foto y no el detalle de la incidencia (la tarjeta entera es un botón). */
document.addEventListener('click', (e) => {
  const img = e.target.closest && e.target.closest('img.zoomable');
  if (!img) return;
  e.preventDefault();
  e.stopPropagation();
  openLightbox(img.currentSrc || img.src, img.alt);
}, true);
/* Tocar fuera de la foto cierra (salvo si venía de arrastrar/ampliar). */
lightbox.addEventListener('click', (e) => {
  if (lbSuppressClick) { lbSuppressClick = false; return; }
  if (e.target === lightbox) closeLightbox();
});
lightbox.addEventListener('pointerdown', (e) => {
  if (e.target.id === 'lightboxClose') return;
  /* Sin setPointerCapture: capturando, los toques sobre la foto se
     atribuirían al fondo y cerrarían el visor en vez de ampliar. */
  if (lbPointers.size === 0) lbSuppressClick = false;
  lbPointers.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY });
  if (lbPointers.size === 2) {
    const [a, b] = [...lbPointers.values()];
    lbPinchDist = Math.hypot(a.x - b.x, a.y - b.y);
    lbPinchScale = lbScale;
  }
});
lightbox.addEventListener('pointermove', (e) => {
  const p = lbPointers.get(e.pointerId);
  if (!p) return;
  const dx = e.clientX - p.x, dy = e.clientY - p.y;
  p.x = e.clientX; p.y = e.clientY;
  if (lbPointers.size === 2) {
    const [a, b] = [...lbPointers.values()];
    const dist = Math.hypot(a.x - b.x, a.y - b.y);
    if (lbPinchDist > 0) {
      lbScale = Math.min(4, Math.max(1, lbPinchScale * dist / lbPinchDist));
      if (lbScale === 1) { lbX = 0; lbY = 0; }
      lbApply();
    }
  } else if (lbScale > 1) {
    lbX += dx; lbY += dy;
    lbApply();
  }
});
function lbPointerEnd(e) {
  const p = lbPointers.get(e.pointerId);
  if (!p) return;
  const moved = Math.hypot(e.clientX - p.sx, e.clientY - p.sy) > 10;
  const wasSingle = lbPointers.size === 1;
  lbPointers.delete(e.pointerId);
  if (moved || !wasSingle) { lbSuppressClick = true; return; }
  /* Doble toque sobre la foto: alterna entre tamaño completo y 2,5×
     centrado en el punto tocado. */
  if (e.target === lightboxImg) {
    const now = Date.now();
    if (now - lbLastTap < 350) {
      lbLastTap = 0;
      if (lbScale > 1) lbReset();
      else {
        lbScale = 2.5;
        lbX = (1 - lbScale) * (e.clientX - window.innerWidth / 2);
        lbY = (1 - lbScale) * (e.clientY - window.innerHeight / 2);
        lbApply();
      }
    } else lbLastTap = now;
  }
}
lightbox.addEventListener('pointerup', lbPointerEnd);
lightbox.addEventListener('pointercancel', lbPointerEnd);
lightbox.addEventListener('wheel', (e) => {
  e.preventDefault();
  lbScale = Math.min(4, Math.max(1, lbScale * (e.deltaY < 0 ? 1.12 : 0.89)));
  if (lbScale === 1) { lbX = 0; lbY = 0; }
  lbApply();
}, { passive: false });

/* ---------- Sesión ---------- */
async function boot() {
  try {
    const { user } = await api('/api/me');
    me = user;
    showApp();
  } catch {
    $('#loginView').classList.remove('hidden');
    $('#appView').classList.add('hidden');
  }
}
function showApp() {
  $('#loginView').classList.add('hidden');
  $('#appView').classList.remove('hidden');
  $('#whoami').textContent = `${me.username} · ${me.role}`;
  loadCommunities().then(loadList).catch(alertErr);
}
async function loadCommunities() {
  const data = await api('/api/communities');
  communities = data.communities;
  const filter = $('#communityFilter');
  const current = filter.value;
  filter.innerHTML = '<option value="">Todas las urbanizaciones</option>' +
    communities.map((c) =>
      `<option value="${esc(c.id)}">${esc(c.name)}${c.active ? '' : ' (desactivada)'}</option>`).join('');
  filter.value = communities.some((c) => c.id === current) ? current : '';
}
const communityName = (i) => i.community_name ||
  (communities.find((c) => c.id === i.community_id) || {}).name || 'Sin asignar';
const authorLabel = (i) => i.external_id && i.external_author
  ? i.external_author : i.created_by;
$('#loginForm').onsubmit = async (e) => {
  e.preventDefault();
  $('#loginError').classList.add('hidden');
  try {
    const { user } = await api('/api/login', { method: 'POST', body: {
      username: $('#loginUser').value, password: $('#loginPass').value } });
    me = user;
    showApp();
  } catch (err) {
    $('#loginError').textContent = err.message;
    $('#loginError').classList.remove('hidden');
  }
};
$('#logoutBtn').onclick = async () => {
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  me = null;
  location.reload();
};

/* ---------- Lista ---------- */
async function loadList() {
  const q = encodeURIComponent($('#search').value.trim());
  const status = encodeURIComponent($('#statusFilter').value);
  const community = encodeURIComponent($('#communityFilter').value);
  const data = await api(`/api/incidents?q=${q}&status=${status}&community=${community}`);
  incidents = data.incidents;
  const all = status || q || community ? null : incidents;
  const count = (s) => (all || incidents).filter((i) => i.status === s).length;
  $('#counts').innerHTML = all
    ? `<span>🟠 Pendientes: <strong>${count('pendiente')}</strong></span>
       <span>🔵 Iniciadas: <strong>${count('iniciada')}</strong></span>
       <span>🟢 Finalizadas: <strong>${count('finalizada')}</strong></span>`
    : '';
  $('#empty').classList.toggle('hidden', incidents.length > 0);
  $('#list').innerHTML = incidents.map((i) => `
    <button class="card" data-id="${i.id}" type="button">
      ${i.cover_photo_id
        ? `<img class="zoomable" src="/api/photos/${i.cover_photo_id}" alt="Foto de la incidencia" title="Pincha para ampliar">`
        : '<div class="no-photo">🧹</div>'}
      <div>
        <h3>${esc(i.title)}</h3>
        <span class="badge ${i.status}">${esc(i.status)}</span>
        ${priorityBadge(i)}
        <span class="badge urbanizacion">${esc(communityName(i))}</span>
        ${i.external_source === 'novaterra'
          ? `<span class="badge origen">de NovaTerra${i.external_type === 'peticion' ? ' · petición' : ''}</span>` : ''}
        <div class="meta">📍 ${esc(i.location)}<br>
        🕒 ${fmtDate(i.created_at)} · registrada por ${esc(authorLabel(i))}</div>
      </div>
    </button>`).join('');
  document.querySelectorAll('.card').forEach((c) => { c.onclick = () => showDetail(c.dataset.id); });
}
$('#search').addEventListener('input', () => loadList().catch(alertErr));
$('#statusFilter').addEventListener('change', () => loadList().catch(alertErr));
$('#communityFilter').addEventListener('change', () => loadList().catch(alertErr));
function alertErr(err) { alert(err.message); }

/* ---------- Crear / editar ---------- */
function incidentForm(i = null) {
  const lastCommunity = localStorage.getItem('nc-last-community') || '';
  const selectedCommunity = i ? i.community_id : lastCommunity;
  const communityOptions = communities
    .filter((c) => c.active || c.id === selectedCommunity)
    .map((c) => `<option value="${esc(c.id)}" ${c.id === selectedCommunity ? 'selected' : ''}>
      ${esc(c.name)}${c.active ? '' : ' (desactivada)'}</option>`).join('');
  const fromNovaTerra = !!(i && i.external_id);
  openModal(`
    <h2>${i ? 'Editar incidencia' : 'Nueva incidencia'}</h2>
    <form id="incForm">
      <label>Urbanización *
        <select name="community_id" required ${fromNovaTerra ? 'disabled' : ''}>
          <option value="" ${selectedCommunity ? '' : 'selected'} disabled>Elige la urbanización</option>
          ${communityOptions}
        </select>
      </label>
      ${fromNovaTerra
        ? '<p class="meta">Viene de NovaTerra: se queda en su urbanización y los datos los actualiza el vecino desde allí.</p>'
        : (!i ? '<p class="meta">Se guarda solo en Nova Cleaner, aunque elijas NovaTerra.</p>' : '')}
      <label>Título *
        <input name="title" required maxlength="140" value="${esc(i?.title || '')}"
          placeholder="Ej.: Fuga de agua en el baño">
      </label>
      <label>Ubicación * (escríbela a mano)
        <input name="location" required maxlength="200" value="${esc(i?.location || '')}"
          placeholder="Ej.: Portal 3, planta 2, baño">
      </label>
      <label>Prioridad
        <select name="priority">
          <option value="" ${i && !i.priority ? 'selected' : ''}>Sin asignar</option>
          ${['baja', 'media', 'alta'].map((p) =>
            `<option ${(i ? i.priority : 'media') === p ? 'selected' : ''}>${p}</option>`).join('')}
        </select>
      </label>
      <label>Descripción
        <textarea name="description" maxlength="2000"
          placeholder="Qué pasa, desde cuándo…">${esc(i?.description || '')}</textarea>
      </label>
      ${i ? '' : `<label>Foto del desperfecto (será la de antes de la reparación)
        <input name="photo" type="file" accept="image/*">
      </label><img id="photoPreview" class="photo-preview zoomable hidden" alt="Vista previa" title="Pincha para ampliar">`}
      <p class="error hidden" id="formError"></p>
      <div class="actions">
        <button class="btn" type="button" onclick="document.querySelector('#modal').classList.add('hidden')">Cancelar</button>
        <button class="btn primary" type="submit">${i ? 'Guardar cambios' : 'Registrar incidencia'}</button>
      </div>
    </form>`);
  let photoDataUrl = null;
  const fileInput = document.querySelector('input[name=photo]');
  if (fileInput) {
    fileInput.onchange = async () => {
      if (!fileInput.files[0]) return;
      photoDataUrl = await compressPhoto(fileInput.files[0]);
      const prev = $('#photoPreview');
      prev.src = photoDataUrl;
      prev.classList.remove('hidden');
    };
  }
  $('#incForm').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = {
      title: fd.get('title'), location: fd.get('location'),
      priority: fd.get('priority'), description: fd.get('description'),
      community_id: fd.get('community_id') || (i ? i.community_id : ''),
      photoDataUrl,
    };
    try {
      if (i) await api(`/api/incidents/${i.id}`, { method: 'PUT', body: payload });
      else {
        await api('/api/incidents', { method: 'POST', body: payload });
        if (payload.community_id) {
          localStorage.setItem('nc-last-community', payload.community_id);
        }
      }
      closeModal();
      await loadList();
      if (i) showDetail(i.id);
    } catch (err) {
      const el = $('#formError');
      el.textContent = err.message;
      el.classList.remove('hidden');
    }
  };
}
$('#newBtn').onclick = () => incidentForm();

/* ---------- Detalle / seguimiento ---------- */
async function showDetail(id, notice = null) {
  const { incident: i, photos, events, emailSent } = await api(`/api/incidents/${id}`);
  const isAdmin = me.role === 'administrador';
  const canEdit = isAdmin || i.created_by === me.username;
  /* Botón «Enviar al administrador» (v1.3.4): se habilita al finalizar
     la incidencia y manda su ficha por correo al e-mail guardado en su
     urbanización, con copia oculta al remitente (v1.3.5). Sin e-mail
     queda deshabilitado con el motivo. */
  const community = communities.find((c) => c.id === i.community_id) || {};
  const adminEmail = (community.admin_email || '').trim();
  const canSendEmail = i.status === 'finalizada' && !!adminEmail;
  const sendEmailHint = i.status !== 'finalizada'
    ? 'Se habilita al finalizar la incidencia.'
    : !adminEmail
      ? 'Esta urbanización no tiene e-mail de administrador guardado (Urbanizaciones → Editar).'
      : `Manda la ficha a ${adminEmail}, con copia oculta al remitente.`;
  /* Constancia permanente de ficha enviada (v1.3.8): viene del
     historial, así se ve también al salir y volver a entrar, y al
     reenviar se actualiza a la última vez. */
  const emailSentNotice = emailSent
    ? `✅ Ficha enviada por correo${emailSent.to ? ` a ${emailSent.to}` : ''}` +
      ` el ${fmtDate(emailSent.at)} por ${emailSent.by}.` +
      (emailSent.copy === 'failed' ? ' La copia oculta al remitente falló.'
        : emailSent.copy === 'sent' ? ' Con copia oculta al remitente.'
        : emailSent.copy === 'same' ? ' Es el propio remitente, sin copia duplicada.' : '')
    : '';
  /* Resolución (v1.3.6): descripción de cómo se resolvió y foto
     anterior y posterior a la reparación; viajan en la ficha por
     correo al administrador, no a NovaTerra. */
  const photoAntes = photos.find((p) => p.kind === 'antes');
  const photoDespues = photos.find((p) => p.kind === 'despues');
  const followPhotos = photos.filter((p) => p.kind !== 'antes' && p.kind !== 'despues');
  const repairSlot = (kind, label, photo) => `
    <figure>
      ${photo
        ? `<img class="zoomable" src="/api/photos/${photo.id}" alt="${label}" title="Pincha para ampliar">
           ${(isAdmin || photo.uploaded_by === me.username)
             ? `<button class="del" data-del-photo="${photo.id}" type="button" title="Eliminar foto">✕</button>` : ''}`
        : '<div class="photo-empty">Sin foto todavía</div>'}
      <figcaption><strong>${label}</strong>${photo
        ? `<br>${esc(photo.uploaded_by)} · ${fmtDate(photo.created_at)}` : ''}</figcaption>
      <label>${photo ? 'Cambiar foto' : 'Añadir foto'}
        <input class="repair-photo" data-kind="${kind}" type="file" accept="image/*">
      </label>
    </figure>`;
  openModal(`
    <h2>${esc(i.title)}</h2>
    <span class="badge ${i.status}">${esc(i.status)}</span>
    ${priorityBadge(i)}
    <span class="badge urbanizacion">${esc(communityName(i))}</span>
    ${i.external_source === 'novaterra'
      ? `<span class="badge origen">de NovaTerra${i.external_type === 'peticion' ? ' · petición' : ''}</span>` : ''}
    <p class="meta">🏘️ ${esc(communityName(i))}<br>
    📍 ${esc(i.location)}<br>
    🕒 Registrada el ${fmtDate(i.created_at)} por ${esc(authorLabel(i))}<br>
    Última actualización: ${fmtDate(i.updated_at)}</p>
    ${i.external_id
      ? '<p class="meta">Registrada en NovaTerra: el estado que pongas aquí se refleja allí. Tus notas y fotos de seguimiento son solo de Nova Cleaner.</p>'
      : ''}
    ${i.description
      ? `<p><strong>Descripción:</strong> ${esc(i.description)}</p>`
      : '<p class="meta">Sin descripción registrada.</p>'}

    ${notice ? `<p class="notice ${notice.kind === 'warn' ? 'warn' : ''}">${esc(notice.text)}</p>` : ''}
    <h3>Cambiar estado</h3>
    <div class="status-row">
      ${['pendiente', 'iniciada', 'finalizada'].map((s) => `
        <button class="btn ${i.status === s ? 'active primary' : ''}" data-status="${s}"
          ${i.status === s ? 'disabled' : ''} type="button">${s}</button>`).join('')}
    </div>
    <div class="actions">
      <button class="btn ${canSendEmail ? 'primary' : ''}" id="sendEmailBtn" type="button"
        ${canSendEmail ? '' : 'disabled'}>${emailSent
          ? '✉️ Volver a enviar al administrador' : '✉️ Enviar al administrador'}</button>
    </div>
    <p class="meta">${esc(sendEmailHint)}</p>
    ${emailSentNotice
      ? `<p class="notice">${esc(emailSentNotice)}</p>` : ''}

    <h3>Resolución</h3>
    <p class="meta">Cómo se resolvió, con la foto anterior y la posterior a
    la reparación. Se incluye en la ficha que se envía al administrador.</p>
    <form id="resolutionForm">
      <label>Descripción de la resolución
        <textarea id="resolutionText" maxlength="2000"
          placeholder="Ej.: Se cambió la cisterna y se comprobó que ya no gotea…">${esc(i.resolution || '')}</textarea>
      </label>
      <div class="actions"><button class="btn primary" type="submit">Guardar resolución</button></div>
    </form>
    <div class="photos repair-photos">
      ${repairSlot('antes', 'Antes de la reparación', photoAntes)}
      ${repairSlot('despues', 'Después de la reparación', photoDespues)}
    </div>

    <h3>Fotos</h3>
    <div class="photos">
      ${followPhotos.map((p) => `
        <figure>
          <img class="zoomable" src="/api/photos/${p.id}" alt="Foto de seguimiento" title="Pincha para ampliar">
          ${(isAdmin || p.uploaded_by === me.username)
            ? `<button class="del" data-del-photo="${p.id}" type="button" title="Eliminar foto">✕</button>` : ''}
          <figcaption>${esc(p.uploaded_by)} · ${fmtDate(p.created_at)}</figcaption>
        </figure>`).join('') || '<p class="meta">Sin fotos todavía.</p>'}
    </div>
    <label>Añadir foto de seguimiento
      <input id="addPhoto" type="file" accept="image/*">
    </label>

    <h3>Nota de seguimiento${i.external_id ? ' (solo Nova Cleaner)' : ''}</h3>
    <form id="noteForm">
      <textarea id="noteText" maxlength="1000" placeholder="Ej.: He ido a verlo, falta una pieza…"></textarea>
      <div class="actions"><button class="btn primary" type="submit">Añadir nota</button></div>
    </form>

    <h3>Historial</h3>
    <div class="timeline">
      ${events.map((e) => `<div>
        <strong>${esc(e.username)}</strong> · ${esc(e.message)}
        <div class="when">${fmtDate(e.created_at)}</div></div>`).join('')}
    </div>

    <div class="actions">
      ${canEdit ? '<button class="btn" id="editBtn" type="button">Editar</button>' : ''}
      ${isAdmin ? '<button class="btn danger" id="deleteBtn" type="button">Eliminar incidencia</button>' : ''}
    </div>`);

  document.querySelectorAll('[data-status]').forEach((b) => {
    b.onclick = async () => {
      try {
        await api(`/api/incidents/${id}/status`, { method: 'POST', body: { status: b.dataset.status } });
        await loadList();
        showDetail(id);
      } catch (err) { alertErr(err); }
    };
  });
  const sendEmailBtn = $('#sendEmailBtn');
  if (sendEmailBtn && canSendEmail) {
    sendEmailBtn.onclick = async () => {
      // Deshabilitado mientras envía: nada de dobles toques ni duplicados.
      sendEmailBtn.disabled = true;
      sendEmailBtn.textContent = '✉️ Enviando…';
      try {
        const { email } = await api(`/api/incidents/${id}/send-email`, { method: 'POST' });
        // Si salió, la constancia permanente de la ficha (v1.3.8) es
        // la confirmación: destino, fecha y hora, y copia oculta.
        if (email.status === 'sent') { showDetail(id); return; }
        const notices = {
          'not-configured': { kind: 'warn', text: '⚠️ No se ha enviado: el envío de correo aún no está configurado en el servidor.' },
          failed: { kind: 'warn', text: `⚠️ No se pudo enviar la ficha a ${email.to}.` +
            (email.detail ? ` Brevo respondió: ${email.detail}` : ' Inténtalo de nuevo en un rato.') },
        };
        showDetail(id, notices[email.status] ||
          { kind: 'warn', text: '⚠️ No se pudo enviar la ficha.' });
      } catch (err) {
        showDetail(id, { kind: 'warn', text: `⚠️ ${err.message}` });
      }
    };
  }
  document.querySelectorAll('[data-del-photo]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm('¿Eliminar esta foto?')) return;
      await api(`/api/photos/${b.dataset.delPhoto}`, { method: 'DELETE' }).catch(alertErr);
      showDetail(id);
    };
  });
  $('#addPhoto').onchange = async (e) => {
    if (!e.target.files[0]) return;
    try {
      const photoDataUrl = await compressPhoto(e.target.files[0]);
      await api(`/api/incidents/${id}/photos`, { method: 'POST', body: { photoDataUrl } });
      await loadList();
      showDetail(id);
    } catch (err) { alertErr(err); }
  };
  $('#resolutionForm').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api(`/api/incidents/${id}/resolution`, {
        method: 'POST', body: { resolution: $('#resolutionText').value } });
      showDetail(id, { kind: 'ok', text: '✅ Descripción de la resolución guardada.' });
    } catch (err) { alertErr(err); }
  };
  document.querySelectorAll('.repair-photo').forEach((input) => {
    input.onchange = async () => {
      if (!input.files[0]) return;
      try {
        const photoDataUrl = await compressPhoto(input.files[0]);
        await api(`/api/incidents/${id}/photos`, {
          method: 'POST', body: { photoDataUrl, kind: input.dataset.kind } });
        await loadList();
        showDetail(id, { kind: 'ok', text: input.dataset.kind === 'antes'
          ? '✅ Foto anterior a la reparación guardada.'
          : '✅ Foto posterior a la reparación guardada.' });
      } catch (err) { alertErr(err); }
    };
  });
  $('#noteForm').onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api(`/api/incidents/${id}/notes`, { method: 'POST', body: { message: $('#noteText').value } });
      showDetail(id);
    } catch (err) { alertErr(err); }
  };
  const editBtn = $('#editBtn');
  if (editBtn) editBtn.onclick = () => incidentForm(i);
  const deleteBtn = $('#deleteBtn');
  if (deleteBtn) deleteBtn.onclick = async () => {
    if (!confirm(`¿Eliminar la incidencia «${i.title}» con sus fotos e historial? No se puede deshacer.`)) return;
    await api(`/api/incidents/${id}`, { method: 'DELETE' }).catch(alertErr);
    closeModal();
    loadList();
  };
}

/* ---------- Urbanizaciones ---------- */
const validAdminEmail = (email) => !email ||
  /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
async function showCommunities() {
  await loadCommunities();
  openModal(`
    <h2>Urbanizaciones</h2>
    <p class="meta">Nova Cleaner da servicio a estas urbanizaciones. Las de
    NovaTerra llegan solas cuando un vecino registra una incidencia allí.
    Puedes crear urbanizaciones nuevas; las de ejemplo se pueden renombrar
    o desactivar cuando quieras. En cada una puedes guardar el e-mail de
    contacto de su administrador: a esa dirección se manda la ficha de
    una incidencia finalizada con el botón «Enviar al administrador»,
    con copia oculta al remitente.</p>
    <div class="community-list">
      ${communities.map((c) => `
        <div class="community-row">
          <div>
            <strong>${esc(c.name)}</strong>
            ${c.is_example ? '<span class="badge ejemplo">ejemplo</span>' : ''}
            ${c.active ? '' : '<span class="badge inactiva">desactivada</span>'}
            <div class="meta">${c.incident_count} incidencia(s)</div>
            ${c.admin_email ? `<div class="meta">✉️ <a href="mailto:${esc(c.admin_email)}">${esc(c.admin_email)}</a></div>` : ''}
          </div>
          ${c.id === 'sin-asignar' ? '' : `<div class="community-actions">
            <button class="btn" type="button" data-edit-community="${esc(c.id)}">Editar</button>
            ${c.locked ? '' : `<button class="btn" type="button" data-toggle-community="${esc(c.id)}">
              ${c.active ? 'Desactivar' : 'Activar'}</button>`}
          </div>`}
        </div>`).join('')}
    </div>
    <h3>Nueva urbanización</h3>
    <form id="communityForm" novalidate>
      <label>Nombre
        <input name="name" required maxlength="80" placeholder="Ej.: Residencial Las Palmeras">
      </label>
      <label>E-mail de contacto del administrador (opcional)
        <input name="admin_email" type="email" inputmode="email" maxlength="120"
          placeholder="Ej.: administrador@ejemplo.es">
      </label>
      <p class="error hidden" id="communityError"></p>
      <div class="actions"><button class="btn primary" type="submit">Crear urbanización</button></div>
    </form>`);
  $('#communityForm').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const name = String(fd.get('name') || '').trim();
    const adminEmail = String(fd.get('admin_email') || '').trim();
    const showError = (msg) => {
      const el = $('#communityError');
      el.textContent = msg;
      el.classList.remove('hidden');
    };
    if (name.length < 2) return showError('Pon el nombre de la urbanización');
    if (!validAdminEmail(adminEmail)) {
      return showError('Ese e-mail no parece válido. Revísalo o déjalo vacío.');
    }
    try {
      await api('/api/communities', {
        method: 'POST', body: { name, admin_email: adminEmail },
      });
      await loadList();
      showCommunities();
    } catch (err) { showError(err.message); }
  };
  document.querySelectorAll('[data-edit-community]').forEach((b) => {
    b.onclick = () => {
      const c = communities.find((x) => x.id === b.dataset.editCommunity);
      if (c) editCommunity(c);
    };
  });
  document.querySelectorAll('[data-toggle-community]').forEach((b) => {
    b.onclick = async () => {
      const c = communities.find((x) => x.id === b.dataset.toggleCommunity);
      try {
        await api(`/api/communities/${c.id}`, { method: 'PUT', body: { active: !c.active } });
        await loadList();
        showCommunities();
      } catch (err) { alertErr(err); }
    };
  });
}
function editCommunity(c) {
  openModal(`
    <h2>Editar urbanización</h2>
    <form id="editCommunityForm" novalidate>
      <label>Nombre
        <input name="name" required maxlength="80" value="${esc(c.name)}"
          ${c.locked ? 'disabled' : ''}>
      </label>
      ${c.locked ? '<p class="meta">Esta urbanización no se puede renombrar, pero sí puedes poner el e-mail de su administrador.</p>' : ''}
      <label>E-mail de contacto del administrador (opcional)
        <input name="admin_email" type="email" inputmode="email" maxlength="120"
          placeholder="Ej.: administrador@ejemplo.es" value="${esc(c.admin_email || '')}">
      </label>
      <p class="error hidden" id="editCommunityError"></p>
      <div class="actions">
        <button class="btn" type="button" id="cancelEditCommunity">Cancelar</button>
        <button class="btn primary" type="submit">Guardar</button>
      </div>
    </form>`);
  $('#cancelEditCommunity').onclick = () => showCommunities().catch(alertErr);
  $('#editCommunityForm').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const adminEmail = String(fd.get('admin_email') || '').trim();
    const showError = (msg) => {
      const el = $('#editCommunityError');
      el.textContent = msg;
      el.classList.remove('hidden');
    };
    if (!validAdminEmail(adminEmail)) {
      return showError('Ese e-mail no parece válido. Revísalo o déjalo vacío.');
    }
    const body = { admin_email: adminEmail };
    if (!c.locked) {
      const name = String(fd.get('name') || '').trim();
      if (name.length < 2) return showError('Pon el nombre de la urbanización');
      body.name = name;
    }
    try {
      await api(`/api/communities/${c.id}`, { method: 'PUT', body });
      await loadList();
      showCommunities();
    } catch (err) { showError(err.message); }
  };
}
$('#communitiesBtn').onclick = () => showCommunities().catch(alertErr);

/* ---------- Ajustes ---------- */
$('#settingsBtn').onclick = () => {
  const isAdmin = me.role === 'administrador';
  openModal(`
    <h2>Ajustes</h2>
    <p class="meta">Has entrado como <strong>${esc(me.username)}</strong> (${esc(me.role)}).</p>
    <h3>Cambiar mi contraseña</h3>
    <form id="passForm">
      <label>Contraseña actual <input name="current" type="password" required autocomplete="current-password"></label>
      <label>Nueva contraseña <input name="next" type="password" required minlength="6" autocomplete="new-password"></label>
      <p class="error hidden" id="passError"></p>
      <p class="hidden" id="passOk">✅ Contraseña cambiada.</p>
      <div class="actions"><button class="btn primary" type="submit">Cambiar contraseña</button></div>
    </form>
    ${isAdmin ? `
    <h3>Restablecer la contraseña de Juanan</h3>
    <form id="resetForm">
      <label>Nueva contraseña para juanan
        <input name="next" type="password" required minlength="6" autocomplete="new-password"></label>
      <p class="error hidden" id="resetError"></p>
      <p class="hidden" id="resetOk">✅ Contraseña de Juanan restablecida. Tendrá que entrar de nuevo.</p>
      <div class="actions"><button class="btn" type="submit">Restablecer</button></div>
    </form>` : ''}
    <p class="settings-version">Versión ${esc(APP_VERSION)}</p>`);
  $('#passForm').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('/api/change-password', { method: 'POST', body: {
        currentPassword: fd.get('current'), newPassword: fd.get('next') } });
      $('#passOk').classList.remove('hidden');
      $('#passError').classList.add('hidden');
      e.target.reset();
    } catch (err) {
      $('#passError').textContent = err.message;
      $('#passError').classList.remove('hidden');
    }
  };
  const resetForm = $('#resetForm');
  if (resetForm) resetForm.onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('/api/reset-password', { method: 'POST', body: {
        username: 'juanan', newPassword: fd.get('next') } });
      $('#resetOk').classList.remove('hidden');
      $('#resetError').classList.add('hidden');
      e.target.reset();
    } catch (err) {
      $('#resetError').textContent = err.message;
      $('#resetError').classList.remove('hidden');
    }
  };
};

boot();

/* Icono en pantalla de inicio: el service worker es mínimo y no
   cachea nada (ver sw.js); solo hace la app instalable en Android.
   En iOS basta con «Añadir a pantalla de inicio» desde Safari. */
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
