-- Multi-tenant: each admin (tenant) gets its own Decodo settings and its own users,
-- with a new OWNER role above all tenants.
--
-- Hand-ordered (not the raw `prisma migrate diff` output) so it applies cleanly to
-- a database that already has data: columns are added nullable, backfilled, and
-- only then made NOT NULL / keyed. Constraint and index names match Prisma's own
-- conventions so the schema shows no drift afterwards.
--
-- Backfill: every existing account, the existing settings row, and the existing
-- audit trail are placed in ONE tenant, named after the oldest admin. That is the
-- faithful translation of today's single shared configuration.

-- 1. New role. ('OWNER' is not used anywhere in this migration, so adding the enum
--    value inside the migration's transaction is safe.)
ALTER TYPE "Role" ADD VALUE 'OWNER';

-- 2. Tenants table.
CREATE TABLE "tenants" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tenants_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "tenants_name_key" ON "tenants"("name");

-- 3. Nullable tenant columns (users stay nullable: the OWNER has no tenant).
ALTER TABLE "users" ADD COLUMN "tenantId" TEXT;
ALTER TABLE "audit_logs" ADD COLUMN "tenantId" TEXT;
ALTER TABLE "app_settings" ADD COLUMN "tenantId" TEXT;

-- 4. Backfill existing data into a single tenant.
DO $$
DECLARE
  t_id   TEXT;
  t_name TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM "users") OR EXISTS (SELECT 1 FROM "app_settings") THEN
    SELECT "username" INTO t_name FROM "users"
      WHERE "role" = 'ADMIN' ORDER BY "createdAt" ASC LIMIT 1;
    t_id := gen_random_uuid()::text;
    INSERT INTO "tenants" ("id", "name", "createdAt", "updatedAt")
      VALUES (t_id, COALESCE(t_name, 'default'), CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);
    UPDATE "users"        SET "tenantId" = t_id;
    UPDATE "audit_logs"   SET "tenantId" = t_id;
    UPDATE "app_settings" SET "tenantId" = t_id;
  END IF;
END $$;

-- 5. app_settings: switch the primary key from the old fixed id=1 to tenantId.
ALTER TABLE "app_settings" ALTER COLUMN "tenantId" SET NOT NULL;
ALTER TABLE "app_settings" DROP CONSTRAINT "app_settings_pkey";
ALTER TABLE "app_settings" DROP COLUMN "id";
ALTER TABLE "app_settings" ADD CONSTRAINT "app_settings_pkey" PRIMARY KEY ("tenantId");

-- 6. Indexes.
CREATE INDEX "audit_logs_tenantId_createdAt_idx" ON "audit_logs"("tenantId", "createdAt");
CREATE INDEX "users_tenantId_idx" ON "users"("tenantId");

-- 7. Foreign keys.
ALTER TABLE "users" ADD CONSTRAINT "users_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "app_settings" ADD CONSTRAINT "app_settings_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
