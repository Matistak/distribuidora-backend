import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { prisma } from "../server.js";
import {
  LOCK_MS,
  MAX_FAILED_ATTEMPTS,
  authEnabled,
  setupAllowed,
  type Rol,
} from "../auth/config.js";
import {
  hashFalso,
  hashPassword,
  normalizarUsuario,
  USUARIO_REGEX,
  validarPolitica,
  verifyPassword,
} from "../auth/password.js";
import {
  clearSessionCookie,
  leerToken,
  origenValido,
  responderSesionRequerida,
  setSessionCookie,
} from "../auth/plugin.js";
import {
  buscarSesion,
  crearSesion,
  revocarSesion,
  revocarSesionesDeUsuario,
  type AuthUser,
} from "../auth/sessions.js";

/**
 * Rutas de autenticacion:
 *
 * POST /api/auth/login     — publico; inicia sesion (cookie o token Bearer)
 * POST /api/auth/logout    — cierra la sesion actual
 * GET  /api/auth/me        — usuario de la sesion actual
 * POST /api/auth/password  — cambia la contraseña propia
 * GET  /api/auth/setup     — publico; indica si hay que crear el primer admin
 * POST /api/auth/setup     — publico; crea el primer admin (solo sin usuarios)
 */

const CREDENCIALES_INVALIDAS = "Usuario o contraseña incorrectos";
const CUENTA_BLOQUEADA = "Demasiados intentos fallidos. Probá de nuevo en unos minutos.";

const modoSchema = z.enum(["cookie", "bearer"]).default("cookie");

const loginSchema = z.object({
  usuario: z.string().min(1).max(64),
  password: z.string().min(1).max(256),
  modo: modoSchema,
});

const setupSchema = z.object({
  usuario: z.string().min(1).max(64),
  nombre: z.string().trim().min(1).max(80),
  password: z.string().min(1).max(256),
  modo: modoSchema,
});

const passwordSchema = z.object({
  actual: z.string().min(1).max(256),
  nueva: z.string().min(1).max(256),
});

/** Limite por IP para rutas que reciben contraseñas. */
const LIMITE_CREDENCIALES = { rateLimit: { max: 10, timeWindow: "1 minute" } };

function primerError(error: z.ZodError): string {
  return error.issues[0]?.message ?? "Datos inválidos";
}

function publico(user: {
  id: number;
  usuario: string;
  nombre: string;
  rol: string;
}): AuthUser {
  return { id: user.id, usuario: user.usuario, nombre: user.nombre, rol: user.rol as Rol };
}

/** Crea la sesion y la entrega como cookie HttpOnly (web) o token (escritorio). */
async function iniciarSesion(
  req: FastifyRequest,
  reply: FastifyReply,
  user: AuthUser,
  modo: "cookie" | "bearer",
) {
  const { token, expiresAt } = await crearSesion(prisma, user.id, {
    ip: req.ip,
    userAgent: req.headers["user-agent"],
  });
  if (modo === "bearer") {
    return reply.send({ user, token, expiresAt: expiresAt.toISOString() });
  }
  setSessionCookie(reply, token, expiresAt);
  return reply.send({ user, expiresAt: expiresAt.toISOString() });
}

