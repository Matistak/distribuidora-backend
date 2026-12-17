import "dotenv/config";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { bootstrap } from "./bootstrap.js";
bootstrap();

import Fastify from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { PrismaClient } from "@prisma/client";
import { uploadRoutes } from "./routes/uploads.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { ventasRoutes } from "./routes/ventas.js";
import { vendedoresRoutes } from "./routes/vendedores.js";
import { filtrosRoutes } from "./routes/filtros.js";
import { clientesRoutes } from "./routes/clientes.js";
import { chatRoutes } from "./routes/chat.js";
import { authRoutes } from "./routes/auth.js";
import { usuariosRoutes } from "./routes/usuarios.js";
import { registerAuth } from "./auth/plugin.js";
import { ensureAuthSchema } from "./auth/schema.js";
import { limpiarVencidas } from "./auth/sessions.js";
import { allowedOrigins, authEnabled, trustProxy } from "./auth/config.js";
import { configureSqlite } from "./services/sqlitePerformance.js";
import { runWeeklyBackup } from "./backups.js";
import { diagnosticarOrigen } from "./services/ventasSource.js";

export const prisma = new PrismaClient();

async function ensureImportSchema() {
  try {
    await prisma.$queryRaw`SELECT "filasErrores" FROM "Carga" LIMIT 1`;
  } catch {
    // Actualiza instalaciones existentes que fueron creadas antes del contador de errores.
    await prisma.$executeRawUnsafe(
      'ALTER TABLE "Carga" ADD COLUMN "filasErrores" INTEGER NOT NULL DEFAULT 0',
    );
  }

  // Prisma guarda los DateTime de SQLite como epoch en milisegundos. Convertimos
  // esos valores heredados al texto ISO-8601 completo que usa el importador
  // (YYYY-MM-DDTHH:MM:SS.sssZ), conservando hora, minuto, segundo y ms.
  await prisma.$executeRaw`
    UPDATE "Venta"
    SET "fecha" = strftime('%Y-%m-%dT%H:%M:%f', CAST("fecha" AS INTEGER) / 1000.0, 'unixepoch')
                  || 'Z'
    WHERE typeof("fecha") IN ('integer', 'real')
       OR (
         typeof("fecha") = 'text'
         AND trim("fecha") NOT GLOB '*[^0-9]*'
         AND length(trim("fecha")) >= 12
       )
  `;
}

/**
 * Etapa 8: alinea el schema en bases existentes. Las instalaciones creadas
 * antes de la Fase 4 no tienen la tabla `ChatConversation`; crearla no
 * destruye datos (es una tabla nueva). Con esto las actualizaciones no
 * pierden el historial de conversaciones.
 */
async function ensureChatSchema() {
  try {
    await prisma.$queryRaw`SELECT "codexThreadId" FROM "ChatConversation" LIMIT 1`;
  } catch {
    await prisma.$executeRawUnsafe(`
      CREATE TABLE IF NOT EXISTS "ChatConversation" (
        "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
        "codexThreadId" TEXT NOT NULL,
        "title" TEXT NOT NULL,
        "selectedModel" TEXT NOT NULL,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS "ChatConversation_codexThreadId_key"
        ON "ChatConversation"("codexThreadId");
    `);
    console.log("Tabla ChatConversation creada en una base existente.");
  }
}

const PUBLIC_ERROR_MESSAGES: Record<number, string> = {
  400: "Solicitud inválida",
  401: "No autorizado",
  403: "Acceso denegado",
  404: "Recurso no encontrado",
  409: "Conflicto al procesar la solicitud",
  413: "El archivo excede el tamaño máximo permitido",
  422: "Los datos enviados no son válidos",
  429: "Demasiadas solicitudes",
};

export async function buildApp() {
  const app = Fastify({
    logger: {
      // Nunca se loguean credenciales ni la cookie de sesion.
      redact: ["req.headers.authorization", "req.headers.cookie", 'res.headers["set-cookie"]'],
    },
    // Detras de Passenger/cPanel la IP real llega en X-Forwarded-For.
    trustProxy: trustProxy(),
  });

  await configureSqlite(prisma);
  await ensureImportSchema();
  await ensureChatSchema();
  await ensureAuthSchema(prisma);

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
        fontSrc: ["'self'", "data:", "https://fonts.gstatic.com"],
        imgSrc: ["'self'", "data:", "blob:"],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
      },
    },
    // La app de escritorio consume la API desde otro origen; CORS decide quien puede leerla.
    crossOriginResourcePolicy: { policy: "cross-origin" },
    referrerPolicy: { policy: "no-referrer" },
  });

  await app.register(cookie);
  await app.register(rateLimit, {
    global: false,
    keyGenerator: (req) => req.ip ?? "desconocida",
    errorResponseBuilder: () => ({
      statusCode: 429,
      error: "Demasiados intentos. Probá de nuevo en un minuto.",
    }),
  });

  // Sin "*": solo la app de escritorio y Vite en desarrollo. En el servidor el
  // front se sirve desde el mismo dominio, asi que no necesita CORS.
  await app.register(cors, {
    origin: allowedOrigins(),
    credentials: false,
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  });

  registerAuth(app, prisma);

  await app.register(multipart, {
    limits: { fileSize: 50 * 1024 * 1024 },
  });

  app.setErrorHandler((error, _req, reply) => {
    const err = error as Error & { statusCode?: number };
    app.log.error(err);

    const statusCode =
      typeof err.statusCode === "number" &&
      err.statusCode >= 400 &&
      err.statusCode < 600
        ? err.statusCode
        : 500;
    const message =
      statusCode >= 500
        ? "Error interno del servidor"
        : (PUBLIC_ERROR_MESSAGES[statusCode] ?? "Solicitud inválida");

    reply.status(statusCode).send({ error: message });
  });

  // Despliegue web (cPanel): sirve el frontend compilado desde ./public-app
  // (o WEB_ROOT). En escritorio y en desarrollo esa carpeta no existe y el
  // backend solo expone la API.
  const webRoot = process.env["WEB_ROOT"] || join(dirname(import.meta.dirname), "public-app");
  const hasWeb = existsSync(join(webRoot, "index.html"));
  if (hasWeb) {
    await app.register(fastifyStatic, { root: webRoot, wildcard: false });
  }

  app.setNotFoundHandler((req, reply) => {
    const path = req.url.split("?")[0] ?? "";
    // Rutas del SPA (/ventas, /login, ...) devuelven index.html.
    if (hasWeb && req.method === "GET" && !path.startsWith("/api/") && path !== "/health") {
      return reply.type("text/html").sendFile("index.html");
    }
    return reply.status(404).send({ error: "Recurso no encontrado" });
  });

  await app.register(authRoutes);
  await app.register(usuariosRoutes);
  await app.register(uploadRoutes);
  await app.register(dashboardRoutes);
  await app.register(ventasRoutes);
  await app.register(vendedoresRoutes);
  await app.register(filtrosRoutes);
  await app.register(clientesRoutes);
  await app.register(chatRoutes);

  app.get("/health", async () => ({ status: "ok" }));

  return app;
}

