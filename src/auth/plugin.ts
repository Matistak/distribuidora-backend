import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { PrismaClient } from "@prisma/client";
import { authEnabled, cookieSecure, sessionCookieName, type Rol } from "./config.js";
import { buscarSesion, type AuthUser } from "./sessions.js";

declare module "fastify" {
  interface FastifyRequest {
    user: AuthUser | null;
    sessionId: string | null;
    authVia: "cookie" | "bearer" | null;
  }
  interface FastifyContextConfig {
    /** Ruta de /api accesible sin sesion (login, setup). */
    public?: boolean;
  }
}

/** Usuario ficticio cuando AUTH_ENABLED=false (solo desarrollo local). */
const USUARIO_LOCAL: AuthUser = { id: 0, usuario: "local", nombre: "Local", rol: "admin" };

/**
 * La app NUNCA responde 401: en el servidor, LiteSpeed agrega
 * `WWW-Authenticate: Basic` (basic auth de cPanel) a todas las respuestas, y
 * un 401 hace que el navegador vuelva a pedir esas credenciales. "Falta
 * sesion" se responde como 403 con `code: SESION_REQUERIDA` para que el
 * frontend lo distinga de "sin permiso" (`code: SIN_PERMISO`).
 */
export const SESION_REQUERIDA = "SESION_REQUERIDA";

export function responderSesionRequerida(reply: FastifyReply) {
  return reply.status(403).send({ error: "Sesión requerida", code: SESION_REQUERIDA });
}

export function responderSinPermiso(reply: FastifyReply) {
  return reply.status(403).send({ error: "Acceso denegado", code: "SIN_PERMISO" });
}

const METODOS_QUE_MODIFICAN = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function leerToken(req: FastifyRequest): { token: string; via: "cookie" | "bearer" } | null {
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) {
    const token = header.slice(7).trim();
    if (token) return { token, via: "bearer" };
  }
  const cookie = req.cookies?.[sessionCookieName()];
  return cookie ? { token: cookie, via: "cookie" } : null;
}

/**
 * Proteccion CSRF para sesiones por cookie: el pedido tiene que venir del
 * mismo origen que sirve la API. Ademas de SameSite=Strict.
 */
export function origenValido(req: FastifyRequest): boolean {
  const origin = req.headers.origin;
  if (origin) {
    try {
      return new URL(origin).host === req.headers.host;
    } catch {
      return false;
    }
  }
  return req.headers["sec-fetch-site"] === "same-origin";
}

export function setSessionCookie(reply: FastifyReply, token: string, expiresAt: Date): void {
  reply.setCookie(sessionCookieName(), token, {
    httpOnly: true,
    secure: cookieSecure(),
    sameSite: "strict",
    path: "/",
    expires: expiresAt,
  });
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(sessionCookieName(), {
    httpOnly: true,
    secure: cookieSecure(),
    sameSite: "strict",
    path: "/",
  });
}

/**
 * Hook global: toda ruta registrada bajo /api exige sesion, salvo las marcadas
 * con `config: { public: true }`. Se decide por la ruta registrada (no por la
 * URL cruda), asi variantes de la URL no pueden saltear el control.
 */
export function registerAuth(app: FastifyInstance, prisma: PrismaClient): void {
  app.decorateRequest("user", null);
  app.decorateRequest("sessionId", null);
  app.decorateRequest("authVia", null);

  app.addHook("onRequest", async (req, reply) => {
    const ruta = req.routeOptions.url;
    if (!ruta?.startsWith("/api/") || req.method === "OPTIONS") return;

    if (!authEnabled()) {
      req.user = USUARIO_LOCAL;
      return;
    }
    if (req.routeOptions.config.public) return;

    const credencial = leerToken(req);
    if (!credencial) return responderSesionRequerida(reply);

    const sesion = await buscarSesion(prisma, credencial.token);
    if (!sesion) {
      if (credencial.via === "cookie") clearSessionCookie(reply);
      return responderSesionRequerida(reply);
    }

    if (
      credencial.via === "cookie" &&
      METODOS_QUE_MODIFICAN.has(req.method) &&
      !origenValido(req)
    ) {
      return responderSinPermiso(reply);
    }

    req.user = sesion.user;
    req.sessionId = sesion.sessionId;
    req.authVia = credencial.via;
  });
}

/** Hook para rutas restringidas a un rol. Se usa dentro de un plugin de rutas. */
export function requireRole(rol: Rol) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.user) return responderSesionRequerida(reply);
    if (req.user.rol !== rol) return responderSinPermiso(reply);
  };
}
