# Gestión de incidencias de Nova Cleaner

Aplicación web para registrar y seguir incidencias de mantenimiento entre
dos personas: **Diego (administrador)** y **Juanan (usuario)**.

- Login con usuario y contraseña y roles administrador/usuario.
- **Urbanizaciones** (v1.3): cada incidencia pertenece a una (NovaTerra y
  dos de ejemplo al principio; Juanan y el administrador pueden crear
  nuevas, renombrar y desactivar las de ejemplo). Cada urbanización puede
  guardar el e-mail de contacto de su administrador (opcional, v1.3.3;
  también NovaTerra). Al finalizar una incidencia se habilita en su
  ventana el botón **«Enviar al administrador»** (v1.3.4), que manda la
  ficha por correo a ese e-mail, con copia oculta al remitente
  (v1.3.5), si el envío está configurado (ver «Correo al
  administrador»); nada se envía solo. En la ventana de la incidencia
  se indica la **descripción de la resolución** y una foto **anterior**
  y otra **posterior** a la reparación (v1.3.6), que viajan en esa
  ficha; como las notas, no viajan a NovaTerra. La foto adjunta al
  registrar la incidencia —también la que trae el vecino desde
  NovaTerra— queda directamente como la **anterior** a la reparación,
  sin duplicarla en seguimiento; subir otra en ese hueco la sustituye
  (v1.3.8). Lista con filtro por
  urbanización y selector al crear. Las incidencias anteriores a v1.3
  quedan en «Sin asignar» y se pueden mover editándolas.
- Crear incidencias con foto (cámara o galería del móvil), ubicación escrita
  a mano, prioridad y hora automática.
- Lista con buscador y filtro por estado: pendiente → iniciada → finalizada.
- Editar, notas de seguimiento, fotos adicionales e historial completo.
- Eliminar y reabrir finalizadas: solo el administrador.
- Logo de Nova Cleaner en el login y en la cabecera.
- **Integración con NovaTerra** (v1.3): lo que un vecino registra en la
  app de NovaTerra aparece aquí en su urbanización; el estado que se
  ponga aquí se refleja allí. Las notas de aquí son personales y no se
  ven en NovaTerra; lo dado de alta aquí se queda solo aquí.

## Dónde se aloja (gratis) y por qué

**Render (plan gratuito) para la aplicación + Neon (plan gratuito) para la
base de datos PostgreSQL.**

- La base de datos gratuita de Render caduca a los 30 días y su disco se
  borra cada vez que el servicio duerme o se reinicia. Por eso **no** se usa:
  las incidencias y las fotos viven en Neon, que no caduca, y sobreviven
  aunque Render duerma o se redespliegue.
- Las fotos se comprimen en el móvil antes de subirlas (máx. 1280 px) y se
  guardan dentro de la base de datos. Con 1 GB gratuito caben del orden de
  miles de fotos de incidencias.
- Cloudflare también sería posible, pero exige más piezas (Workers + D1/R2)
  y más configuración. Render + Neon es lo más sencillo de mantener para
  dos usuarios.

### Límites del plan gratuito (revisar al publicar, cambian con el tiempo)

- **Render:** el servicio se duerme tras 15 minutos sin visitas; la primera
  visita después tarda alrededor de 1 minuto en despertar. 750 horas de
  instancia al mes (de sobra para un solo servicio), 512 MB de memoria y
  unos 5 GB de tráfico al mes. Si se superaran las horas o el tráfico,
  Render suspendería el servicio hasta el mes siguiente (los datos seguirían
  a salvo en Neon).
- **Neon:** 1 GB de base de datos por proyecto, 100 horas de cómputo al mes
  y 5 GB de salida de datos al mes. Para dos usuarios sobra; si algún día se
  llenara de fotos antiguas, se archivan/borran finalizadas viejas o se pasa
  a un plan de pago.

## Publicarla: pasos para Diego (una sola vez, ~15 minutos)

No hace falta tarjeta en ninguno de los tres sitios para el plan gratuito.

### 1. Subir el código a GitHub

1. Entra en <https://github.com> y crea una cuenta si no tienes.
2. Pulsa **New repository**, nombre `nova-cleaner-incidencias`, márcalo
   **Private** y créalo.
3. En el repositorio vacío, pulsa **uploading an existing file** y arrastra
   **el contenido** de esta carpeta (no la carpeta en sí): `server.js`,
   `package.json`, `package-lock.json`, `render.yaml`, `README.md`,
   `.gitignore`, `.env.example`, `test.mjs` y la carpeta `public`.
   No subas `node_modules` ni `data` si los tuvieras.
