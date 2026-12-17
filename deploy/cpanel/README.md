# Despliegue en cPanel (Passenger)

Estos archivos viven en la raíz de la app en el servidor
(`~/sistema.distribuidorastumpfs.com.py`), junto a `dist/`, `prisma/` y
`public-app/`:

- `app.cjs` — archivo de inicio que usa Passenger (`PassengerStartupFile`).
- `package.json` — dependencias de producción que se instalan en el nodevenv.

El frontend compilado va en `public-app/` y lo sirve el propio backend
(`@fastify/static`, ver `buildApp()` en `src/server.ts`).

## Pasos de un deploy

1. Backup: `prisma/distribuidora.db` y `public-app/` en `~/deploy-backups`.
2. Subir `dist/` (salida de `npm run build`), `prisma/schema.prisma` y, si
   cambió, este `package.json`.
3. Si cambiaron dependencias o el schema: `npm install` dentro del nodevenv
   (corre `prisma generate`).
4. Reiniciar: `touch tmp/restart.txt`.

## Login

- Las tablas `User` y `Session` se crean solas al arrancar.
- Crear el primer administrador: `npm run user:create -- --rol admin`.
- Resetear una contraseña: `npm run user:create -- --usuario <usuario> --reset`.
- Variables en `.env`: no definir `AUTH_ENABLED=false` ni
  `AUTH_SETUP_ENABLED=true` en el servidor. `COOKIE_SECURE` queda en `true`
  (el sitio es HTTPS).
- El basic auth de cPanel ("Password Protected Directories") se quitó el
  2026-12-17: el acceso lo controla el login de la app. Si se vuelve a
  activar, tener en cuenta que LiteSpeed agrega `WWW-Authenticate: Basic` a
  todas las respuestas; por eso la app nunca responde 401 (el navegador
  volvería a pedir el usuario del basic auth) y la web usa cookie, no
  `Authorization: Bearer`.
- Backup del `.htaccess` con basic auth: `~/deploy-backups/htaccess-20261217-181441`.
