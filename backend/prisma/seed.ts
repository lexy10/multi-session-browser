import { PrismaClient, Role } from '@prisma/client';
import * as bcrypt from 'bcrypt';

const prisma = new PrismaClient();

/**
 * Idempotent first-run seed (the container runs it on every start):
 *  1. If there are no tenant accounts yet: create the first tenant, its settings row
 *     and its admin (SEED_ADMIN_USERNAME / SEED_ADMIN_PASSWORD).
 *  2. If no OWNER exists and SEED_OWNER_USERNAME / SEED_OWNER_PASSWORD are set:
 *     create the owner account (belongs to no tenant).
 */
async function main() {
  // Count tenant accounts only: the default-owner migration may already have
  // created the OWNER before this runs on a brand-new install.
  const count = await prisma.user.count({ where: { role: { not: Role.OWNER } } });
  if (count === 0) {
    const username = process.env.SEED_ADMIN_USERNAME || 'admin';
    const password = process.env.SEED_ADMIN_PASSWORD || 'admin1234';
    const passwordHash = await bcrypt.hash(password, 12);
    await prisma.$transaction(async (tx) => {
      const t = await tx.tenant.create({ data: { name: username } });
      await tx.appSetting.create({ data: { tenantId: t.id } });
      await tx.user.create({ data: { username, passwordHash, role: Role.ADMIN, active: true, tenantId: t.id } });
    });
    console.log(`Seeded tenant + admin "${username}" (change the password after first login).`);
  } else {
    console.log(`Accounts already exist (${count}); skipping first-admin seed.`);
  }

  const owners = await prisma.user.count({ where: { role: Role.OWNER } });
  const ownerName = (process.env.SEED_OWNER_USERNAME || '').trim();
  const ownerPass = process.env.SEED_OWNER_PASSWORD || '';
  if (owners > 0) {
    console.log(`Owner account exists (${owners}); skipping owner seed.`);
  } else if (ownerName && ownerPass) {
    if (ownerPass.length < 8) {
      console.warn('SEED_OWNER_PASSWORD is shorter than 8 characters; owner NOT created.');
    } else if (await prisma.user.findUnique({ where: { username: ownerName } })) {
      console.warn(`SEED_OWNER_USERNAME "${ownerName}" is already taken by another account; owner NOT created.`);
    } else {
      const passwordHash = await bcrypt.hash(ownerPass, 12);
      await prisma.user.create({ data: { username: ownerName, passwordHash, role: Role.OWNER, active: true, tenantId: null } });
      console.log(`Seeded owner "${ownerName}" (change the password after first login).`);
    }
  } else {
    console.log(
      'No owner account yet. Set SEED_OWNER_USERNAME / SEED_OWNER_PASSWORD, or run: ' +
        "npm run admin:reset -- --user <name> --role owner --create",
    );
  }
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
