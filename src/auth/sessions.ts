import { createHash, randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { LAST_SEEN_THROTTLE_MS, SESSION_TTL_MS, type Rol } from "./config.js";

/**
 * Sesiones del lado del servidor. El cliente recibe un token aleatorio de
 * 32 bytes; en la base se guarda solo su SHA-256, asi una copia de la base no
 * permite usar sesiones activas.
 */

export type AuthUser = {
  id: number;
  usuario: string;
  nombre: string;
  rol: Rol;
};

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function crearSesion(
  prisma: PrismaClient,
  userId: number,
  meta: { ip?: string | undefined; userAgent?: string | undefined },
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await prisma.session.create({
    data: {
      id: hashToken(token),
      userId,
      expiresAt,
      ip: meta.ip ?? null,
      userAgent: meta.userAgent?.slice(0, 300) ?? null,
    },
  });
  return { token, expiresAt };
}

/** Devuelve el usuario de la sesion, o null si no existe, vencio o el usuario esta inactivo. */
export async function buscarSesion(
  prisma: PrismaClient,
  token: string,
): Promise<{ sessionId: string; user: AuthUser } | null> {
  const id = hashToken(token);
  const session = await prisma.session.findUnique({ where: { id }, include: { user: true } });
  if (!session) return null;

  const ahora = Date.now();
  if (session.expiresAt.getTime() <= ahora || !session.user.activo) {
    await prisma.session.delete({ where: { id } }).catch(() => undefined);
    return null;
  }

  if (ahora - session.lastSeenAt.getTime() > LAST_SEEN_THROTTLE_MS) {
    // Informativo; no se espera ni se propaga un error.
    void prisma.session
      .update({ where: { id }, data: { lastSeenAt: new Date(ahora) } })
      .catch(() => undefined);
  }

  const { user } = session;
  return {
    sessionId: id,
    user: { id: user.id, usuario: user.usuario, nombre: user.nombre, rol: user.rol as Rol },
  };
}

export async function revocarSesion(prisma: PrismaClient, sessionId: string): Promise<void> {
  await prisma.session.deleteMany({ where: { id: sessionId } });
}

/** Cierra todas las sesiones del usuario, salvo `exceptoId` si se indica. */
export async function revocarSesionesDeUsuario(
  prisma: PrismaClient,
  userId: number,
  exceptoId?: string,
): Promise<void> {
  await prisma.session.deleteMany({
    where: { userId, ...(exceptoId ? { id: { not: exceptoId } } : {}) },
  });
}

export async function limpiarVencidas(prisma: PrismaClient): Promise<number> {
  const { count } = await prisma.session.deleteMany({ where: { expiresAt: { lte: new Date() } } });
  return count;
}