4. Pulsa **Commit changes**.

### 2. Crear la base de datos en Neon

1. Entra en <https://neon.com> y regístrate (puedes usar tu cuenta de GitHub).
2. Crea un proyecto nuevo, región Europa (Frankfurt) si te deja elegir.
3. En el panel del proyecto copia la **cadena de conexión**
   (empieza por `postgresql://…` y termina en `?sslmode=require`).
   Guárdala un momento: es como la contraseña de la base de datos,
   no la compartas ni la subas a GitHub.

### 3. Publicar la aplicación en Render

1. Entra en <https://render.com> y regístrate **con tu cuenta de GitHub**.
2. Pulsa **New + → Blueprint**, elige el repositorio
   `nova-cleaner-incidencias`. Render leerá `render.yaml` y creará el
   servicio web gratuito.
3. Cuando te pida la variable **`DATABASE_URL`**, pega la cadena de
   conexión de Neon del paso anterior.
4. Pulsa **Apply / Deploy** y espera unos minutos a que termine.
5. Render te dará una dirección tipo
   `https://nova-cleaner-incidencias.onrender.com`. Esa es la app.
   La primera visita puede tardar ~1 minuto (el servicio estaba dormido).

Si Render no ofreciera Blueprint, la alternativa manual es
**New + → Web Service**, conectar el mismo repositorio, runtime **Node**,
plan **Free**, Build Command `npm install`, Start Command `npm start`, y en
**Environment** añadir `DATABASE_URL` (la de Neon) y `NODE_VERSION` = `22`.

### 4. Primer acceso y contraseñas (importante)

- Diego entra con usuario **`admin`** y contraseña **`admin`**.
- Juanan entra con usuario **`juanan`** y contraseña **`juanan`**.
- **Cambiad las dos contraseñas nada más entrar**, en **Ajustes → Cambiar mi
  contraseña**: la dirección de la app es pública y esas claves iniciales
  son fáciles de adivinar. Diego, como administrador, también puede
  restablecer la de Juanan desde Ajustes si la olvida.
- Pásale a Juanan la dirección de Render y su usuario; desde su móvil podrá
  ver y crear incidencias compartidas contigo. Puede añadir la página a la
  pantalla de inicio del móvil para abrirla como una app.

## Probarla en local (sin cuentas)

Requiere Node.js 22 o superior.

```bash
npm install
npm start          # http://localhost:3000  (SQLite local en data/local.db)
npm test           # prueba automática completa
```

Sin `DATABASE_URL`, usa una base de datos SQLite local para probar.
Con `DATABASE_URL` (Postgres de Neon), usa esa, igual que en Render.

## Versión de la aplicación

La versión se ve en la pantalla de inicio (debajo del botón **Entrar**,
por ejemplo «Versión 1.1») y también al final de **Ajustes**. Así, si algo
falla, Diego y Juanan pueden decir qué versión está viendo cada uno.

La versión se define en **un solo sitio**: el campo `"version"` de
`package.json`. El servidor la lee de ahí y la pinta en la pantalla de
inicio; no hay que tocar ningún otro archivo. Un `1.1.0` se muestra como
«Versión 1.1» y un `1.1.1` como «Versión 1.1.1».

**Al preparar cada subida nueva:** subir ese número antes de subir el
código a GitHub (un arreglo pequeño: `1.1.0` → `1.1.1`; una mejora:
`1.1.0` → `1.2.0`). Al abrir la app tras publicarse debe verse el número
nuevo; si se sigue viendo el antiguo, la subida aún no ha llegado o el
móvil está enseñando una copia vieja (cerrar la pestaña/app y volver a
abrir).

## Copia de seguridad y cómo echar para atrás una subida

No hace falta guardar copias a mano del código: **cada subida a GitHub
queda guardada para siempre** en el historial del repositorio
(`didacx-bit/Nova-Cleaner-`), como una foto de cómo estaba la app en ese
momento. Echar para atrás es volver a una de esas fotos; Render detecta
el cambio y republica la app solo, en unos minutos.

Para que cada versión sea fácil de encontrar, conviene **etiquetar cada
subida** con su número (por ejemplo `v1.1`): en GitHub, **Releases →
Draft a new release → Choose a tag**, escribir `v1.1`, título «Versión
1.1» y **Publish release**. La etiqueta queda pegada a esa foto del
código. (La versión anterior a mostrar el número en pantalla es la 1.0.)

### Si una subida sale mal

