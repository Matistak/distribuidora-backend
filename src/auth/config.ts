import { isPackaged } from "../lib/appPaths.js";

/**
 * Configuracion de la autenticacion, leida de variables de entorno.
 *
 * - AUTH_ENABLED=false       desactiva el login (solo para desarrollo local).
 * - AUTH_SETUP_ENABLED=true  permite crear el primer admin desde la pantalla
 *                            de login cuando no hay usuarios. En la app de
 *                            escritorio (binario empaquetado) esta siempre activo.
 * - COOKIE_SECURE=false      cookie sin `Secure` (solo para http local).
 * - CORS_ORIGIN              origenes permitidos separados por coma.
 * - TRUST_PROXY              direcciones del proxy en las que se confia para
 *                            leer X-Forwarded-For (por defecto, loopback).
 */

export const ROLES = ["admin", "vendedor"] as const;
export type Rol = (typeof ROLES)[number];

/** La sesion dura 12 horas desde el login; no se extiende con el uso. */
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
/** Intentos fallidos seguidos antes de bloquear la cuenta. */
export const MAX_FAILED_ATTEMPTS = 5;
/** Duracion del bloqueo temporal de la cuenta. */
export const LOCK_MS = 15 * 60 * 1000;
/** Minimo intervalo entre escrituras de `lastSeenAt`. */
export const LAST_SEEN_THROTTLE_MS = 60 * 1000;

export function authEnabled(): boolean {
  return process.env["AUTH_ENABLED"] !== "false";
}

export function setupAllowed(): boolean {
  return isPackaged() || process.env["AUTH_SETUP_ENABLED"] === "true";
}

export function cookieSecure(): boolean {
  return process.env["COOKIE_SECURE"] !== "false";
}

/**
 * Con `Secure` se usa el prefijo `__Host-`: el navegador exige HTTPS, Path=/
 * y que no tenga Domain, asi la cookie no puede ser pisada por un subdominio.
 */
export function sessionCookieName(): string {
  return cookieSecure() ? "__Host-sid" : "sid";
}

const DEFAULT_ORIGINS = [
  // Webview de Tauri (macOS/Linux y Windows).
  "tauri://localhost",
  "http://tauri.localhost",
  "https://tauri.localhost",
  // Vite en desarrollo.
  "http://localhost:3000",
  "http://127.0.0.1:3000",
];

export function allowedOrigins(): string[] {
  const configured = process.env["CORS_ORIGIN"]
    ?.split(",")
    .map((value) => value.trim())
    .filter((value) => value && value !== "*");
  return configured && configured.length > 0 ? configured : DEFAULT_ORIGINS;
}

export function trustProxy(): string {
  return process.env["TRUST_PROXY"]?.trim() || "loopback";
}