/**
 * Verifica una única vez al arrancar la conexión con la base externa de ventas,
 * sólo para informar por consola. Es no bloqueante: si falla, el backend sigue
 * funcionando y únicamente queda deshabilitada la carga por base de datos.
 * Después de esto la conexión se abre sólo cuando la ventana de carga lo pide.
 */
async function reportarOrigenExterno() {
  const diagnostico = await diagnosticarOrigen();
  if (diagnostico.estado === "no-configurado") {
    console.log("  ⚪ Carga por base de datos: deshabilitada (VENTAS_SOURCE_URL sin definir)\n");
    return;
  }
  if (diagnostico.estado === "error") {
    console.log(`  ❌ Base de datos externa (${diagnostico.tabla}): sin conexión`);
    console.log(`     ${diagnostico.motivo}\n`);
    return;
  }
  console.log(`  ✅ Base de datos externa conectada (solo lectura): ${diagnostico.tabla}`);
  console.log(`     Columnas verificadas. Se consulta sólo al pedir una carga.\n`);
}

async function start() {
  const app = await buildApp();

  // Etapa 8: backup semanal del historial (conversaciones + ventas).
  await runWeeklyBackup(prisma);

  // Sesiones vencidas: al arrancar y cada hora.
  const limpiar = () =>
    limpiarVencidas(prisma).catch((error: unknown) => app.log.warn({ error }, "limpieza de sesiones"));
  await limpiar();
  setInterval(limpiar, 60 * 60 * 1000).unref();

  if (!authEnabled()) {
    console.warn("\n  ⚠️  AUTH_ENABLED=false: la API NO pide login. Solo para desarrollo local.\n");
  }

  const port = parseInt(process.env["PORT"] ?? "3001", 10);

  try {
    await app.listen({ port, host: "127.0.0.1" });
    console.log(`\n  🚀 Backend corriendo en http://localhost:${port}`);
    console.log(`  📋 Endpoints:`);
    console.log(`     POST   /api/auth/login     — iniciar sesión`);
    console.log(`     POST   /api/auth/logout    — cerrar sesión`);
    console.log(`     GET    /api/auth/me        — usuario actual`);
    console.log(`     GET    /api/usuarios       — gestión de usuarios (admin)`);
    console.log(`     POST   /api/uploads        — subir Excel`);
    console.log(`     GET    /api/uploads        — historial de cargas`);
    console.log(`     GET    /api/uploads/:id    — estado de carga`);
    console.log(`     GET    /api/uploads/origen — estado de la base externa`);
    console.log(`     POST   /api/uploads/base   — importar desde la base externa`);
    console.log(`     GET    /api/dashboard      — KPIs + rankings`);
    console.log(`     GET    /api/ventas         — filas paginadas`);
    console.log(`     GET    /api/vendedores     — KPIs + resumen por vendedor`);
    console.log(`     GET    /api/filtros        — opciones de filtro`);
    console.log(`     GET    /api/chat/status    — estado de Codex`);
    console.log(`     GET    /api/chat/models    — modelos disponibles`);
    console.log(`     POST   /api/chat/restart   — reiniciar app-server`);
    console.log(`     GET    /api/chat/conversations        — historial de conversaciones`);
    console.log(`     POST   /api/chat/conversations        — nueva conversación`);
    console.log(`     GET    /api/chat/conversations/:id    — mensajes de una conversación`);
    console.log(`     POST   /api/chat/conversations/:id/resume — reanudar thread`);
    console.log(`     POST   /api/chat/conversations/:id/messages — enviar mensaje (SSE)`);
    console.log(`     POST   /api/chat/conversations/:id/cancel — interrumpir turno`);
    console.log(`     GET    /health             — health check\n`);

    await reportarOrigenExterno();
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

start();
