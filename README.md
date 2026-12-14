# Gestión de incidencias de Nova Cleaner

Aplicación web para registrar y seguir incidencias de mantenimiento entre
dos personas: **Diego (administrador)** y **Juanan (usuario)**.

- Login con usuario y contraseña y roles administrador/usuario.
- Crear incidencias con foto (cámara o galería del móvil), ubicación escrita
  a mano, prioridad y hora automática.
- Lista con buscador y filtro por estado: pendiente → iniciada → finalizada.
- Editar, notas de seguimiento, fotos adicionales e historial completo.
- Eliminar y reabrir finalizadas: solo el administrador.
- Logo de Nova Cleaner en el login y en la cabecera.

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

## Variables de entorno

| Variable | Para qué |
|---|---|
| `DATABASE_URL` | Cadena de conexión Postgres de Neon. Sin ella, SQLite local. |
| `PORT` | Puerto del servidor (Render lo pone solo). |
| `ADMIN_PASSWORD` / `JUANAN_PASSWORD` | Opcionales: contraseñas iniciales solo la primera vez que arranca. Después se cambian en Ajustes. |

Ningún secreto va en el código: `DATABASE_URL` se pega solo en el panel de
Render.

## Estructura

- `server.js` — servidor y API (Node, única dependencia: `pg`).
- `public/` — interfaz web (HTML/CSS/JS) y `logo.jpg` de Nova Cleaner.
- `render.yaml` — configuración de despliegue en Render.
- `test.mjs` — prueba automática de login, CRUD, estados, permisos y
  persistencia tras reiniciar.
