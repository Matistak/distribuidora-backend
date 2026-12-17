import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";

/**
 * Hash de contraseñas con scrypt (node:crypto, sin dependencias nativas, asi
 * funciona igual en cPanel y en el binario empaquetado con Bun).
 *
 * Formato guardado: "scrypt$N$r$p$<salt base64>$<hash base64>". Los
 * parametros viajan con el hash para poder subirlos en el futuro sin romper
 * las contraseñas existentes.
 */

const N = 2 ** 15;
const R = 8;
const P = 1;
const KEY_LENGTH = 64;
const SALT_LENGTH = 16;

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;

function scrypt(password: string, salt: Buffer, keylen: number, options: ScryptOptions) {
  return new Promise<Buffer>((resolve, reject) => {
    scryptCb(password, salt, keylen, options, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

function opciones(n: number, r: number, p: number): ScryptOptions {
  // scrypt necesita 128 * N * r bytes; se deja margen sobre ese valor.
  return { N: n, r, p, maxmem: 256 * n * r };
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_LENGTH);
  const hash = await scrypt(password, salt, KEY_LENGTH, opciones(N, R, P));
  return ["scrypt", N, R, P, salt.toString("base64"), hash.toString("base64")].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const partes = stored.split("$");
  if (partes.length !== 6 || partes[0] !== "scrypt") return false;
  const [, n, r, p, saltB64, hashB64] = partes as [string, string, string, string, string, string];
  const esperado = Buffer.from(hashB64, "base64");
  const calculado = await scrypt(
    password,
    Buffer.from(saltB64, "base64"),
    esperado.length,
    opciones(Number(n), Number(r), Number(p)),
  );
  return calculado.length === esperado.length && timingSafeEqual(calculado, esperado);
}

/**
 * Hash de una contraseña aleatoria. Se verifica contra el cuando el usuario no
 * existe, para que la respuesta tarde lo mismo y no revele que usuarios hay.
 */
let dummyHash: Promise<string> | null = null;
export function hashFalso(): Promise<string> {
  dummyHash ??= hashPassword(randomBytes(32).toString("hex"));
  return dummyHash;
}

/** Devuelve un mensaje de error si la contraseña no cumple la politica. */
export function validarPolitica(password: string, usuario?: string): string | null {
  if (password.length < PASSWORD_MIN) {
    return `La contraseña debe tener al menos ${PASSWORD_MIN} caracteres`;
  }
  if (password.length > PASSWORD_MAX) {
    return `La contraseña no puede superar ${PASSWORD_MAX} caracteres`;
  }
  if (usuario && password.trim().toLowerCase() === usuario.trim().toLowerCase()) {
    return "La contraseña no puede ser igual al usuario";
  }
  return null;
}

/** Usuarios: minusculas, numeros, punto, guion y guion bajo; 3 a 32 caracteres. */
export const USUARIO_REGEX = /^[a-z0-9._-]{3,32}$/;

export function normalizarUsuario(usuario: string): string {
  return usuario.trim().toLowerCase();
}
