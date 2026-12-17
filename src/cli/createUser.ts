import "dotenv/config";
import { createInterface } from "node:readline";
import { bootstrap } from "../bootstrap.js";
bootstrap();

import { PrismaClient } from "@prisma/client";
import { ROLES, type Rol } from "../auth/config.js";
import {
  hashPassword,
  normalizarUsuario,
  USUARIO_REGEX,
  validarPolitica,
} from "../auth/password.js";
import { ensureAuthSchema } from "../auth/schema.js";

/**
 * Crea un usuario (o resetea su contraseña) desde la consola del servidor.
 *
 *   npm run user:create -- --usuario admin --nombre "Pedro" --rol admin
 *   npm run user:create -- --usuario admin --reset
 *
 * La contraseña siempre se pide por consola, sin mostrarla, para que no quede
 * en el historial del shell ni en la lista de procesos.
 */

function arg(nombre: string): string | undefined {
  const i = process.argv.indexOf(`--${nombre}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function preguntar(texto: string, oculto = false): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (oculto) {
    const salida = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
    salida._writeToOutput = (s: string) => {
      // Solo se escribe el texto de la pregunta, no lo que se tipea.
      if (s.startsWith(texto)) salida.output.write(texto);
    };
  }
  return new Promise((resolve) => {
    rl.question(texto, (respuesta) => {
      rl.close();
      if (oculto) process.stdout.write("\n");
      resolve(respuesta);
    });
  });
}

async function pedirPassword(usuario: string): Promise<string> {
  for (;;) {
    const password = await preguntar("Contraseña: ", true);
    const problema = validarPolitica(password, usuario);
    if (problema) {
      console.log(`  ${problema}`);
      continue;
    }
    const repetida = await preguntar("Repetir contraseña: ", true);
    if (repetida !== password) {
      console.log("  Las contraseñas no coinciden");
      continue;
    }
    return password;
  }
}

async function main() {
  const prisma = new PrismaClient();
  try {
    await ensureAuthSchema(prisma);

    const usuario = normalizarUsuario(arg("usuario") ?? (await preguntar("Usuario: ")));
    if (!USUARIO_REGEX.test(usuario)) {
      throw new Error("Usuario inválido: 3 a 32 caracteres (letras, números, punto, guion, guion bajo)");
    }
    const existente = await prisma.user.findUnique({ where: { usuario } });

    if (process.argv.includes("--reset")) {
      if (!existente) throw new Error(`No existe el usuario "${usuario}"`);
      const password = await pedirPassword(usuario);
      await prisma.user.update({
        where: { id: existente.id },
        data: {
          passwordHash: await hashPassword(password),
          failedAttempts: 0,
          lockedUntil: null,
          activo: true,
        },
      });
      await prisma.session.deleteMany({ where: { userId: existente.id } });
      console.log(`Contraseña de "${usuario}" actualizada. Sus sesiones abiertas se cerraron.`);
      return;
    }

    if (existente) throw new Error(`Ya existe el usuario "${usuario}" (usá --reset para cambiar su contraseña)`);

    const nombre = (arg("nombre") ?? (await preguntar("Nombre visible: "))).trim();
    if (!nombre) throw new Error("El nombre no puede estar vacío");

    const rolArg = arg("rol") ?? (await preguntar(`Rol (${ROLES.join("/")}): `));
    if (!ROLES.includes(rolArg as Rol)) throw new Error(`Rol inválido: usá ${ROLES.join(" o ")}`);

    const password = await pedirPassword(usuario);
    await prisma.user.create({
      data: { usuario, nombre, rol: rolArg, passwordHash: await hashPassword(password) },
    });
    console.log(`Usuario "${usuario}" (${rolArg}) creado.`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
