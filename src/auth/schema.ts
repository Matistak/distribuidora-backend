import type { PrismaClient } from "@prisma/client";

/**
 * Crea las tablas de usuarios y sesiones en bases existentes, siguiendo el
 * mismo patron que `ensureChatSchema`: solo agrega tablas nuevas, nunca toca
 * los datos de ventas. El SQL replica lo que generaria `prisma db push` para
 * los modelos `User` y `Session` de schema.prisma.
 */
export async function ensureAuthSchema(prisma: PrismaClient): Promise<void> {
  // Prisma ejecuta una sola sentencia por llamada en SQLite.
  const sentencias = [
    `CREATE TABLE IF NOT EXISTS "User" (
      "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
      "usuario" TEXT NOT NULL,
      "nombre" TEXT NOT NULL,
      "passwordHash" TEXT NOT NULL,
      "rol" TEXT NOT NULL,
      "activo" BOOLEAN NOT NULL DEFAULT true,
      "failedAttempts" INTEGER NOT NULL DEFAULT 0,
      "lockedUntil" DATETIME,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "User_usuario_key" ON "User"("usuario")`,
    `CREATE TABLE IF NOT EXISTS "Session" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "userId" INTEGER NOT NULL,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "lastSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "expiresAt" DATETIME NOT NULL,
      "ip" TEXT,
      "userAgent" TEXT,
      CONSTRAINT "Session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id")
        ON DELETE CASCADE ON UPDATE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS "Session_userId_idx" ON "Session"("userId")`,
  ];
  for (const sql of sentencias) await prisma.$executeRawUnsafe(sql);
}
