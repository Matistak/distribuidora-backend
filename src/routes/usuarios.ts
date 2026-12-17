import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../server.js";
import { ROLES } from "../auth/config.js";
import {
  hashPassword,
  normalizarUsuario,
  USUARIO_REGEX,
  validarPolitica,
} from "../auth/password.js";
import { requireRole } from "../auth/plugin.js";
import { revocarSesionesDeUsuario } from "../auth/sessions.js";

/**
 * Gestion de usuarios (solo admin):
 *
 * GET /api/usuarios      — lista de usuarios (sin hashes)
 * POST /api/usuarios     — crea un usuario
 * PUT /api/usuarios/:id  — cambia nombre, rol, estado o resetea la contraseña
 */

const crearSchema = z.object({
  usuario: z.string().min(1).max(64),
  nombre: z.string().trim().min(1).max(80),
  rol: z.enum(ROLES),
  password: z.string().min(1).max(256),
});

const editarSchema = z.object({
  nombre: z.string().trim().min(1).max(80).optional(),
  rol: z.enum(ROLES).optional(),
  activo: z.boolean().optional(),
  password: z.string().min(1).max(256).optional(),
});

const SELECT_PUBLICO = {
  id: true,
  usuario: true,
  nombre: true,
  rol: true,
  activo: true,
  lockedUntil: true,
  createdAt: true,
} as const;

export async function usuariosRoutes(app: FastifyInstance) {
  app.addHook("onRequest", requireRole("admin"));

  app.get("/api/usuarios", async (_req, reply) => {
    const usuarios = await prisma.user.findMany({
      select: SELECT_PUBLICO,
      orderBy: { usuario: "asc" },
    });
    const ahora = Date.now();
    return reply.send(
      usuarios.map(({ lockedUntil, ...u }) => ({
        ...u,
        bloqueado: !!lockedUntil && lockedUntil.getTime() > ahora,
      })),
    );
  });

  app.post("/api/usuarios", async (req, reply) => {
    const parsed = crearSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: "Datos inválidos" });
    const usuario = normalizarUsuario(parsed.data.usuario);
    if (!USUARIO_REGEX.test(usuario)) {
      return reply.status(400).send({
        error: "El usuario debe tener entre 3 y 32 caracteres: letras, números, punto, guion o guion bajo",
      });
    }
    const problema = validarPolitica(parsed.data.password, usuario);
    if (problema) return reply.status(400).send({ error: problema });

    if (await prisma.user.findUnique({ where: { usuario } })) {
      return reply.status(409).send({ error: "Ya existe un usuario con ese nombre" });
    }
    const creado = await prisma.user.create({
      data: {
        usuario,
        nombre: parsed.data.nombre,
        rol: parsed.data.rol,
        passwordHash: await hashPassword(parsed.data.password),
      },
      select: SELECT_PUBLICO,
    });
    req.log.info({ admin: req.user?.usuario, usuario }, "usuario creado");
    return reply.status(201).send({ ...creado, lockedUntil: undefined, bloqueado: false });
  });

  app.put<{ Params: { id: string } }>("/api/usuarios/:id", async (req, reply) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return reply.status(400).send({ error: "Id inválido" });
    const parsed = editarSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: "Datos inválidos" });
    const cambios = parsed.data;

    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) return reply.status(404).send({ error: "Recurso no encontrado" });

    const esUnoMismo = req.user?.id === id;
    if (esUnoMismo && (cambios.activo === false || (cambios.rol && cambios.rol !== "admin"))) {
      return reply
        .status(400)
        .send({ error: "No podés desactivarte ni quitarte el rol de administrador" });
    }

    const dejaDeSerAdminActivo =
      user.rol === "admin" &&
      user.activo &&
      (cambios.activo === false || (cambios.rol !== undefined && cambios.rol !== "admin"));
    if (dejaDeSerAdminActivo) {
      const adminsActivos = await prisma.user.count({ where: { rol: "admin", activo: true } });
      if (adminsActivos <= 1) {
        return reply.status(400).send({ error: "Tiene que quedar al menos un administrador activo" });
      }
    }

    let passwordHash: string | undefined;
    if (cambios.password !== undefined) {
      const problema = validarPolitica(cambios.password, user.usuario);
      if (problema) return reply.status(400).send({ error: problema });
      passwordHash = await hashPassword(cambios.password);
    }

    const actualizado = await prisma.user.update({
      where: { id },
      data: {
        ...(cambios.nombre !== undefined ? { nombre: cambios.nombre } : {}),
        ...(cambios.rol !== undefined ? { rol: cambios.rol } : {}),
        ...(cambios.activo !== undefined ? { activo: cambios.activo } : {}),
        // Resetear la contraseña tambien desbloquea la cuenta.
        ...(passwordHash ? { passwordHash, failedAttempts: 0, lockedUntil: null } : {}),
      },
      select: SELECT_PUBLICO,
    });

    // Desactivar o resetear la contraseña cierra las sesiones abiertas del usuario.
    if (cambios.activo === false || passwordHash) {
      await revocarSesionesDeUsuario(prisma, id, esUnoMismo ? (req.sessionId ?? undefined) : undefined);
    }

    req.log.info(
      { admin: req.user?.usuario, usuario: user.usuario, campos: Object.keys(cambios) },
      "usuario actualizado",
    );
    const { lockedUntil, ...resto } = actualizado;
    return reply.send({
      ...resto,
      bloqueado: !!lockedUntil && lockedUntil.getTime() > Date.now(),
    });
  });
}