export async function authRoutes(app: FastifyInstance) {
  app.post(
    "/api/auth/login",
    { config: { public: true, ...LIMITE_CREDENCIALES } },
    async (req, reply) => {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) return reply.status(400).send({ error: primerError(parsed.error) });
      const { password, modo } = parsed.data;
      const usuario = normalizarUsuario(parsed.data.usuario);

      if (modo === "cookie" && !origenValido(req)) {
        return reply.status(403).send({ error: "Acceso denegado" });
      }

      const user = await prisma.user.findUnique({ where: { usuario } });
      if (!user || !user.activo) {
        // Mismo costo que una verificacion real: no se revela si el usuario existe.
        await verifyPassword(password, await hashFalso());
        req.log.warn({ usuario, ip: req.ip }, "login fallido: usuario inexistente o inactivo");
        return reply.status(400).send({ error: CREDENCIALES_INVALIDAS });
      }

      if (user.lockedUntil && user.lockedUntil.getTime() > Date.now()) {
        req.log.warn({ usuario, ip: req.ip }, "login rechazado: cuenta bloqueada");
        return reply.status(429).send({ error: CUENTA_BLOQUEADA });
      }

      if (!(await verifyPassword(password, user.passwordHash))) {
        const actualizado = await prisma.user.update({
          where: { id: user.id },
          data: { failedAttempts: { increment: 1 } },
        });
        if (actualizado.failedAttempts >= MAX_FAILED_ATTEMPTS) {
          await prisma.user.update({
            where: { id: user.id },
            data: { failedAttempts: 0, lockedUntil: new Date(Date.now() + LOCK_MS) },
          });
          req.log.warn({ usuario, ip: req.ip }, "cuenta bloqueada por intentos fallidos");
          return reply.status(429).send({ error: CUENTA_BLOQUEADA });
        }
        req.log.warn({ usuario, ip: req.ip }, "login fallido: contraseña incorrecta");
        return reply.status(400).send({ error: CREDENCIALES_INVALIDAS });
      }

      await prisma.user.update({
        where: { id: user.id },
        data: { failedAttempts: 0, lockedUntil: null },
      });
      req.log.info({ usuario, ip: req.ip }, "login correcto");
      return iniciarSesion(req, reply, publico(user), modo);
    },
  );

  // Publico: cerrar sesion siempre "funciona", aunque la sesion ya no exista.
  app.post("/api/auth/logout", { config: { public: true } }, async (req, reply) => {
    const credencial = leerToken(req);
    if (credencial && (credencial.via === "bearer" || origenValido(req))) {
      const sesion = await buscarSesion(prisma, credencial.token);
      if (sesion) await revocarSesion(prisma, sesion.sessionId);
    }
    clearSessionCookie(reply);
    return reply.send({ ok: true });
  });

  // Publico: sin sesion responde `user: null` (200) en vez de un error, asi
  // consultar "quien soy" nunca dispara el dialogo del basic auth.
  app.get("/api/auth/me", { config: { public: true } }, async (req, reply) => {
    if (!authEnabled()) return reply.send({ user: req.user, authEnabled: false });
    const credencial = leerToken(req);
    const sesion = credencial ? await buscarSesion(prisma, credencial.token) : null;
    if (!sesion && credencial?.via === "cookie") clearSessionCookie(reply);
    return reply.send({ user: sesion?.user ?? null, authEnabled: true });
  });

  app.post(
    "/api/auth/password",
    { config: LIMITE_CREDENCIALES },
    async (req, reply) => {
      const parsed = passwordSchema.safeParse(req.body);
      if (!parsed.success) return reply.status(400).send({ error: primerError(parsed.error) });
      if (!req.user || req.user.id === 0) return reply.status(400).send({ error: "Sin usuario" });

      const user = await prisma.user.findUnique({ where: { id: req.user.id } });
      if (!user) return responderSesionRequerida(reply);

      if (!(await verifyPassword(parsed.data.actual, user.passwordHash))) {
        return reply.status(400).send({ error: "La contraseña actual no es correcta" });
      }
      const problema = validarPolitica(parsed.data.nueva, user.usuario);
      if (problema) return reply.status(400).send({ error: problema });

      await prisma.user.update({
        where: { id: user.id },
        data: { passwordHash: await hashPassword(parsed.data.nueva) },
      });
      // Las demas sesiones (otros dispositivos) se cierran; la actual sigue.
      await revocarSesionesDeUsuario(prisma, user.id, req.sessionId ?? undefined);
      req.log.info({ usuario: user.usuario }, "contraseña cambiada");
      return reply.send({ ok: true });
    },
  );

  app.get("/api/auth/setup", { config: { public: true } }, async (_req, reply) => {
    const requerido =
      authEnabled() && setupAllowed() && (await prisma.user.count()) === 0;
    return reply.send({ requerido });
  });

  app.post(
    "/api/auth/setup",
    { config: { public: true, ...LIMITE_CREDENCIALES } },
    async (req, reply) => {
      if (!authEnabled() || !setupAllowed()) {
        return reply.status(404).send({ error: "Recurso no encontrado" });
      }
      const parsed = setupSchema.safeParse(req.body);
      if (!parsed.success) return reply.status(400).send({ error: primerError(parsed.error) });
      const usuario = normalizarUsuario(parsed.data.usuario);
      if (!USUARIO_REGEX.test(usuario)) {
        return reply.status(400).send({
          error: "El usuario debe tener entre 3 y 32 caracteres: letras, números, punto, guion o guion bajo",
        });
      }
      const problema = validarPolitica(parsed.data.password, usuario);
      if (problema) return reply.status(400).send({ error: problema });
      if (parsed.data.modo === "cookie" && !origenValido(req)) {
        return reply.status(403).send({ error: "Acceso denegado" });
      }

      const passwordHash = await hashPassword(parsed.data.password);
      const creado = await prisma.$transaction(async (tx) => {
        if ((await tx.user.count()) > 0) return null;
        return tx.user.create({
          data: { usuario, nombre: parsed.data.nombre, passwordHash, rol: "admin" },
        });
      });
      if (!creado) {
        return reply.status(409).send({ error: "El sistema ya tiene usuarios" });
      }
      req.log.info({ usuario }, "administrador inicial creado");
      return iniciarSesion(req, reply, publico(creado), parsed.data.modo);
    },
  );
}
