-- Default OWNER account, so a deploy has a platform owner without any server-side
-- step. Only the bcrypt hash of a long random password is stored here (safe in a
-- public repo — it can't be reversed); the password itself was handed to the
-- operator out of band. Change it after first sign-in (Menu → Change password).
--
-- Idempotent and non-destructive: does nothing if any OWNER already exists or the
-- username "owner" is taken. The audit row is written only when the account is
-- actually created here.
WITH created AS (
  INSERT INTO "users" ("id", "username", "passwordHash", "role", "active", "locked", "tenantId", "createdAt", "updatedAt")
  SELECT gen_random_uuid()::text, 'owner', '$2b$12$qufAJ.a/c4DMgQFONMW0l.PzBrsPuS2FmLC.gei5kTQRaZis2G59i', 'OWNER', true, false, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
  WHERE NOT EXISTS (SELECT 1 FROM "users" WHERE "role" = 'OWNER')
    AND NOT EXISTS (SELECT 1 FROM "users" WHERE "username" = 'owner')
  RETURNING "id"
)
INSERT INTO "audit_logs" ("id", "action", "actorId", "actorName", "targetType", "targetId", "detail", "ip", "tenantId", "createdAt")
SELECT gen_random_uuid()::text, 'OWNER_CREATE_MIGRATION', NULL, 'migration', 'USER', created."id",
       'Default owner account "owner" created by migration — change its password', '', NULL, CURRENT_TIMESTAMP
FROM created;