1. **Lo más rápido:** decirle a Jarvis «echa para atrás la última subida
   de Nova Cleaner». Jarvis vuelve en GitHub a la foto anterior (la
   etiqueta `v1.0`, `v1.1`… que corresponda) y Render republica esa
   versión. Al abrir la app, el número de la pantalla de inicio debe
   volver a ser el de la versión anterior: esa es la señal de que el
   retroceso ha llegado.
2. **A mano en GitHub:** en el repositorio, **Commits**, abrir la subida
   mala y usar **Revert** (o pedir a Jarvis que lo haga), lo que crea una
   subida nueva que deshace la anterior sin borrar el historial.
3. **A mano en Render:** en el servicio, **Deploys**, se puede volver a
   desplegar una publicación anterior si Render ofrece esa opción. Ojo:
   esto solo cambia lo publicado en ese momento; la siguiente subida a
   GitHub volvería a poner el código nuevo, así que el arreglo de fondo
   es siempre el paso 1 o el 2.

### ¿Se pierden las incidencias al echar para atrás?

**No, en condiciones normales.** Las incidencias, las fotos, los usuarios
y las contraseñas viven en la base de datos de **Neon**, separada del
código. Volver a una versión anterior del código no toca Neon: todo sigue
ahí, y lo creado mientras la versión mala estuvo publicada también se
conserva.

El único matiz: si una versión nueva **cambia la estructura de la base de
datos** (añade o quita columnas/tablas de forma incompatible), la versión
anterior podría no entender los datos nuevos. Por eso, antes de una
subida que toque la base de datos, conviene hacer antes una copia en Neon
(una rama/copia del proyecto desde su panel) y probarla en local. Los
cambios normales de pantallas, textos o botones no tienen este problema.

## Integración con NovaTerra (v1.3; peticiones fuera desde v1.3.1)

Nova Cleaner da servicio a varias urbanizaciones y NovaTerra es una
de ellas. Cuando un vecino registra una **incidencia** en la app de
NovaTerra, aparece aquí dentro de la urbanización **NovaTerra** (con
foto y autor: nombre + vivienda). También llegan su edición,
eliminación, fotos y notas. El **estado** que Juanan o Diego pongan
aquí se refleja en NovaTerra (vecino y presidente lo ven). Las
**peticiones** de los vecinos **no llegan aquí** (decisión de Diego,
2026-12-17): van al presidente y al administrador de la comunidad.

Lo que **no** viaja: las notas y fotos de seguimiento de Nova Cleaner
son personales de Juanan y no se ven en NovaTerra, y las incidencias
dadas de alta aquí se quedan solo aquí, aunque se elija la
urbanización NovaTerra.

Si el vecino elimina su incidencia en NovaTerra: si la copia sigue
pendiente aquí, se elimina también; si ya está iniciada o finalizada,
se conserva desvinculada como historial de trabajo. Si el
administrador elimina aquí la copia, en NovaTerra no se elimina nada
y la copia no resucita aunque el vecino edite después.

Mecanismo: API interna entre los dos servicios con un **secreto
compartido** y cola de reintentos en cada app. Si NovaTerra duerme
(Render Free) o falla, el aviso de estado se reintenta solo; a Juanan
no se le bloquea nada. Orden recomendado al publicar: primero Nova
Cleaner v1.3 con sus variables, después NovaTerra v1.8 con las suyas
(v1.3.1/v1.8.1 no necesitan variables nuevas).

Variables a poner en Render (las pega Diego en el panel, nunca en el
código ni en el chat):

| Servicio Render | Variable | Valor |
|---|---|---|
| Nova Cleaner | `SYNC_SECRET` | Secreto compartido (largo, 24+ caracteres) |
| Nova Cleaner | `NOVATERRA_URL` | `https://comunidad-novaterra.onrender.com` |
| `comunidad-novaterra` | `SYNC_SECRET` | **El mismo** secreto |
| `comunidad-novaterra` | `NOVA_CLEANER_URL` | `https://nova-cleaner.onrender.com` |

Sin las variables, cada app funciona igual sin sincronizar y los
avisos quedan en cola; al ponerlas, la cola acumulada se envía.
`/healthz` devuelve `sync: true/false` en ambas apps.

## Correo al administrador (v1.3.4, copia oculta v1.3.5, resolución v1.3.6, diagnóstico v1.3.7, asunto único v1.3.8)

