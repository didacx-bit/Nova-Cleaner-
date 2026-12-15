'use strict';
/* Inputs de foto: solo accept="image/*", sin forzar la cámara.
   Forzándola, iOS no ofrece la Fototeca; sin forzar, Safari ofrece
   «Fototeca», «Hacer foto» y «Seleccionar archivo». */
const $ = (s) => document.querySelector(s);
const APP_VERSION = document.body.dataset.appVersion || '';
let me = null;
let incidents = [];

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
  loadList();
}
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
  const data = await api(`/api/incidents?q=${q}&status=${status}`);
  incidents = data.incidents;
  const all = status || q ? null : incidents;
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
        ? `<img src="/api/photos/${i.cover_photo_id}" alt="Foto de la incidencia">`
        : '<div class="no-photo">🧹</div>'}
      <div>
        <h3>${esc(i.title)}</h3>
        <span class="badge ${i.status}">${esc(i.status)}</span>
        <span class="badge prioridad-${i.priority}">prioridad ${esc(i.priority)}</span>
        <div class="meta">📍 ${esc(i.location)}<br>
        🕒 ${fmtDate(i.created_at)} · registrada por ${esc(i.created_by)}</div>
      </div>
    </button>`).join('');
  document.querySelectorAll('.card').forEach((c) => { c.onclick = () => showDetail(c.dataset.id); });
}
$('#search').addEventListener('input', () => loadList().catch(alertErr));
$('#statusFilter').addEventListener('change', () => loadList().catch(alertErr));
function alertErr(err) { alert(err.message); }

/* ---------- Crear / editar ---------- */
function incidentForm(i = null) {
  openModal(`
    <h2>${i ? 'Editar incidencia' : 'Nueva incidencia'}</h2>
    <form id="incForm">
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
          ${['baja', 'media', 'alta'].map((p) =>
            `<option ${i?.priority === p ? 'selected' : ''}>${p}</option>`).join('')}
        </select>
      </label>
      <label>Descripción
        <textarea name="description" maxlength="2000"
          placeholder="Qué pasa, desde cuándo…">${esc(i?.description || '')}</textarea>
      </label>
      ${i ? '' : `<label>Foto del desperfecto
        <input name="photo" type="file" accept="image/*">
      </label><img id="photoPreview" class="photo-preview hidden" alt="Vista previa">`}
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
      photoDataUrl,
    };
    try {
      if (i) await api(`/api/incidents/${i.id}`, { method: 'PUT', body: payload });
      else await api('/api/incidents', { method: 'POST', body: payload });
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
async function showDetail(id) {
  const { incident: i, photos, events } = await api(`/api/incidents/${id}`);
  const isAdmin = me.role === 'administrador';
  const canEdit = isAdmin || i.created_by === me.username;
  openModal(`
    <h2>${esc(i.title)}</h2>
    <span class="badge ${i.status}">${esc(i.status)}</span>
    <span class="badge prioridad-${i.priority}">prioridad ${esc(i.priority)}</span>
    <p class="meta">📍 ${esc(i.location)}<br>
    🕒 Registrada el ${fmtDate(i.created_at)} por ${esc(i.created_by)}<br>
    Última actualización: ${fmtDate(i.updated_at)}</p>
    ${i.description ? `<p>${esc(i.description)}</p>` : ''}

    <h3>Cambiar estado</h3>
    <div class="status-row">
      ${['pendiente', 'iniciada', 'finalizada'].map((s) => `
        <button class="btn ${i.status === s ? 'active primary' : ''}" data-status="${s}"
          ${i.status === s ? 'disabled' : ''} type="button">${s}</button>`).join('')}
    </div>

    <h3>Fotos</h3>
    <div class="photos">
      ${photos.map((p) => `
        <figure>
          <img src="/api/photos/${p.id}" alt="Foto de seguimiento">
          ${(isAdmin || p.uploaded_by === me.username)
            ? `<button class="del" data-del-photo="${p.id}" type="button" title="Eliminar foto">✕</button>` : ''}
          <figcaption>${esc(p.uploaded_by)} · ${fmtDate(p.created_at)}</figcaption>
        </figure>`).join('') || '<p class="meta">Sin fotos todavía.</p>'}
    </div>
    <label>Añadir foto de seguimiento
      <input id="addPhoto" type="file" accept="image/*">
    </label>

    <h3>Nota de seguimiento</h3>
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
