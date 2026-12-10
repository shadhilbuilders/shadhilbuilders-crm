// Move legacy WhatsApp "unknown contact" threads onto leads (2026-12-10).
//
// WHY: until this change a message from a number with no lead was filed as a
// WhatsappUnknownContact with its own Message thread. An inbound message now
// creates the lead and writes to it, so those contact threads are dead ends:
// the chat page no longer lists them and nobody owns them. This script puts the
// history where it belongs.
//
// WHAT IT DOES, per contact row:
//   1. Find the lead that already holds the phone in the same organization.
//   2. If there is none, create one through the app's own public-leads endpoint
//      (POST /api/public/leads, x-api-key), which runs the real assignment
//      engine. The script does not reimplement assignment.
//   3. Re-point the contact's Message rows at that lead and mark the contact
//      CONVERTED.
//
// SAFE BY DEFAULT: prints the plan and changes nothing until `--apply`.
// IDEMPOTENT: a contact whose messages are already on a lead has nothing left
// to move; a phone that already has a lead never gets a second one.
//
// It runs as the OWNER role (DIRECT_DATABASE_URL) on purpose: "Message" is
// FORCE-RLS with no UPDATE policy at all, so moving a message is impossible for
// the app role by design. This is an ops script, not a request path.
//
//   pnpm --filter @shadhil/database exec tsx scripts/migrate-wa-unknown-contacts.ts
//   pnpm --filter @shadhil/database exec tsx scripts/migrate-wa-unknown-contacts.ts --apply
//
// On the VPS, run it inside the API container (same network, same env):
//   docker exec -i shadhil-api-<id> sh -c "cd /app/packages/database && \
//     node node_modules/.bin/tsx scripts/migrate-wa-unknown-contacts.ts"
import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from '../src/generated/prisma/client';

type Row = {
  id: string;
  phoneE164: string;
  organizationId: string | null;
  status: string;
  messages: bigint | number;
};

const APPLY = process.argv.includes('--apply');
const BASE_URL = (process.env['API_BASE_URL'] ?? 'http://localhost:8080').replace(/\/+$/, '');
const API_KEY = process.env['PUBLIC_API_KEY'] ?? '';
const NAME = 'New User';

function fail(message: string): never {
  console.error(`error: ${message}`);
  process.exit(1);
}

const connectionString = process.env['DIRECT_DATABASE_URL'];
if (connectionString === undefined || connectionString === '') {
  fail('DIRECT_DATABASE_URL is not set');
}

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });

async function leadIdForPhone(organizationId: string, phoneE164: string): Promise<string | null> {
  const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT id FROM "Lead" WHERE "organizationId" = $1 AND "phoneE164" = $2 LIMIT 1`,
    organizationId,
    phoneE164,
  );
  return rows[0]?.id ?? null;
}

/** Create the lead through the app, so the assignment engine decides the owner. */
async function createLeadViaApi(phoneE164: string): Promise<void> {
  if (API_KEY === '') fail('PUBLIC_API_KEY is not set; cannot create the missing lead');
  const res = await fetch(`${BASE_URL}/api/public/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': API_KEY },
    body: JSON.stringify({ fullName: NAME, phone: phoneE164, source: 'WHATSAPP' }),
  });
  const body = (await res.text()).slice(0, 300);
  if (!res.ok) {
    throw new Error(`POST ${BASE_URL}/api/public/leads -> ${res.status} ${body}`);
  }
}

async function main(): Promise<void> {
  const contacts = await prisma.$queryRawUnsafe<Row[]>(`
    SELECT c.id,
           c."phoneE164",
           c."organizationId",
           c.status::text AS status,
           (SELECT count(*) FROM "Message" m WHERE m."contactId" = c.id) AS messages
    FROM "WhatsappUnknownContact" c
    ORDER BY c."phoneE164"
  `);

  if (contacts.length === 0) {
    console.log('no WhatsappUnknownContact rows; nothing to migrate');
    return;
  }

  console.log(`${APPLY ? 'APPLYING' : 'DRY RUN'} - ${contacts.length} contact row(s)\n`);
  let moved = 0;
  let created = 0;
  let skipped = 0;

  for (const contact of contacts) {
    const messageCount = Number(contact.messages);
    const org = contact.organizationId;

    if (org === null) {
      console.log(`SKIP  ${contact.phoneE164}  contact=${contact.id}  no organizationId`);
      skipped += 1;
      continue;
    }
    if (messageCount === 0) {
      console.log(`SKIP  ${contact.phoneE164}  contact=${contact.id}  no messages to move`);
      skipped += 1;
      continue;
    }

    let leadId = await leadIdForPhone(org, contact.phoneE164);
    const action = leadId !== null ? 'MERGE' : 'CREATE+MERGE';

    if (!APPLY) {
      console.log(
        `${action}  ${contact.phoneE164}  contact=${contact.id}  messages=${messageCount}  ` +
          `lead=${leadId ?? '(would be created via the app)'}`,
      );
      continue;
    }

    try {
      if (leadId === null) {
        await createLeadViaApi(contact.phoneE164);
        created += 1;
        leadId = await leadIdForPhone(org, contact.phoneE164);
        if (leadId === null) throw new Error('lead still missing after create');
      }

      const updated = await prisma.$executeRawUnsafe(
        `UPDATE "Message" SET "leadId" = $1, "contactId" = NULL WHERE "contactId" = $2`,
        leadId,
        contact.id,
      );
      await prisma.$executeRawUnsafe(
        `UPDATE "WhatsappUnknownContact" SET status = 'CONVERTED', "updatedAt" = NOW() WHERE id = $1`,
        contact.id,
      );
      moved += Number(updated);
      console.log(
        `${action}  ${contact.phoneE164}  contact=${contact.id}  moved=${updated}  lead=${leadId}`,
      );
    } catch (error) {
      skipped += 1;
      console.error(
        `FAIL  ${contact.phoneE164}  contact=${contact.id}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  console.log(
    `\n${APPLY ? 'done' : 'dry run only, nothing changed'}: ` +
      `messages moved=${moved}, leads created=${created}, skipped=${skipped}`,
  );
  if (!APPLY) console.log('re-run with --apply to make these changes');
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  })
  .finally(() => {
    void prisma.$disconnect();
  });