En la ventana de una incidencia, al pasarla a **finalizada** se habilita
el botón **«Enviar al administrador»**. Al pulsarlo se manda la ficha
(título, urbanización, ubicación, descripción, prioridad, fechas,
quién la registró/finalizó y la **descripción de la resolución**, con
hasta 3 fotos adjuntas: primero la **anterior** y la **posterior** a la
reparación, con su nombre, si se han subido en la sección «Resolución»
de la ventana) al e-mail de
contacto guardado en su urbanización, con **copia oculta (bcc) al
propio remitente** (`EMAIL_FROM`): el administrador no ve que va
copia. Si el e-mail del administrador es el propio remitente, no se
duplica. Si Brevo rechazara el correo con la copia, se reintenta una
vez sin ella y la ventana avisa de que la copia falló, sin perder el
envío principal. El resultado se enseña en la ventana y queda en el
historial: si Brevo acepta, con su identificador de mensaje (para buscarlo
en Brevo → Transaccional); si rechaza (cuenta aún en revisión, IP no
autorizada…), con el código y mensaje que devuelva Brevo (v1.3.7). El
asunto lleva al final la fecha y hora de envío con segundos
(«[Nova Cleaner] Incidencia finalizada: <título> (<urbanización>) ·
19/12/2026, 11:53:50»): sin eso, Gmail y Outlook agrupaban en un mismo
hilo las fichas con el mismo asunto —al reenviar una, o dos con el mismo
título y urbanización— en vez de llegar como correos independientes
(v1.3.8). Y la ventana de la incidencia enseña de forma permanente
«✅ Ficha enviada por correo a <destino> el <fecha y hora> por <quién>»
—también al salir y volver a entrar, leído del historial, así vale para
fichas enviadas antes de esta versión; al reenviar se actualiza a la
última vez y el botón pasa a «Volver a enviar al administrador»—.
Si la urbanización no tiene e-mail, el botón queda
deshabilitado con el motivo. Nada se envía automáticamente al
finalizar.

El envío va por la API de **Brevo** (plan gratuito: 300 correos/día, de
sobra para este volumen; sin dependencias nuevas). Para activarlo, Diego
crea la cuenta gratuita en brevo.com, verifica el remitente (Configuración
→ Remitentes, Dominios, IP → Remitentes → Añadir un remitente; llega un
código de 6 dígitos a esa dirección) y genera una clave API (Configuración
→ SMTP y API → Claves API). Después pega en Render, en el servicio de
Nova Cleaner, estas variables (nunca en el código ni en el chat):

| Variable | Valor |
|---|---|
| `BREVO_API_KEY` | La clave API de Brevo |
| `EMAIL_FROM` | El remitente verificado en Brevo |
| `EMAIL_FROM_NAME` | Opcional: nombre visible (por defecto, «Nova Cleaner») |

Sin esas variables la app funciona igual: finalizar no se bloquea y el
botón avisa de que el envío no está configurado. `/healthz` devuelve
`email: true/false`. Aviso de entregabilidad: Brevo recomienda enviar
desde un dominio propio autenticado (DKIM/DMARC); con un remitente de un
servicio gratuito (Gmail, Hotmail…) verificado solo con el código, algún
correo puede acabar en spam o ser rechazado. Si pasa, la solución es
autenticar un dominio propio en Brevo.

## Variables de entorno

| Variable | Para qué |
|---|---|
| `DATABASE_URL` | Cadena de conexión Postgres de Neon. Sin ella, SQLite local. |
| `PORT` | Puerto del servidor (Render lo pone solo). |
| `ADMIN_PASSWORD` / `JUANAN_PASSWORD` | Opcionales: contraseñas iniciales solo la primera vez que arranca. Después se cambian en Ajustes. |
| `SYNC_SECRET` | Secreto compartido con NovaTerra (el mismo en los dos servicios). Sin él no hay sincronización. |
| `NOVATERRA_URL` | Dirección de NovaTerra, `https://comunidad-novaterra.onrender.com`. |
| `BREVO_API_KEY` | Clave API de Brevo para el botón «Enviar al administrador». Sin ella no se envía correo. |
| `EMAIL_FROM` | Remitente verificado en Brevo. |
| `EMAIL_FROM_NAME` | Opcional: nombre visible del remitente. |

Ningún secreto va en el código: `DATABASE_URL`, `SYNC_SECRET` y
`BREVO_API_KEY` se pegan
solo en el panel de Render.

## Estructura

- `server.js` — servidor y API (Node, única dependencia: `pg`).
- `public/` — interfaz web (HTML/CSS/JS) y `logo.jpg` de Nova Cleaner.
- `render.yaml` — configuración de despliegue en Render.
- `test.mjs` — prueba automática de login, CRUD, estados, permisos y
  persistencia tras reiniciar.
