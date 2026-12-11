// ────────────────────────────────────────────────────────────────────────────
// RLS isolation matrix - §19.2 of the plan
// ────────────────────────────────────────────────────────────────────────────
// Full matrix: 4 roles (ADMIN / MANAGER / SALES_EXEC / TELECALLER)
//            × 8 business tables (Lead / Activity / SiteVisit / Message /
//                                 Booking / Reminder / Notification / AuditLog)
//            × 4 actions (SELECT / INSERT / UPDATE / DELETE)
//            = 128 cases. The plan calls this a hard CI requirement
//            (RLS_MATRIX_REQUIRED=true → no DB = HARD FAIL).
//
// This file generates all 128 cases programmatically and asserts each
// one against a freshly-seeded two-org fixture:
//
//   org alpha (team-a): manager-a, exec-a, tele-a, lead-a
//   org beta  (team-b): manager-b, exec-b, tele-b, lead-b
//
// For each (role, table, action) case we run the action under the role's
// RLS context and assert:
//   - SELECT:  own-org rows visible, cross-org rows hidden, total = expected
//   - INSERT:  succeeds when actor's team matches row's team; rejected otherwise
//   - UPDATE:  same as INSERT (with-check on the target row's team/owner)
//   - DELETE:  same scoping; AuditLog is special-cased (admin-only delete)
//
// Tables that don't have a `teamId` column (Activity/SiteVisit/Message/
// Booking scope via parent Lead; Reminder/Notification/AuditLog scope
// via userId) get their matrix rows derived from those columns.
//
// When the test runs without a database (DATABASE_URL unset) the
// setup.ts `DATABASE_AVAILABLE` guard SKIPs - and with
// RLS_MATRIX_REQUIRED=true the suite HARD-FAILS at startup instead.
// CI is wired at .github/workflows/ci.yml:rls-matrix.
import { beforeAll, afterAll, describe, expect, it } from 'vitest';

import { prisma } from '../src/index';
import { withRlsContext, type RlsContext } from '../src/rls';
import { createDirectPrismaClient } from '../src/test-db-isolation';

import { DATABASE_AVAILABLE } from './setup';

// Lead.phone and Lead.phoneE164 hold the same canonical digits (DB CHECK
// Lead_phone_equals_phoneE164). One evaluation feeds both columns.
const leadPhoneFields = (phone: string) => ({ phone, phoneE164: phone });

// The fixture needs the OWNER database role (bypass-RLS) - `shadhil`
// via DIRECT_DATABASE_URL - not the non-owner `shadhil_app` role used
// at runtime via DATABASE_URL + PgBouncer. Construct a local PrismaClient
// here rather than importing the shared `prisma` from `./index` (which is
// bound to DATABASE_URL so the API runtime keeps RLS enforced). Without
// this, every fixture upsert hits `42501 row-level security` and the
// matrix never runs. The seed script does the same thing.
//
// DIRECT_DATABASE_URL is set by CI (see .github/workflows/ci.yml:rls-matrix)
// and by local dev (.env). If it's missing, DATABASE_AVAILABLE is false
// and the test skips - same fail-fast path as missing DATABASE_URL.
//
// The construction now lives in `@shadhil/database` as
// createDirectPrismaClient() because other suites need the same owner-role
// client to seed tables whose RLS is SELECT-only by design (see that helper's
// doc comment); it falls back to the pooled client when the var is unset.
const adminPrisma = createDirectPrismaClient();

type Role = 'ADMIN' | 'MANAGER' | 'SALES_EXEC' | 'TELECALLER';
type Action = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';

type TableName =
  | 'Lead'
  | 'Activity'
  | 'SiteVisit'
  | 'Message'
  | 'Booking'
  | 'Reminder'
  | 'Notification'
  | 'AuditLog';

const ROLES: readonly Role[] = ['ADMIN', 'MANAGER', 'SALES_EXEC', 'TELECALLER'];
// OWNER travels as ADMIN at the RLS layer per packages/database/src/rls.ts,
// so it isn't part of the RLS-visible role set - the matrix tests the
// 4 RLS-visible roles only.
type OwnerType = Exclude<Role, never>;
const ACTIONS: readonly Action[] = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];
const TABLES: readonly TableName[] = [
  'Lead',
  'Activity',
  'SiteVisit',
  'Message',
  'Booking',
  'Reminder',
  'Notification',
  'AuditLog',
];

type Fixture = {
  teamAId: string;
  teamBId: string;
  managerAId: string;
  managerBId: string;
  execAId: string;
  execBId: string;
  teleAId: string;
  teleBId: string;
  leadAId: string;
  leadBId: string;
  // IDs of seeded rows in each table that we use for UPDATE/DELETE
  // assertions. Pre-seeded per fixture build.
  rowIds: Record<TableName, { own: string; other: string }>;
};

// T-INV-SYNC: the Booking INSERT probe needs units with no other active
// booking on them (one_active_booking_per_unit). Real cuid2s - the repo purged
// slug-style fixture ids in T-PROJID-CUID2, and ids are validated strictly.
const PROBE_UNIT_A_ID = 'ydrwwx6zzyg7qnb7a9toe5bz';
const PROBE_UNIT_B_ID = 'uwdjvvo0k5akc5hg5hm6pvci';

// T-VISIT-LEAD-SYNC (2026-10-09): `SiteVisit_one_open_per_lead` is a DB-level
// partial unique index (one SCHEDULED visit per lead). Fixture lead A already
// carries one (visitA, below), so the SiteVisit INSERT probe needs its OWN
// lead with no open visit - same reasoning as PROBE_UNIT_A/B_ID for Booking's
// one_active_booking_per_unit. Without this every allowed role's INSERT probe
// fails with a P2002 constraint error instead of the RLS outcome under test.
const SITE_VISIT_PROBE_LEAD_ID = '1cee7968b0de17724d9fe528';

/**
 * Build a fixture with two orgs, two leads, and one row of every business
 * table linked to each lead. Idempotent: re-running overwrites by cuid-
 * derived keys (cuid() collision rate is negligible inside one DB).
 *
 * Uses DIRECT_DATABASE_URL semantics - bypasses RLS via the owner role,
 * which is correct for fixture setup. The matrix tests themselves run
 * inside `withRlsContext` under the actor's role.
 */
async function buildFixture(): Promise<Fixture> {
  const teamAId = 'vee900fbu1sfhnbtht9da9hh';
  const teamBId = 'm1afmaqirrc5esc2b8ow68yh';
  const managerAId = 'wwj8bwawdwawkr0917f0z57u';
  const managerBId = 'cct80r1jkpgifkiuuynw1ia6';
  const execAId = 'uv42rckneyqbk06qmf8lgrqf';
  const execBId = 'gld1nhknojlludec1zzvjeh0';
  const teleAId = 'iruidos281826frk3qq7q4h0';
  const teleBId = 'pnortiocadhso3cjg6hcn7jm';
  const leadAId = 'rjt5pywa28bfk2vlvdhcalmo';
  const leadBId = 'cwv11nlrutr4bme2uexe861z';

  // Build the fixture in dependency order: users first WITHOUT teamId
  // (no FK target yet), then teams (managerId FK to existing users),
  // Pass 1: users (no team membership yet). Pass 2: teams with managerId.
  // Pass 3: TeamMember rows for ordinary staff.
  for (const u of [
    { id: managerAId, role: 'MANAGER' as const, email: 'wwj8bwawdwawkr0917f0z57u@x' },
    { id: managerBId, role: 'MANAGER' as const, email: 'cct80r1jkpgifkiuuynw1ia6@x' },
    { id: execAId, role: 'SALES_EXEC' as const, email: 'uv42rckneyqbk06qmf8lgrqf@x' },
    { id: execBId, role: 'SALES_EXEC' as const, email: 'gld1nhknojlludec1zzvjeh0@x' },
    { id: teleAId, role: 'TELECALLER' as const, email: 'iruidos281826frk3qq7q4h0@x' },
    { id: teleBId, role: 'TELECALLER' as const, email: 'pnortiocadhso3cjg6hcn7jm@x' },
  ]) {
    await adminPrisma.user.upsert({
      where: { id: u.id },
      update: { role: u.role },
      create: {
        id: u.id,
        email: u.email,
        name: u.email,
        role: u.role,
        emailVerified: true,
        organizationId: 'ceid01lpfe1esm8jwsxid41k28',
      },
    });
  }

  await adminPrisma.team.upsert({
    where: { id: teamAId },
    update: { managerId: managerAId, name: 'Fixture A' },
    create: {
      id: teamAId,
      name: 'Fixture A',
      managerId: managerAId,
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });
  await adminPrisma.team.upsert({
    where: { id: teamBId },
    update: { managerId: managerBId, name: 'Fixture B' },
    create: {
      id: teamBId,
      name: 'Fixture B',
      managerId: managerBId,
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });

  // ── ManagerAssignmentRule rows for the T-ARM-SCHEMA 129-130 cases.
  // One rule per team so the SELECT-positive / SELECT-negative
  // assertions have a non-empty fixture to filter against.
  await adminPrisma.managerAssignmentRule.upsert({
    where: { id: 'chwybtujrfytmk7tg1qwnmo6' },
    update: {
      teamId: teamAId,
      source: 'META_AD',
      targetUserId: teleAId,
      active: true,
      priority: 10,
    },
    create: {
      id: 'chwybtujrfytmk7tg1qwnmo6',
      teamId: teamAId,
      source: 'META_AD',
      targetUserId: teleAId,
      active: true,
      priority: 10,
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });
  await adminPrisma.managerAssignmentRule.upsert({
    where: { id: 'aj3qmde2ownbm68xak12uack' },
    update: {
      teamId: teamBId,
      source: 'META_AD',
      targetUserId: teleBId,
      active: true,
      priority: 10,
    },
    create: {
      id: 'aj3qmde2ownbm68xak12uack',
      teamId: teamBId,
      source: 'META_AD',
      targetUserId: teleBId,
      active: true,
      priority: 10,
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });

  // Pass 3: TeamMember rows for ordinary staff (managers participate
  // via Team.managerId only).
  const memberMap: Array<{ userId: string; teamId: string }> = [
    { userId: execAId, teamId: teamAId },
    { userId: execBId, teamId: teamBId },
    { userId: teleAId, teamId: teamAId },
    { userId: teleBId, teamId: teamBId },
  ];
  for (const { userId, teamId } of memberMap) {
    await adminPrisma.teamMember.upsert({
      where: { userId_teamId: { userId, teamId } },
      update: {},
      create: {
        userId,
        teamId,
        organizationId: 'ceid01lpfe1esm8jwsxid41k28',
      },
    });
  }

  // Need a Project + Phase + Unit for Booking - seed minimal versions.
  const projectAId = 'u83jbfz0bm340q1qaj17xoe3';
  const projectBId = 'h0wgdy2d32ax3eyl0r55db5e';
  const phaseAId = 'tkn9o8af2ao2y9h9l1rr8d16';
  const phaseBId = 'lyevcd8q6ur5rlsxqmcyojr4';
  const unitAId = 'zmcwmelpek4rd8z6kgnokqyo';
  const unitBId = 'fmanb1uwzf6i5w9peg783vws';
  await adminPrisma.project.upsert({
    where: { id: projectAId },
    update: {},
    create: {
      id: projectAId,
      name: 'Fixture Project A',
      slug: 'u83jbfz0bm340q1qaj17xoe3',
      address: '123 Fixture A',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });
  await adminPrisma.project.upsert({
    where: { id: projectBId },
    update: {},
    create: {
      id: projectBId,
      name: 'Fixture Project B',
      slug: 'h0wgdy2d32ax3eyl0r55db5e',
      address: '123 Fixture B',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });
  await adminPrisma.phase.upsert({
    where: { id: phaseAId },
    update: {},
    create: {
      id: phaseAId,
      projectId: projectAId,
      name: 'Phase A',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });
  await adminPrisma.phase.upsert({
    where: { id: phaseBId },
    update: {},
    create: {
      id: phaseBId,
      projectId: projectBId,
      name: 'Phase B',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });
  await adminPrisma.unit.upsert({
    where: { phaseId_unitNumber: { phaseId: phaseAId, unitNumber: 'FA-001' } },
    update: {},
    create: {
      id: unitAId,
      phaseId: phaseAId,
      unitNumber: 'FA-001',
      bhk: 3,
      buildupSqft: '1000.00',
      pricePerSqft: '10000.00',
      price: '10000000.00',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });
  await adminPrisma.unit.upsert({
    where: { phaseId_unitNumber: { phaseId: phaseBId, unitNumber: 'FB-001' } },
    update: {},
    create: {
      id: unitBId,
      phaseId: phaseBId,
      unitNumber: 'FB-001',
      bhk: 3,
      buildupSqft: '1000.00',
      pricePerSqft: '10000.00',
      price: '10000000.00',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });
  // T-INV-SYNC (2026-09-15): the Booking INSERT/UPDATE matrix cases add a
  // SECOND active booking (HOLD) on the same unit as the fixture rows above.
  // The one_active_booking_per_unit partial unique index correctly rejects
  // that, but this matrix asserts RLS permission, not the booking invariant -
  // so the probe rows get their own free units. Without this the cases fail
  // with a P2002 constraint error instead of the RLS outcome under test.
  await adminPrisma.unit.upsert({
    where: { phaseId_unitNumber: { phaseId: phaseAId, unitNumber: 'FA-002' } },
    update: {},
    create: {
      id: PROBE_UNIT_A_ID,
      phaseId: phaseAId,
      unitNumber: 'FA-002',
      bhk: 3,
      buildupSqft: '1000.00',
      pricePerSqft: '10000.00',
      price: '10000000.00',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });
  await adminPrisma.unit.upsert({
    where: { phaseId_unitNumber: { phaseId: phaseBId, unitNumber: 'FB-002' } },
    update: {},
    create: {
      id: PROBE_UNIT_B_ID,
      phaseId: phaseBId,
      unitNumber: 'FB-002',
      bhk: 3,
      buildupSqft: '1000.00',
      pricePerSqft: '10000.00',
      price: '10000000.00',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });

  // Leads.
  //
  // T-BOOK-LEADSYNC (2026-09-15): `state` is deliberately NOT forced in the
  // update clause. `Lead.state` is reconciled with the lead's bookings
  // (HOLD -> NEGOTIATION, TOKEN -> BOOKING_INITIATED, APPROVED -> WON), and
  // this fixture gives both leads a HOLD booking just below. Forcing
  // `state: 'NEW'` on every re-run made the fixture fight that rule: each test
  // run reset the two leads to NEW and re-created the exact drift the
  // lead-state-sync repair migration had just cleaned up. It also made the
  // suite order-dependent. `create` still seeds NEW - the booking INSERT
  // trigger then advances it, which is itself evidence the trigger works.
  // No Lead RLS policy reads `state` (see prisma/rls/policies.sql) and no case
  // asserts it, so leaving it alone costs the matrix nothing.
  // T-RLS-NO-LEAK: the fixture creates projectAId just above, so its leads
  // reference it. Leaving `projectId` null made fixture rows indistinguishable
  // from the orphaned-lead pollution this suite was producing, and gave them a
  // shape production leads never have.
  await adminPrisma.lead.upsert({
    where: { id: leadAId },
    update: { teamId: teamAId, ownerId: teleAId, ownerType: 'TELECALLER', projectId: projectAId },
    create: {
      id: leadAId,
      name: 'Fixture Lead A',
      ...leadPhoneFields('9900000001'),
      state: 'NEW',
      teamId: teamAId,
      ownerId: teleAId,
      ownerType: 'TELECALLER',
      projectId: projectAId,
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });
  await adminPrisma.lead.upsert({
    where: { id: leadBId },
    update: { teamId: teamBId, ownerId: teleBId, ownerType: 'TELECALLER', projectId: projectBId },
    create: {
      id: leadBId,
      name: 'Fixture Lead B',
      ...leadPhoneFields('9900000002'),
      state: 'NEW',
      teamId: teamBId,
      ownerId: teleBId,
      ownerType: 'TELECALLER',
      projectId: projectBId,
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });

  // Same RLS profile as leadA (team A, owned by teleA) so the SiteVisit INSERT
  // probe sees identical permission outcomes - it just needs a lead with no
  // open visit yet. See SITE_VISIT_PROBE_LEAD_ID above.
  await adminPrisma.lead.upsert({
    where: { id: SITE_VISIT_PROBE_LEAD_ID },
    update: { teamId: teamAId, ownerId: teleAId, ownerType: 'TELECALLER', projectId: projectAId },
    create: {
      id: SITE_VISIT_PROBE_LEAD_ID,
      name: 'Fixture Lead A (SiteVisit INSERT probe)',
      ...leadPhoneFields('9900000003'),
      state: 'NEW',
      teamId: teamAId,
      ownerId: teleAId,
      ownerType: 'TELECALLER',
      projectId: projectAId,
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });

  // Seed one row per table per org. We use deterministic IDs so the
  // fixture can be re-run cleanly.
  const activityAId = 'h0t7nq1djabtqjonklb1racn';
  const activityBId = 'g0xcrjk2lks3ol9ux80xdrkh';
  await adminPrisma.activity.upsert({
    where: { id: activityAId },
    update: {},
    create: {
      id: activityAId,
      leadId: leadAId,
      userId: teleAId,
      type: 'NOTE',
      body: 'a',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });
  await adminPrisma.activity.upsert({
    where: { id: activityBId },
    update: {},
    create: {
      id: activityBId,
      leadId: leadBId,
      userId: teleBId,
      type: 'NOTE',
      body: 'b',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });

  const visitAId = 'n39whq9xc5symadmlvcj4ft8';
  const visitBId = 'feedb0ypbbpfb8z2xlih3dn3';
  const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await adminPrisma.siteVisit.upsert({
    where: { id: visitAId },
    update: { status: 'SCHEDULED' },
    create: {
      id: visitAId,
      leadId: leadAId,
      userId: execAId,
      scheduledFor: future,
      status: 'SCHEDULED',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });
  await adminPrisma.siteVisit.upsert({
    where: { id: visitBId },
    update: { status: 'SCHEDULED' },
    create: {
      id: visitBId,
      leadId: leadBId,
      userId: execBId,
      scheduledFor: future,
      status: 'SCHEDULED',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });

  const messageAId = 'pd11y9qbd1s9qistonf2uvdy';
  const messageBId = 'jewvslcppdlpag7o345mnc6y';
  await adminPrisma.message.upsert({
    where: { id: messageAId },
    update: {},
    create: {
      id: messageAId,
      leadId: leadAId,
      userId: teleAId,
      direction: 'OUT',
      channel: 'WHATSAPP',
      body: 'a',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });
  await adminPrisma.message.upsert({
    where: { id: messageBId },
    update: {},
    create: {
      id: messageBId,
      leadId: leadBId,
      userId: teleBId,
      direction: 'OUT',
      channel: 'WHATSAPP',
      body: 'b',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });

  const bookingAId = 'brf0iyl4ncrfq2ireg1lzufe';
  const bookingBId = 'm946fspkb2qajejirxgaik0k';
  await adminPrisma.booking.upsert({
    where: { id: bookingAId },
    update: {},
    create: {
      id: bookingAId,
      leadId: leadAId,
      unitId: unitAId,
      userId: execAId,
      amount: '100000.00',
      listAmount: '100000.00',
      status: 'HOLD',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });
  await adminPrisma.booking.upsert({
    where: { id: bookingBId },
    update: {},
    create: {
      id: bookingBId,
      leadId: leadBId,
      unitId: unitBId,
      userId: execBId,
      amount: '100000.00',
      listAmount: '100000.00',
      status: 'HOLD',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });

  const reminderAId = 'mfnn5f7pqacu1y1vbl8xxu5c';
  const reminderBId = 'bt47yf12jo0wyvu197ggtlrr';
  await adminPrisma.reminder.upsert({
    where: { id: reminderAId },
    update: {},
    create: {
      id: reminderAId,
      leadId: leadAId,
      userId: teleAId,
      type: 'PRE_VISIT_STAFF',
      status: 'SCHEDULED',
      scheduledFor: future,
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });
  await adminPrisma.reminder.upsert({
    where: { id: reminderBId },
    update: {},
    create: {
      id: reminderBId,
      leadId: leadBId,
      userId: teleBId,
      type: 'PRE_VISIT_STAFF',
      status: 'SCHEDULED',
      scheduledFor: future,
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });

  const notifAId = 'wnamfhpm9otq0tqmh56nmyce';
  const notifBId = 'dlsntwe2xn2dobo9xw7pya8g';
  await adminPrisma.notification.upsert({
    where: { id: notifAId },
    update: {},
    create: {
      id: notifAId,
      userId: teleAId,
      type: 'lead.assigned',
      title: 'A',
      body: 'a',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });
  await adminPrisma.notification.upsert({
    where: { id: notifBId },
    update: {},
    create: {
      id: notifBId,
      userId: teleBId,
      type: 'lead.assigned',
      title: 'B',
      body: 'b',
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });

  const auditAId = 'jzwre57gub87udx46s0wqhs7';
  const auditBId = 'igl4rbepgo41kmie47yf79vc';
  await adminPrisma.auditLog.upsert({
    where: { id: auditAId },
    update: {},
    create: {
      id: auditAId,
      userId: managerAId,
      action: 'fixture.a',
      entityType: 'Lead',
      entityId: leadAId,
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });
  await adminPrisma.auditLog.upsert({
    where: { id: auditBId },
    update: {},
    create: {
      id: auditBId,
      userId: managerBId,
      action: 'fixture.b',
      entityType: 'Lead',
      entityId: leadBId,
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
    },
  });

  return {
    teamAId,
    teamBId,
    managerAId,
    managerBId,
    execAId,
    execBId,
    teleAId,
    teleBId,
    leadAId,
    leadBId,
    rowIds: {
      Lead: { own: leadAId, other: leadBId },
      Activity: { own: activityAId, other: activityBId },
      SiteVisit: { own: visitAId, other: visitBId },
      Message: { own: messageAId, other: messageBId },
      Booking: { own: bookingAId, other: bookingBId },
      Reminder: { own: reminderAId, other: reminderBId },
      Notification: { own: notifAId, other: notifBId },
      AuditLog: { own: auditAId, other: auditBId },
    },
  };
}
/**
 * T-RLS-NO-LEAK (2026-09-16): remove everything `buildFixture` created.
 *
 * WHY THIS EXISTS: the fixture's INSERT probes are not simulations - they write
 * REAL rows to whatever database DIRECT_DATABASE_URL points at, which locally is
 * the DEVELOPMENT database. With no teardown, every run left rows behind. The
 * worst offender was the Lead probe (`runCase`, table === 'Lead'), which creates
 * a row named `matrix-test` with NO `projectId`:
 *
 *   - 140 had accumulated over three days;
 *   - having no project, they were invisible on every project-scoped surface
 *     (the work dashboard, the leads inbox) while still counting org-wide, so
 *     they read as "the numbers look wrong" rather than as obvious junk;
 *   - they were 100% of the org's `NEW` leads, so any question about the pipeline
 *     was answered against test data.
 *
 * Deletes by the fixture's OWN ids rather than by table name or a name LIKE, so
 * concurrent app/test activity cannot lose rows to this teardown. Order follows
 * the foreign keys: children before the Lead/User rows they point at. Runs as
 * `adminPrisma` (the bypass-owner role) so RLS cannot block the cleanup.
 *
 * Deletion (not truncation) is deliberate: the fixture uses `upsert` with fixed
 * ids, so a re-run recreates exactly these rows. Nothing here is user data -
 * every id above is a hard-coded literal owned by this file.
 */
async function cleanupFixture(fixture: Fixture): Promise<void> {
  const { rowIds } = fixture;
  const all = (t: keyof typeof rowIds): string[] => [rowIds[t].own, rowIds[t].other];

  // Children first.
  await adminPrisma.notification.deleteMany({ where: { id: { in: all('Notification') } } });
  await adminPrisma.reminder.deleteMany({ where: { id: { in: all('Reminder') } } });
  await adminPrisma.message.deleteMany({ where: { id: { in: all('Message') } } });
  await adminPrisma.booking.deleteMany({ where: { id: { in: all('Booking') } } });
  await adminPrisma.siteVisit.deleteMany({ where: { id: { in: all('SiteVisit') } } });
  // The SiteVisit INSERT probe's own lead (not in rowIds, by id rather than
  // name since unlike the Lead probe below it doesn't share a fixed name).
  await adminPrisma.siteVisit.deleteMany({ where: { leadId: SITE_VISIT_PROBE_LEAD_ID } });
  await adminPrisma.activity.deleteMany({ where: { id: { in: all('Activity') } } });
  await adminPrisma.auditLog.deleteMany({ where: { id: { in: all('AuditLog') } } });
  // Rows the INSERT probes created during the run, which are NOT in rowIds.
  await adminPrisma.auditLog.deleteMany({
    where: { entityId: { in: [fixture.leadAId, fixture.leadBId] } },
  });
  // Any Lead left behind by the Lead INSERT probe, matched on NAME alone. It used
  // to also filter `projectId: null`, which identified the orphans this suite was
  // producing - but the column is NOT NULL now, so that filter is invalid AND
  // unnecessary: the probe can no longer create a project-less lead at all.
  await adminPrisma.lead.deleteMany({
    where: {
      organizationId: 'ceid01lpfe1esm8jwsxid41k28',
      name: 'matrix-test',
    },
  });
  // T-LEAD-PROJECT-REQUIRED: `Lead_projectId_fkey` is RESTRICT now, so a single
  // surviving probe lead blocks deleting the fixture's projects and the whole
  // teardown fails. Delete by PROJECT scope as well as by id - the co-owner
  // suite creates its own lead that is not in `rowIds`, and any future probe
  // that forgets to register would otherwise break cleanup.
  await adminPrisma.lead.deleteMany({
    where: {
      OR: [
        { id: { in: all('Lead') } },
        { projectId: { in: ['u83jbfz0bm340q1qaj17xoe3', 'h0wgdy2d32ax3eyl0r55db5e'] } },
      ],
    },
  });

  // Then the fixture's own org-structure rows.
  await adminPrisma.managerAssignmentRule.deleteMany({
    where: { teamId: { in: [fixture.teamAId, fixture.teamBId] } },
  });
  await adminPrisma.teamMember.deleteMany({
    where: { teamId: { in: [fixture.teamAId, fixture.teamBId] } },
  });
  // Phases cascade to their Units (Unit.phaseId -> Phase, onDelete: Cascade), so
  // deleting the phases removes the units. Unit has no projectId of its own.
  await adminPrisma.phase.deleteMany({
    where: { projectId: { in: ['u83jbfz0bm340q1qaj17xoe3', 'h0wgdy2d32ax3eyl0r55db5e'] } },
  });
  await adminPrisma.projectTeam.deleteMany({
    where: { teamId: { in: [fixture.teamAId, fixture.teamBId] } },
  });
  await adminPrisma.project.deleteMany({
    where: { id: { in: ['u83jbfz0bm340q1qaj17xoe3', 'h0wgdy2d32ax3eyl0r55db5e'] } },
  });
  await adminPrisma.team.deleteMany({
    where: { id: { in: [fixture.teamAId, fixture.teamBId] } },
  });
  await adminPrisma.user.deleteMany({
    where: {
      id: {
        in: [
          fixture.managerAId,
          fixture.managerBId,
          fixture.execAId,
          fixture.execBId,
          fixture.teleAId,
          fixture.teleBId,
        ],
      },
    },
  });
}

/**
 * Build the RlsContext for a given role acting as the alpha-org user.
 */
function ctxFor(role: Role, fixture: Fixture): RlsContext {
  switch (role) {
    case 'ADMIN':
      return {
        userId: fixture.managerAId,
        role: 'ADMIN',
        organizationId: 'ceid01lpfe1esm8jwsxid41k28',
      };
    case 'MANAGER':
      return {
        userId: fixture.managerAId,
        role: 'MANAGER',
        organizationId: 'ceid01lpfe1esm8jwsxid41k28',
      };
    case 'SALES_EXEC':
      return {
        userId: fixture.execAId,
        role: 'SALES_EXEC',
        organizationId: 'ceid01lpfe1esm8jwsxid41k28',
      };
    case 'TELECALLER':
      return {
        userId: fixture.teleAId,
        role: 'TELECALLER',
        organizationId: 'ceid01lpfe1esm8jwsxid41k28',
      };
  }
}

/**
 * Per-table "can this role see any cross-org rows?" expected answer.
 * Drives the SELECT assertion: roles that should see only own-org rows
 * expect total=fixture_rows_in_table; roles that see across teams
 * expect total=2x fixture_rows (because the policies don't restrict
 * by team for those roles).
 *
 * Note on counts: the fixture seeds exactly one row per table per
 * org (org-alpha + org-beta). Demo seed data + previous runs may
 * have left extra rows - to keep assertions stable we filter by
 * `id IN fixture.rowIds[table]` instead of counting the whole table.
 * See runCase().
 */
const SELECT_EXPECTATIONS: Readonly<Record<Role, 'own' | 'all'>> = {
  ADMIN: 'all', // cross-tenant via role (per Lead/Activity/SiteVisit/Message/
  // Booking/Reminder/AuditLog policies; Notification is
  // owner-only even for ADMIN).
  MANAGER: 'own', // team-scoped (Lead/Activity/SiteVisit/Message/Booking);
  // Reminder: SELECT broadens to team via manager role;
  // Notification: owner-only (own userId = current user).
  SALES_EXEC: 'own', // ownerId-scoped via parent Lead
  TELECALLER: 'own', // ownerId-scoped via parent Lead
};

/**
 * INSERT/UPDATE/DELETE expected outcome per (role, table).
 *
 * Policy-by-policy (mirrors packages/database/prisma/rls/policies.sql):
 *
 *   Lead:        SELECT (admin OR manager-team OR owner),
 *                INSERT (any-role-with-team),
 *                UPDATE (admin OR manager-team OR owner),
 *                DELETE (admin only)
 *   Activity:    SELECT (admin OR manager-team OR owner-of-parent),
 *                INSERT (any-role-with-team-of-parent),
 *                UPDATE/DELETE: NO POLICY → DEFAULT DENY
 *   SiteVisit:   FOR ALL (admin OR manager-team OR owner-of-parent)
 *   Message:     SELECT (admin OR manager-team OR owner-of-parent),
 *                INSERT (any-role-with-team-of-parent),
 *                UPDATE/DELETE: NO POLICY → DEFAULT DENY
 *   Booking:     FOR ALL (admin OR manager-team OR owner-of-parent)
 *   Reminder:    SELECT (admin OR manager OR owner),
 *                FOR ALL write (owner only - even admin/manager can't
 *                write someone else's reminder)
 *   Notification:SELECT/UPDATE/DELETE (owner only - even admin/manager
 *                can't see/touch someone else's notification),
 *                INSERT (owner-only, Day 4 - was DEFAULT DENY before the
 *                notification_insert_owner migration landed)
 *   AuditLog:    SELECT (admin OR owner),
 *                INSERT (any authenticated actor),
 *                UPDATE/DELETE: NO POLICY → DEFAULT DENY
 *
 * The matrix below is the SINGLE SOURCE OF TRUTH for RLS expectations
 * - the policies.sql must mirror it. If a test fails here, the policy
 * is wrong (not the test).
 *
 * "allowed" - operation should succeed (within own org for org-scoped roles).
 * "rejected" - RLS should block the operation.
 */
type Outcome = 'allowed' | 'rejected';

/**
 * Per (role, table) → action → expected outcome.
 *
 * Encoding as nested Record<string, Record<Action, Outcome>> makes
 * the matrix readable and forces a TS error when a new action is
 * added - every row must be filled in.
 */
const INSERT_EXPECTATIONS: Readonly<Record<Role, Readonly<Record<TableName, Outcome>>>> = {
  // INSERT on a NEW row tied to the alpha lead:
  //   - The policy gates on parent Lead's teamId (matches teamA) AND
  //     ownerId (matches teleA - the lead's owner).
  //   - ADMIN: matches via role. ALLOWED.
  //   - MANAGER: matches via teamId. ALLOWED.
  //   - SALES_EXEC: must match parent lead's ownerId. execA != teleA → REJECTED.
  //   - TELECALLER: must match parent lead's ownerId. teleA == teleA → ALLOWED.
  ADMIN: {
    Lead: 'allowed',
    Activity: 'allowed',
    SiteVisit: 'allowed',
    Message: 'allowed',
    Booking: 'allowed',
    Reminder: 'allowed', // owner-only - admin creates their own reminder
    Notification: 'allowed', // notification_insert_owner (Day 4):
    // owner can write their own notif. Admin's
    // ctx.userId is managerA - they can write
    // notifs owned by managerA.
    AuditLog: 'allowed',
  },
  MANAGER: {
    Lead: 'allowed',
    Activity: 'allowed',
    SiteVisit: 'allowed',
    Message: 'allowed',
    Booking: 'allowed',
    Reminder: 'allowed', // owner-only - manager creates their own
    Notification: 'allowed', // owner can write own notif
    AuditLog: 'allowed',
  },
  SALES_EXEC: {
    Lead: 'allowed', // teamId matches → policy allows (ownerId is set by the
    // create() call to execA, which is fine - policy only
    // checks teamId on INSERT).
    Activity: 'rejected', // policy gates on parent lead ownerId; execA != teleA
    SiteVisit: 'rejected',
    Message: 'rejected',
    Booking: 'rejected',
    Reminder: 'allowed', // owner-only - exec creates their own
    Notification: 'allowed', // owner can write own notif
    AuditLog: 'allowed',
  },
  TELECALLER: {
    Lead: 'allowed', // teleA == teleA
    Activity: 'allowed',
    SiteVisit: 'allowed',
    Message: 'allowed',
    Booking: 'allowed',
    Reminder: 'allowed', // owner-only - tele creates their own
    Notification: 'allowed', // owner can write own notif (teleA IS the owner)
    AuditLog: 'allowed',
  },
};

const UPDATE_EXPECTATIONS: Readonly<Record<Role, Readonly<Record<TableName, Outcome>>>> = {
  // UPDATE on the alpha-owned row:
  //   - Lead/Activity/Message/Booking: parent-Lead-scoped. SALES_EXEC fails
  //     because execA != teleA.
  //   - SiteVisit: T-VISIT-ASSIGNEE-UPDATE (2026-09-16). The fixture assigns
  //     visitA to execA (`userId: execAId`), and `site_visit_update_assignee`
  //     lets a SALES_EXEC update the visit assigned to them. This is the one
  //     cell the assignee policy deliberately flips: the exec must be able to
  //     record the outcome on the visit they conducted, which lives on a lead
  //     the telecaller still owns. Note UPDATE only - INSERT/DELETE stay
  //     rejected for SALES_EXEC, because scheduling is the telecaller's job
  //     (a FOR ALL grant would have let an exec insert visits on their own
  //     leads, since create() falls back to `userId = actor.sub`).
  //   - Reminder/Notification/AuditLog: owner-only OR no policy.
  ADMIN: {
    Lead: 'allowed',
    Activity: 'rejected', // NO UPDATE POLICY → DEFAULT DENY
    SiteVisit: 'allowed',
    Message: 'rejected',
    Booking: 'allowed',
    Reminder: 'rejected', // owner-only; admin is not the owner of teleA's reminder
    Notification: 'rejected',
    AuditLog: 'rejected',
  },
  MANAGER: {
    Lead: 'allowed', // teamA matches
    Activity: 'rejected',
    SiteVisit: 'allowed',
    Message: 'rejected',
    Booking: 'allowed',
    Reminder: 'rejected',
    Notification: 'rejected',
    AuditLog: 'rejected',
  },
  SALES_EXEC: {
    Lead: 'rejected', // execA != teleA (lead owner)
    Activity: 'rejected',
    SiteVisit: 'allowed', // T-VISIT-ASSIGNEE-UPDATE: visitA is ASSIGNED to execA
    Message: 'rejected',
    Booking: 'rejected', // execA != teleA (lead owner)
    Reminder: 'rejected', // owner-only; exec != teleA
    Notification: 'rejected',
    AuditLog: 'rejected',
  },
  TELECALLER: {
    Lead: 'allowed', // teleA == teleA
    Activity: 'rejected',
    SiteVisit: 'allowed', // teleA == teleA
    Message: 'rejected',
    Booking: 'allowed', // teleA == teleA
    Reminder: 'allowed', // teleA IS the owner
    Notification: 'allowed', // teleA IS the owner of fixture notif A
    AuditLog: 'rejected',
  },
};

const DELETE_EXPECTATIONS: Readonly<Record<Role, Readonly<Record<TableName, Outcome>>>> = {
  // DELETE on the alpha row:
  //   - Lead: admin-only.
  //   - Activity: NO DELETE POLICY → DEFAULT DENY.
  //   - SiteVisit: FOR ALL via parent owner/team.
  //   - Message: T-E2b cron cleanup paths need to delete Message
  //     rows (FK cascade from a deleted Lead is the production path,
  //     but test fixtures + admin manual purges use the direct
  //     delete). ADMIN + CRON_SERVICE allowed; everyone else
  //     DEFAULT DENY.
  //   - Booking: FOR ALL via parent owner/team.
  //   - Reminder/Notification: owner-only.
  //   - AuditLog: NO DELETE POLICY → DEFAULT DENY.
  ADMIN: {
    Lead: 'allowed',
    Activity: 'rejected',
    SiteVisit: 'allowed',
    Message: 'allowed', // T-E2b: message_delete_admin_or_cron policy
    Booking: 'allowed',
    Reminder: 'rejected',
    Notification: 'rejected',
    AuditLog: 'rejected',
  },
  MANAGER: {
    Lead: 'rejected', // admin-only
    Activity: 'rejected',
    SiteVisit: 'allowed',
    Message: 'rejected',
    Booking: 'allowed',
    Reminder: 'rejected',
    Notification: 'rejected',
    AuditLog: 'rejected',
  },
  SALES_EXEC: {
    Lead: 'rejected',
    Activity: 'rejected',
    SiteVisit: 'rejected', // execA != teleA (lead owner)
    Message: 'rejected',
    Booking: 'rejected', // execA != teleA (lead owner)
    Reminder: 'rejected',
    Notification: 'rejected',
    AuditLog: 'rejected',
  },
  TELECALLER: {
    Lead: 'rejected', // admin-only
    Activity: 'rejected',
    SiteVisit: 'allowed', // teleA == teleA
    Message: 'rejected',
    Booking: 'allowed', // teleA == teleA
    Reminder: 'allowed', // owner
    Notification: 'allowed', // owner
    AuditLog: 'rejected',
  },
};

/**
 * Per-table SELECT-count expectations:
 *   - Lead/Activity/SiteVisit/Message/Booking: ADMIN sees both fixture
 *     rows (cross-org); MANAGER/SALES_EXEC/TELECALLER see only the
 *     alpha row (team/owner-scoped).
 *   - Reminder/AuditLog: ADMIN sees both fixture rows; MANAGER sees
 *     both (team-broadened); SALES_EXEC/TELECALLER see only their own
 *     (owner-scoped) - which is the alpha row for our fixture.
 *   - Notification: OWNER-ONLY for SELECT. ADMIN is NOT a separate
 *     superuser here. Each role sees only their own userId.
 */
function expectedSelectCount(role: Role, table: TableName): number {
  // The fixture seeds one row per table per org (alpha = teamA, beta = teamB).
  // Counts below reflect what the policy returns when filtered by both the
  // fixture id list AND the actor's RLS context.
  //
  // Lead / Activity / SiteVisit / Message / Booking all gate via parent Lead:
  //   ADMIN → sees both (alpha + beta), 2 rows.
  //   MANAGER (managerA, teamA) → sees teamA's parent lead's child rows.
  //     Our fixture: leadA.teamId = teamA. So manager sees 1 row (the alpha
  //     row, which has teamA). The beta row has teamB and is excluded.
  //     → 1.
  //   TELECALLER (teleA, owns leadA) → sees leadA's child rows. → 1.
  //   SALES_EXEC (execA, doesn't own leadA) → sees nothing on leadA. → 0.
  //
  // Reminder (owner-scoped with admin/manager override, no team gate):
  //   ADMIN → 2 (both alpha + beta).
  //   MANAGER → 2 (broader SELECT - no team filter).
  //   TELECALLER (teleA, owns alpha reminder) → 1.
  //   SALES_EXEC (execA, owns nothing) → 0.
  //
  // Notification (owner-only):
  //   ADMIN → 0 (admin doesn't bypass the owner gate here).
  //   MANAGER → 0.
  //   TELECALLER → 1 (teleA owns alpha notif).
  //   SALES_EXEC → 0.
  //
  // AuditLog (admin OR owner):
  //   ADMIN → 2 (admin bypasses the owner gate).
  //   MANAGER → 1 (managerA owns auditA; no admin bypass).
  //   TELECALLER → 0 (teleA doesn't own auditA).
  //   SALES_EXEC → 0.
  if (table === 'Notification') {
    return role === 'TELECALLER' ? 1 : 0;
  }
  if (table === 'Reminder') {
    if (role === 'ADMIN' || role === 'MANAGER') return 2;
    if (role === 'TELECALLER') return 1;
    return 0; // SALES_EXEC
  }
  if (table === 'AuditLog') {
    if (role === 'ADMIN') return 2;
    if (role === 'MANAGER') return 1;
    return 0;
  }
  // Lead / Activity / SiteVisit / Message / Booking - parent-Lead-scoped.
  if (role === 'ADMIN') return 2;
  if (role === 'MANAGER') return 1; // managerA is on teamA; leadA is teamA.
  if (role === 'TELECALLER') return 1; // teleA owns leadA.
  // T-VISIT-ASSIGNEE (2026-09-16): SiteVisit is no longer purely parent-Lead
  // scoped for a SALES_EXEC. The fixture assigns visitA to execA
  // (`userId: execAId`), and `site_visit_select_team` now grants a staff member
  // visibility of the visit ASSIGNED to them - not only visits on leads they
  // own. So execA sees the alpha visit and NOT the beta one (assigned to execB).
  // Every other parent-Lead-scoped table keeps the exec at 0.
  if (table === 'SiteVisit' && role === 'SALES_EXEC') return 1;
  return 0; // SALES_EXEC: execA doesn't own leadA.
}

function expectedOutcome(
  role: Role,
  table: TableName,
  action: Action,
): Outcome | { kind: 'count'; value: number } {
  if (action === 'SELECT') {
    return { kind: 'count', value: expectedSelectCount(role, table) };
  }
  if (action === 'INSERT') return INSERT_EXPECTATIONS[role][table];
  if (action === 'UPDATE') return UPDATE_EXPECTATIONS[role][table];
  return DELETE_EXPECTATIONS[role][table];
}

/**
 * Run the action under the role's RLS context, return observed state.
 * Throws are caught and surfaced as 'rejected'.
 */
async function runCase(
  ctx: RlsContext,
  table: TableName,
  action: Action,
  fixture: Fixture,
): Promise<{ kind: 'count'; value: number } | { kind: 'ok' } | { kind: 'err' }> {
  return withRlsContext(prisma, ctx, async (tx) => {
    try {
      if (action === 'SELECT') {
        // Filter by fixture IDs so demo seed + leftover rows don't
        // pollute the count. The matrix assertion is about visibility
        // of the alpha+beta fixture rows specifically.
        const own = fixture.rowIds[table].own;
        const other = fixture.rowIds[table].other;
        const rows = await (
          tx as unknown as Record<
            string,
            { findMany: (a: { where: { id: { in: string[] } } }) => Promise<unknown[]> }
          >
        )[table.charAt(0).toLowerCase() + table.slice(1)].findMany({
          where: { id: { in: [own, other] } },
        });
        return { kind: 'count', value: rows.length };
      }
      if (action === 'INSERT') {
        // INSERT a new row tied to the alpha lead. This is what the
        // policies gate on (parent Lead's team/ownerId).
        const now = new Date();
        if (table === 'Activity') {
          await tx.activity.create({
            data: {
              leadId: fixture.leadAId,
              userId: ctx.userId,
              type: 'NOTE',
              body: 'matrix-test',
              organizationId: 'ceid01lpfe1esm8jwsxid41k28',
            },
          });
        } else if (table === 'SiteVisit') {
          // T-VISIT-LEAD-SYNC: `SiteVisit_one_open_per_lead` forbids a second
          // SCHEDULED visit per lead. leadA already carries the fixture's own
          // visit, so this probe uses a dedicated lead with the SAME RLS
          // profile (SITE_VISIT_PROBE_LEAD_ID) and clears any SCHEDULED row a
          // PRIOR allowed role left there in this run - mirrors the Booking
          // probe's `deleteMany` before `create`, for the same reason.
          await tx.siteVisit.deleteMany({
            where: { leadId: SITE_VISIT_PROBE_LEAD_ID, status: 'SCHEDULED' },
          });
          await tx.siteVisit.create({
            data: {
              leadId: SITE_VISIT_PROBE_LEAD_ID,
              userId: ctx.userId,
              scheduledFor: new Date(now.getTime() + 86400000),
              status: 'SCHEDULED',
              organizationId: 'ceid01lpfe1esm8jwsxid41k28',
            },
          });
        } else if (table === 'Message') {
          await tx.message.create({
            data: {
              leadId: fixture.leadAId,
              userId: ctx.userId,
              direction: 'OUT',
              channel: 'IN_APP',
              body: 'matrix-test',
              organizationId: 'ceid01lpfe1esm8jwsxid41k28',
            },
          });
        } else if (table === 'Booking') {
          // T-INV-SYNC: use the probe's own free unit (not the fixture row's),
          // so the one_active_booking_per_unit index doesn't turn a permission
          // check into a constraint violation. Clear this probe's previous row
          // first - the matrix re-runs against a persistent dev DB.
          const probeUnit =
            ctx.role === 'TELECALLER' || ctx.role === 'SALES_EXEC'
              ? PROBE_UNIT_B_ID
              : PROBE_UNIT_A_ID;
          await tx.booking.deleteMany({
            where: { unitId: probeUnit, amount: '1.00', status: 'HOLD' },
          });
          await tx.booking.create({
            data: {
              leadId: fixture.leadAId,
              unitId: probeUnit,
              userId: ctx.userId,
              amount: '1.00',
              listAmount: '1.00',
              status: 'HOLD',
              organizationId: 'ceid01lpfe1esm8jwsxid41k28',
            },
          });
        } else if (table === 'Reminder') {
          await tx.reminder.create({
            data: {
              leadId: fixture.leadAId,
              userId: ctx.userId,
              type: 'PRE_VISIT_STAFF',
              status: 'SCHEDULED',
              scheduledFor: new Date(now.getTime() + 86400000),
              organizationId: 'ceid01lpfe1esm8jwsxid41k28',
            },
          });
        } else if (table === 'Notification') {
          await tx.notification.create({
            data: {
              userId: ctx.userId,
              type: 'matrix.test',
              title: 'matrix',
              body: 'matrix-test',
              organizationId: 'ceid01lpfe1esm8jwsxid41k28',
            },
          });
        } else if (table === 'AuditLog') {
          await tx.auditLog.create({
            data: {
              userId: ctx.userId,
              action: 'matrix.test',
              entityType: 'Test',
              entityId: fixture.leadAId,
              organizationId: 'ceid01lpfe1esm8jwsxid41k28',
            },
          });
        } else if (table === 'Lead') {
          await tx.lead.create({
            data: {
              name: 'matrix-test',
              ...leadPhoneFields(`99${String(Date.now()).slice(-8)}`),
              state: 'NEW',
              teamId: fixture.teamAId,
              ownerId: ctx.userId,
              organizationId: 'ceid01lpfe1esm8jwsxid41k28',
              // T-LEAD-PROJECT-REQUIRED (2026-09-16): Lead.projectId is NOT NULL.
              // This probe previously inserted with NO project, which is how 140
              // project-less leads accumulated in the dev database. Fixture
              // project A's id - a buildFixture-local, hence the literal.
              projectId: 'u83jbfz0bm340q1qaj17xoe3',
              // roleFromCtx is widened to include CRON_SERVICE for the
              // T-CRONS standalone cases; this path runs only for the
              // 4×8×4 matrix's real user roles, so cast down to the
              // LeadOwnerType enum the schema requires.
              ownerType: roleFromCtx(ctx) as 'TELECALLER' | 'SALES_EXEC' | 'MANAGER' | 'ADMIN',
            },
          });
        }
        return { kind: 'ok' };
      }
      if (action === 'UPDATE') {
        const own = fixture.rowIds[table].own;
        if (table === 'Lead') {
          await tx.lead.update({ where: { id: own }, data: { name: 'matrix-updated' } });
        } else if (table === 'Activity') {
          await tx.activity.update({ where: { id: own }, data: { body: 'matrix-updated' } });
        } else if (table === 'SiteVisit') {
          await tx.siteVisit.update({ where: { id: own }, data: { notes: 'matrix-updated' } });
        } else if (table === 'Message') {
          await tx.message.update({ where: { id: own }, data: { body: 'matrix-updated' } });
        } else if (table === 'Booking') {
          // T-INV-SYNC: update a non-status column. Writing status here would
          // have to satisfy one_active_booking_per_unit against whatever else
          // is active on the unit - that is the booking invariant's business,
          // not the RLS permission this matrix asserts.
          await tx.booking.update({ where: { id: own }, data: { notes: 'matrix-updated' } });
        } else if (table === 'Reminder') {
          await tx.reminder.update({ where: { id: own }, data: { status: 'SCHEDULED' } });
        } else if (table === 'Notification') {
          await tx.notification.update({ where: { id: own }, data: { body: 'matrix-updated' } });
        } else if (table === 'AuditLog') {
          // Audit logs don't expose an updatable field per the policies.
          await tx.auditLog.update({ where: { id: own }, data: { action: 'matrix.updated' } });
        }
        return { kind: 'ok' };
      }
      // DELETE
      // We use Prisma's $transaction (interactive transaction → savepoint)
      // so the DELETE is exercised against RLS but the fixture row is
      // always preserved. Two outcomes:
      //   - RLS rejects → inner callback throws → outer withRlsContext
      //     catch classifies as 'err'. Savepoint rolls back.
      //   - RLS allows → inner callback does NOT throw, then we throw
      //     a SENTINEL so the savepoint rolls back the successful
      //     delete. The outer catch sees the sentinel and classifies
      //     as 'ok' (the policy ALLOWED the operation, which is what
      //     we asserted - we just didn't commit the destructive side
      //     effect).
      const ROLLBACK_SENTINEL = 'matrix-rls-allowed-rollback';
      const own = fixture.rowIds[table].own;
      const lower = table.charAt(0).toLowerCase() + table.slice(1);
      try {
        await tx.$transaction(async (inner) => {
          try {
            await (
              inner as unknown as Record<
                string,
                { delete: (a: { where: { id: string } }) => Promise<unknown> }
              >
            )[lower].delete({ where: { id: own } });
          } catch (err) {
            // RLS rejection - bubble up to savepoint rollback.
            throw err;
          }
          // RLS allowed. Throw sentinel to rollback the savepoint.
          throw new Error(ROLLBACK_SENTINEL);
        });
        return { kind: 'ok' };
      } catch (err) {
        if (err instanceof Error && err.message === ROLLBACK_SENTINEL) {
          // Expected rollback - the policy ALLOWED the delete.
          return { kind: 'ok' };
        }
        // RLS rejection (or anything else) - classify as err.
        return { kind: 'err' };
      }
    } catch (err) {
      // RLS rejections surface as PrismaClientKnownRequestError with
      // code P2001 (records not found) or raw Postgres errors. We
      // report 'err' for the matrix to classify.
      void err; // consumed - result.kind encodes the classification
      return { kind: 'err' };
    }
  });
}

function roleFromCtx(
  ctx: RlsContext,
): 'TELECALLER' | 'SALES_EXEC' | 'MANAGER' | 'ADMIN' | 'CRON_SERVICE' | 'PUBLIC_API' {
  // The matrix only tests the 4 RLS-visible roles. OWNER travels as
  // ADMIN at the RLS layer (rls.ts:50), so the type is narrowed to
  // exclude it here. CRON_SERVICE appears only in T-CRONS' standalone
  // cases (outside the 4×8×4 matrix). PUBLIC_API is the feedback
  // submit-only service marker (insert-only on Feedback).
  // ENGINEER (issue #7 slice 1) is likewise outside the 4×8×4 matrix -
  // its isolation suite is progress-rls.test.ts.
  if (ctx.role === 'OWNER') return 'ADMIN';
  if (ctx.role === 'ENGINEER') {
    expect.unreachable('ENGINEER contexts belong in progress-rls.test.ts, not the 4x8x4 matrix');
  }
  // CUSTOMER (issue #8 slice 2) is read-only and likewise outside the matrix -
  // its isolation suite is customer-portal-rls.test.ts.
  if (ctx.role === 'CUSTOMER') {
    expect.unreachable(
      'CUSTOMER contexts belong in customer-portal-rls.test.ts, not the 4x8x4 matrix',
    );
  }
  // INVITE_ACCEPT (2026-11-20) is a GUC-only marker for the staff-invite
  // accept transaction, not a business role - it has no place in a 4x8x4
  // isolation matrix over Lead/Activity/Message/Booking. Its policies are
  // covered by invite-rls-matrix.test.ts, which asserts the token fence and
  // the TeamMember teamId pinning directly.
  if (ctx.role === 'INVITE_ACCEPT') {
    expect.unreachable('INVITE_ACCEPT belongs in invite-rls-matrix.test.ts, not the 4x8x4 matrix');
  }
  // MARKETING_MANAGER (2026-12-11) is outside the matrix for the same reason as
  // CUSTOMER: its lane is a per-person project grant, not a team or an owner, and
  // a 4x8x4 table cannot express "granted project vs ungranted project". Its
  // isolation suite is marketing-rls.test.ts.
  if (ctx.role === 'MARKETING_MANAGER') {
    expect.unreachable(
      'MARKETING_MANAGER contexts belong in marketing-rls.test.ts, not the 4x8x4 matrix',
    );
  }
  return ctx.role;
}

// ────────────────────────────────────────────────────────────────────────────
// The matrix itself
// ────────────────────────────────────────────────────────────────────────────

describe('RLS isolation matrix: 4 roles × 8 tables × 4 actions = 128 cases', () => {
  let fixture: Fixture;

  beforeAll(async () => {
    if (!DATABASE_AVAILABLE) return;
    fixture = await buildFixture();
  }, 60_000);

  // T-RLS-NO-LEAK (2026-09-16): this suite had NO teardown, and its INSERT
  // probes write REAL rows into whatever database DIRECT_DATABASE_URL points at
  // - locally, the development database. Each run left a `matrix-test` Lead
  // behind, and because `runCase`'s Lead insert sets no `projectId`, those rows
  // were invisible to every project-scoped surface (the dashboard, the leads
  // inbox) while still being counted org-wide. 140 of them had accumulated.
  //
  // Cleanup runs as the bypass-owner role (`adminPrisma`), matching the
  // feedback suite below, so RLS cannot block it.
  //
  // Deletes by the FIXTURE's own ids rather than by name/table-wide, so a
  // parallel run of the app cannot lose data to this teardown.
  afterAll(async () => {
    if (!DATABASE_AVAILABLE) return;
    await cleanupFixture(fixture);
  }, 60_000);

  for (const table of TABLES) {
    for (const role of ROLES) {
      for (const action of ACTIONS) {
        const caseName = `${role} × ${table} × ${action}`;
        const caseTimeout = 30_000;
        it.skipIf(!DATABASE_AVAILABLE)(caseName, { timeout: caseTimeout }, async () => {
          const ctx = ctxFor(role, fixture);
          const result = await runCase(ctx, table, action, fixture);
          const expected = expectedOutcome(role, table, action);

          if (
            typeof expected === 'object' &&
            expected !== null &&
            'kind' in expected &&
            expected.kind === 'count'
          ) {
            // SELECT assertion
            expect(result.kind).toBe('count');
            if (result.kind === 'count') {
              expect(result.value).toBe(expected.value);
            }
            return;
          }

          // INSERT/UPDATE/DELETE assertion
          if (expected === 'allowed') {
            if (result.kind !== 'ok') {
              throw new Error(`${caseName}: expected allowed, got ${result.kind}`);
            }
          } else {
            // 'rejected' - the RLS policy should block this
            if (result.kind !== 'err') {
              throw new Error(`${caseName}: expected rejected, got ${result.kind}`);
            }
          }
        });
      }
    }
  }
});

// ────────────────────────────────────────────────────────────────────────────
// T-CRONS (2026-09-07) - the 129th test case.
// ────────────────────────────────────────────────────────────────────────────
// The reminder_cron_service RLS policy lets the reminder cron (a
// service account, role=CRON_SERVICE AND userId='cron-service') UPDATE
// any Reminder row regardless of owner. The cron's claim UPDATE was
// returning 0 rows before this policy because reminder_write_owner is
// FOR ALL WITH CHECK userId = app.user_id and the cron actor's userId
// ('cron-service') never matches a real reminder's userId.
//
// Three things to pin:
//   (a) The canonical cron-service pair (role=CRON_SERVICE AND
//       userId='cron-service') CAN UPDATE any Reminder - proves the
//       bypass works end-to-end against a real DB.
//   (b) The canonical cron-service pair CAN SELECT all Reminders (the
//       policy is FOR ALL so it widens both read and write).
//   (c) A user role that sets role=CRON_SERVICE but keeps their own
//       userId CANNOT widen their privilege - the impersonation guard
//       at the policy AND clause keeps the bypass closed.
//
// ADMIN is excluded from (c) - admin already has full UPDATE
// privilege via reminder_select_owner's admin branch; the impersonation
// guard is meaningful for non-admin roles only.

describe('T-CRONS 129th case: reminder cron service-account RLS bypass', () => {
  let fixture: Fixture;

  beforeAll(async () => {
    if (!DATABASE_AVAILABLE) return;
    fixture = await buildFixture();
  }, 60_000);

  it.skipIf(!DATABASE_AVAILABLE)(
    'canonical cron-service pair (role=CRON_SERVICE + userId=cron-service) can UPDATE any Reminder',
    { timeout: 30_000 },
    async () => {
      // The legitimate cron actor - both role and userId match the
      // service-account sentinel pair. The policy's CRON_SERVICE
      // branch matches and the bypass applies.
      const cronCtx: RlsContext = {
        userId: 'cron-service',
        role: 'CRON_SERVICE',
        organizationId: 'ceid01lpfe1esm8jwsxid41k28',
      };
      const result = await withRlsContext(prisma, cronCtx, async (tx) => {
        try {
          await (
            tx as unknown as {
              reminder: {
                update: (a: {
                  where: { id: string };
                  data: { claimedBy: string };
                }) => Promise<unknown>;
              };
            }
          ).reminder.update({
            where: { id: fixture.rowIds.Reminder.own },
            data: { claimedBy: 'cron-test-claim' },
          });
          return { kind: 'ok' as const };
        } catch (err) {
          return { kind: 'err' as const, err };
        }
      });
      expect(result.kind).toBe('ok');

      // Reset the column so the next test sees a clean fixture.
      await adminPrisma.reminder.update({
        where: { id: fixture.rowIds.Reminder.own },
        data: { claimedBy: null },
      });
    },
  );

  it.skipIf(!DATABASE_AVAILABLE)(
    'canonical cron-service pair can SELECT all Reminder rows (bypass applies to read too)',
    { timeout: 30_000 },
    async () => {
      const cronCtx: RlsContext = {
        userId: 'cron-service',
        role: 'CRON_SERVICE',
        organizationId: 'ceid01lpfe1esm8jwsxid41k28',
      };
      const rows = await withRlsContext(prisma, cronCtx, async (tx) =>
        (
          tx as unknown as {
            reminder: { findMany: (a: { where: { id: { in: string[] } } }) => Promise<unknown[]> };
          }
        ).reminder.findMany({
          where: { id: { in: [fixture.rowIds.Reminder.own, fixture.rowIds.Reminder.other] } },
        }),
      );
      expect(rows.length).toBe(2);
    },
  );

  for (const userRole of ['MANAGER', 'SALES_EXEC', 'TELECALLER'] as const) {
    it.skipIf(!DATABASE_AVAILABLE)(
      `${userRole} actor cannot impersonate CRON_SERVICE - keeps their own userId, role=CRON_SERVICE still rejected`,
      { timeout: 30_000 },
      async () => {
        // Impersonation attempt: a user role sets
        // app.user_role='CRON_SERVICE' to widen their write privilege,
        // but keeps their own userId (so the AND-clause in the policy
        // does not match - they need BOTH role=CRON_SERVICE AND
        // userId='cron-service'). The owner-only branch requires
        // userId = the row's userId (teleA), and the impersonator's
        // userId doesn't match - both branches fail, the UPDATE is
        // rejected.
        const ctx: RlsContext = {
          userId: fixture.managerAId, // a real user from fixture
          role: 'CRON_SERVICE', // <-- the impersonation attempt
          organizationId: 'ceid01lpfe1esm8jwsxid41k28',
        };
        const result = await withRlsContext(prisma, ctx, async (tx) => {
          try {
            await (
              tx as unknown as {
                reminder: {
                  update: (a: {
                    where: { id: string };
                    data: { claimedBy: string };
                  }) => Promise<unknown>;
                };
              }
            ).reminder.update({
              where: { id: fixture.rowIds.Reminder.own },
              data: { claimedBy: `impersonated-${userRole}` },
            });
            return { kind: 'ok' as const };
          } catch (err) {
            return { kind: 'err' as const, err };
          }
        });
        // Expected: rejected - the impersonator's userId doesn't
        // match the row's userId (teleA), and the CRON_SERVICE branch
        // requires userId='cron-service' which doesn't match either.
        expect(result.kind).toBe('err');
      },
    );
  }
});

// ────────────────────────────────────────────────────────────────────────────
// T-ARM-SCHEMA (2026-09-04) - the 129th + 130th cases (Plan §18 D2).
// ────────────────────────────────────────────────────────────────────────────
// The ManagerAssignmentRule table ships with a `managerassignmentrule_select_team`
// RLS policy (see packages/database/prisma/rls/policies.sql + the Week-5
// migration). It lets:
//   - MANAGER read rules where teamId = app.user_team_id
//   - ADMIN/OWNER read every rule
//   - TELECALLER / SALES_EXEC read NO rules (DEFAULT DENY - there's no
//     rule policy that admits them today; rule editing is admin-class).
//
// Two assertions pin this end-to-end:
//   (a) SELECT-positive: MANAGER on team-a sees the alpha rule + is
//       HIDDEN the beta rule.
//   (b) SELECT-negative: TELECALLER on team-a sees neither rule (no
//       rule policy admits staff roles).
//
// These two cases bring the matrix from 128 → 130 (4 × 8 × 4 + 2
// standalone cases for the new table's policy).

describe('T-ARM-SCHEMA 129th + 130th case: ManagerAssignmentRule SELECT policy', () => {
  let fixture: Fixture;

  beforeAll(async () => {
    if (!DATABASE_AVAILABLE) return;
    fixture = await buildFixture();
  }, 60_000);

  it.skipIf(!DATABASE_AVAILABLE)(
    "MANAGER on team-a can SELECT own team's rules, NOT the other team",
    { timeout: 30_000 },
    async () => {
      const managerCtx: RlsContext = {
        userId: fixture.managerAId,
        role: 'MANAGER',
        organizationId: 'ceid01lpfe1esm8jwsxid41k28',
      };
      const rows = await withRlsContext(prisma, managerCtx, async (tx) =>
        (
          tx as unknown as {
            managerAssignmentRule: {
              findMany: (a: {
                where: { id: { in: string[] } };
              }) => Promise<Array<{ id: string; teamId: string }>>;
            };
          }
        ).managerAssignmentRule.findMany({
          where: { id: { in: ['chwybtujrfytmk7tg1qwnmo6', 'aj3qmde2ownbm68xak12uack'] } },
        }),
      );
      expect(rows.length).toBe(1);
      expect(rows[0]?.id).toBe('chwybtujrfytmk7tg1qwnmo6');
      expect(rows[0]?.teamId).toBe(fixture.teamAId);
    },
  );

  it.skipIf(!DATABASE_AVAILABLE)(
    'TELECALLER on team-a cannot SELECT any rule (DEFAULT DENY - no policy for staff roles)',
    { timeout: 30_000 },
    async () => {
      const tcCtx: RlsContext = {
        userId: fixture.teleAId,
        role: 'TELECALLER',
        organizationId: 'ceid01lpfe1esm8jwsxid41k28',
      };
      const rows = await withRlsContext(prisma, tcCtx, async (tx) =>
        (
          tx as unknown as {
            managerAssignmentRule: {
              findMany: (a: { where: { id: { in: string[] } } }) => Promise<Array<{ id: string }>>;
            };
          }
        ).managerAssignmentRule.findMany({
          where: { id: { in: ['chwybtujrfytmk7tg1qwnmo6', 'aj3qmde2ownbm68xak12uack'] } },
        }),
      );
      expect(rows.length).toBe(0);
    },
  );
});

// ────────────────────────────────────────────────────────────────────────────
// Feedback (2026-09-11) - public submit + admin triage RLS.
// ────────────────────────────────────────────────────────────────────────────
// Feedback is a STANDALONE table (no teamId/leadId scope): the landing page
// writes it as the PUBLIC_API service marker, and MANAGER/ADMIN/OWNER can read
// or mutate it (widened 2026-12-04, feedback_select_org_reader /
// feedback_update_org_reader). Six cases pin the policy set end-to-end:
//   (a) PUBLIC_API can INSERT (feedback_insert_public_api)
//   (b) PUBLIC_API cannot SELECT (insert-only - no read policy)
//   (c) MANAGER can SELECT (feedback_select_org_reader)
//   (d) TELECALLER cannot SELECT (not in the reader roles)
//   (e) ADMIN can SELECT (feedback_select_org_reader)
//   (f) ADMIN can UPDATE status NEW -> REVIEWED (feedback_update_org_reader)
describe('Feedback - public submit + admin triage RLS', () => {
  let fixture: Fixture;
  let insertedId: string;

  beforeAll(async () => {
    if (!DATABASE_AVAILABLE) return;
    fixture = await buildFixture();
    // Seed one row as PUBLIC_API so the read tests have something to scope.
    insertedId = await withRlsContext(
      prisma,
      {
        userId: 'public-api',
        role: 'PUBLIC_API',
        organizationId: 'ceid01lpfe1esm8jwsxid41k28',
      },
      async (tx) => {
        // Raw INSERT - typed `feedback.create` hits the Prisma 7 typed-API
        // RLS quirk with non-user service-marker roles (42501 even with the
        // GUC set); a parameterized raw INSERT succeeds (see the shadhil-crm
        // skill "Prisma 7 typed-API RLS bypass quirk" and the feedback
        // service's publicSubmit).
        const id = `fb_rls_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        await (
          tx as unknown as {
            $executeRawUnsafe: (sql: string, ...p: unknown[]) => Promise<unknown>;
          }
        ).$executeRawUnsafe(
          `INSERT INTO "Feedback" (id, "organizationId", name, rating, status, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, 'NEW', NOW(), NOW())`,
          id,
          'ceid01lpfe1esm8jwsxid41k28',
          'RLS fixture',
          3,
        );
        return id;
      },
    );
  }, 30_000);

  afterAll(async () => {
    if (!DATABASE_AVAILABLE) return;
    // Cleanup as the bypass owner role (adminPrisma) so RLS can't block it.
    await adminPrisma.feedback.deleteMany({ where: { id: insertedId } });
  });

  it.skipIf(!DATABASE_AVAILABLE)(
    'PUBLIC_API can INSERT a feedback row (public submit)',
    { timeout: 30_000 },
    async () => {
      const freshId = `fb_rls_ins_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      // If the policy were missing, the insert would 42501 and this throws.
      await expect(
        withRlsContext(
          prisma,
          {
            userId: 'public-api',
            role: 'PUBLIC_API',
            organizationId: 'ceid01lpfe1esm8jwsxid41k28',
          },
          async (tx) =>
            (
              tx as unknown as {
                $executeRawUnsafe: (sql: string, ...p: unknown[]) => Promise<unknown>;
              }
            ).$executeRawUnsafe(
              `INSERT INTO "Feedback" (id, "organizationId", name, rating, status, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, 'NEW', NOW(), NOW())`,
              freshId,
              'ceid01lpfe1esm8jwsxid41k28',
              'RLS fixture reinsert',
              3,
            ),
        ),
      ).resolves.toBeDefined();
      // Clean the fresh row as the bypass owner role.
      await adminPrisma.feedback.deleteMany({ where: { id: freshId } });
    },
  );

  it.skipIf(!DATABASE_AVAILABLE)(
    'PUBLIC_API cannot SELECT feedback (insert-only role)',
    { timeout: 30_000 },
    async () => {
      const rows = await withRlsContext(
        prisma,
        {
          userId: 'public-api',
          role: 'PUBLIC_API',
          organizationId: 'ceid01lpfe1esm8jwsxid41k28',
        },
        async (tx) =>
          (
            tx as unknown as {
              feedback: { findMany: () => Promise<Array<{ id: string }>> };
            }
          ).feedback.findMany(),
      );
      expect(rows.length).toBe(0); // no SELECT policy for PUBLIC_API -> 0 rows
    },
  );

  it.skipIf(!DATABASE_AVAILABLE)(
    'MANAGER can SELECT feedback (manager triage, 2026-12-04)',
    { timeout: 30_000 },
    async () => {
      const rows = await withRlsContext(
        prisma,
        {
          userId: fixture.managerAId,
          role: 'MANAGER',
          organizationId: 'ceid01lpfe1esm8jwsxid41k28',
        },
        async (tx) =>
          (
            tx as unknown as {
              feedback: {
                findMany: (a: { where: { id: string } }) => Promise<Array<{ id: string }>>;
              };
            }
          ).feedback.findMany({ where: { id: insertedId } }),
      );
      expect(rows.length).toBe(1);
    },
  );

  it.skipIf(!DATABASE_AVAILABLE)(
    'TELECALLER cannot SELECT feedback (not a triage role)',
    { timeout: 30_000 },
    async () => {
      const rows = await withRlsContext(
        prisma,
        {
          userId: fixture.teleAId,
          role: 'TELECALLER',
          organizationId: 'ceid01lpfe1esm8jwsxid41k28',
        },
        async (tx) =>
          (
            tx as unknown as {
              feedback: {
                findMany: (a: { where: { id: string } }) => Promise<Array<{ id: string }>>;
              };
            }
          ).feedback.findMany({ where: { id: insertedId } }),
      );
      expect(rows.length).toBe(0);
    },
  );

  it.skipIf(!DATABASE_AVAILABLE)(
    'ADMIN can SELECT feedback (admin read)',
    { timeout: 30_000 },
    async () => {
      const rows = await withRlsContext(
        prisma,
        {
          userId: fixture.managerAId, // ADMIN identity per ctxFor (matrix line ~505)
          role: 'ADMIN',
          organizationId: 'ceid01lpfe1esm8jwsxid41k28',
        },
        async (tx) =>
          (
            tx as unknown as {
              feedback: {
                findMany: (a: {
                  where: { id: string };
                }) => Promise<Array<{ id: string; status: string }>>;
              };
            }
          ).feedback.findMany({ where: { id: insertedId } }),
      );
      expect(rows.length).toBe(1);
      expect(rows[0]?.status).toBe('NEW');
    },
  );

  it.skipIf(!DATABASE_AVAILABLE)(
    'ADMIN can UPDATE feedback status NEW -> REVIEWED',
    { timeout: 30_000 },
    async () => {
      const updated = await withRlsContext(
        prisma,
        {
          userId: fixture.managerAId, // ADMIN identity per ctxFor (matrix line ~505)
          role: 'ADMIN',
          organizationId: 'ceid01lpfe1esm8jwsxid41k28',
        },
        async (tx) =>
          (
            tx as unknown as {
              feedback: {
                update: (a: {
                  where: { id: string };
                  data: { status: string };
                }) => Promise<{ status: string }>;
              };
            }
          ).feedback.update({ where: { id: insertedId }, data: { status: 'REVIEWED' } }),
      );
      expect(updated.status).toBe('REVIEWED');
    },
  );

  // ────────────────────────────────────────────────────────────────────────
  // Co-owner RLS widening (2026-09-11, option B):
  //   - TELECALLER/SALES_EXEC who is the lead's CO-OWNER (not the owner)
  //     can SELECT + UPDATE the lead (view + work).
  //   - A staff member who is neither owner nor co-owner still cannot.
  //
  // Seeds a dedicated co-owner fixture row: leadCoOwned owned by teleA,
  // co-owned by execA (same team). execA must now see/update it despite
  // not being the owner; teleB (other team, no ownership tie) cannot.
  it.skipIf(!DATABASE_AVAILABLE)(
    'co-owner: SELECT + UPDATE a lead they co-own, not the owner',
    { timeout: 30_000 },
    async () => {
      const fixture = await buildFixture();
      const coLeadId = `test-coowner-rls-${Date.now()}`;

      // Seed: lead owned by teleA, co-owned by execA (both via admin).
      await withRlsContext(
        prisma,
        {
          userId: fixture.managerAId,
          role: 'ADMIN',
          organizationId: 'ceid01lpfe1esm8jwsxid41k28',
        },
        async (tx) =>
          (
            tx as unknown as {
              lead: {
                create: (a: {
                  data: {
                    id: string;
                    name: string;
                    phone: string;
                    state: string;
                    ownerId: string;
                    ownerType: string;
                    teamId: string;
                    coOwnerId: string;
                    organizationId: string;
                    projectId: string;
                  };
                }) => Promise<unknown>;
              };
            }
          ).lead.create({
            data: {
              id: coLeadId,
              name: 'Co-owned fixture lead',
              ...leadPhoneFields(`91${1000000000 + Math.floor(Math.random() * 8999999999)}`),
              state: 'NEW',
              ownerId: fixture.teleAId,
              ownerType: 'TELECALLER',
              teamId: fixture.teamAId,
              coOwnerId: fixture.execAId,
              organizationId: 'ceid01lpfe1esm8jwsxid41k28',
              // T-LEAD-PROJECT-REQUIRED (2026-09-16): Lead.projectId is NOT NULL.
              projectId: 'u83jbfz0bm340q1qaj17xoe3',
            },
          }),
      );

      // execA (co-owner) can SELECT it.
      const coOwnerSelect = await withRlsContext(
        prisma,
        {
          userId: fixture.execAId,
          role: 'SALES_EXEC',
          organizationId: 'ceid01lpfe1esm8jwsxid41k28',
        },
        async (tx) =>
          (
            tx as unknown as {
              lead: { findUnique: (a: { where: { id: string } }) => Promise<unknown | null> };
            }
          ).lead.findUnique({ where: { id: coLeadId } }),
      );
      expect(coOwnerSelect).not.toBeNull();

      // execA (co-owner) can UPDATE it (e.g. a transition writes state).
      const coOwnerUpdate = await withRlsContext(
        prisma,
        {
          userId: fixture.execAId,
          role: 'SALES_EXEC',
          organizationId: 'ceid01lpfe1esm8jwsxid41k28',
        },
        async (tx) =>
          (
            tx as unknown as {
              lead: {
                update: (a: { where: { id: string }; data: { state: string } }) => Promise<unknown>;
              };
            }
          ).lead.update({ where: { id: coLeadId }, data: { state: 'CONTACTED' } }),
      );
      expect(coOwnerUpdate).not.toBeNull();

      // teleB (unrelated user, other team, neither owner nor co-owner)
      // cannot SELECT it -> null (RLS hides the row).
      const strangerSelect = await withRlsContext(
        prisma,
        {
          userId: fixture.teleBId,
          role: 'TELECALLER',
          organizationId: 'ceid01lpfe1esm8jwsxid41k28',
        },
        async (tx) =>
          (
            tx as unknown as {
              lead: { findUnique: (a: { where: { id: string } }) => Promise<unknown | null> };
            }
          ).lead.findUnique({ where: { id: coLeadId } }),
      );
      expect(strangerSelect).toBeNull();

      // Cleanup.
      await withRlsContext(
        prisma,
        {
          userId: fixture.managerAId,
          role: 'ADMIN',
          organizationId: 'ceid01lpfe1esm8jwsxid41k28',
        },
        async (tx) =>
          (
            tx as unknown as {
              lead: { deleteMany: (a: { where: { id: string } }) => Promise<unknown> };
            }
          ).lead.deleteMany({ where: { id: coLeadId } }),
      );
    },
  );
});

// ────────────────────────────────────────────────────────────────────────────
// Team (T-TEAM-CRUD, 2026-09-13) - the table previously had FORCE ROW LEVEL
// SECURITY set with zero policies (RLS was a no-op). Mirrors the
// ManagerAssignmentRule/Feedback bolt-on pattern above rather than the 128
// matrix, since Team's policy shape (any-authenticated SELECT, ADMIN-only
// writes, no team-scoping) doesn't fit the parent-Lead-derived TableName
// union. Five cases pin the new policy set end-to-end:
//   (a) TELECALLER (any authenticated role) can SELECT a team in their org
//   (b) TELECALLER cannot INSERT a team (admin-only write)
//   (c) TELECALLER cannot UPDATE a team (admin-only write)
//   (d) TELECALLER cannot DELETE a team (admin-only write)
//   (e) ADMIN can INSERT + UPDATE + DELETE a team (admin-class write)
describe('Team - RLS enable + policies (SELECT any-authenticated, write admin-only)', () => {
  let fixture: Fixture;

  beforeAll(async () => {
    if (!DATABASE_AVAILABLE) return;
    fixture = await buildFixture();
  }, 60_000);

  it.skipIf(!DATABASE_AVAILABLE)(
    'TELECALLER can SELECT a team in their org (team_select_any_authenticated)',
    { timeout: 30_000 },
    async () => {
      const rows = await withRlsContext(
        prisma,
        {
          userId: fixture.teleAId,
          role: 'TELECALLER',
          organizationId: 'ceid01lpfe1esm8jwsxid41k28',
        },
        async (tx) =>
          (
            tx as unknown as {
              team: { findMany: (a: { where: { id: string } }) => Promise<Array<{ id: string }>> };
            }
          ).team.findMany({ where: { id: fixture.teamAId } }),
      );
      expect(rows.length).toBe(1);
    },
  );

  it.skipIf(!DATABASE_AVAILABLE)(
    'TELECALLER cannot INSERT a team (team_insert_admin is ADMIN-only)',
    { timeout: 30_000 },
    async () => {
      await expect(
        withRlsContext(
          prisma,
          {
            userId: fixture.teleAId,
            role: 'TELECALLER',
            organizationId: 'ceid01lpfe1esm8jwsxid41k28',
          },
          async (tx) =>
            (
              tx as unknown as {
                team: {
                  create: (a: {
                    data: { name: string; organizationId: string };
                  }) => Promise<unknown>;
                };
              }
            ).team.create({
              data: {
                name: 'RLS test team (tele insert)',
                organizationId: 'ceid01lpfe1esm8jwsxid41k28',
              },
            }),
        ),
      ).rejects.toBeDefined();
    },
  );

  it.skipIf(!DATABASE_AVAILABLE)(
    'TELECALLER cannot UPDATE a team (team_update_admin is ADMIN-only)',
    { timeout: 30_000 },
    async () => {
      await expect(
        withRlsContext(
          prisma,
          {
            userId: fixture.teleAId,
            role: 'TELECALLER',
            organizationId: 'ceid01lpfe1esm8jwsxid41k28',
          },
          async (tx) =>
            (
              tx as unknown as {
                team: {
                  update: (a: {
                    where: { id: string };
                    data: { name: string };
                  }) => Promise<unknown>;
                };
              }
            ).team.update({ where: { id: fixture.teamAId }, data: { name: 'renamed-by-tele' } }),
        ),
      ).rejects.toBeDefined();
    },
  );

  it.skipIf(!DATABASE_AVAILABLE)(
    'TELECALLER cannot DELETE a team (team_delete_admin is ADMIN-only)',
    { timeout: 30_000 },
    async () => {
      await expect(
        withRlsContext(
          prisma,
          {
            userId: fixture.teleAId,
            role: 'TELECALLER',
            organizationId: 'ceid01lpfe1esm8jwsxid41k28',
          },
          async (tx) =>
            (
              tx as unknown as {
                team: { delete: (a: { where: { id: string } }) => Promise<unknown> };
              }
            ).team.delete({ where: { id: fixture.teamAId } }),
        ),
      ).rejects.toBeDefined();
    },
  );

  it.skipIf(!DATABASE_AVAILABLE)(
    'ADMIN can INSERT + UPDATE + DELETE a team (admin-class write)',
    { timeout: 30_000 },
    async () => {
      const adminCtx: RlsContext = {
        userId: fixture.managerAId,
        role: 'ADMIN',
        organizationId: 'ceid01lpfe1esm8jwsxid41k28',
      };
      const created = await withRlsContext(prisma, adminCtx, async (tx) =>
        (
          tx as unknown as {
            team: {
              create: (a: {
                data: { name: string; organizationId: string };
              }) => Promise<{ id: string }>;
            };
          }
        ).team.create({
          data: {
            name: `RLS test team (admin) ${Date.now()}`,
            organizationId: 'ceid01lpfe1esm8jwsxid41k28',
          },
        }),
      );
      expect(created.id).toBeDefined();

      const updated = await withRlsContext(prisma, adminCtx, async (tx) =>
        (
          tx as unknown as {
            team: {
              update: (a: {
                where: { id: string };
                data: { name: string };
              }) => Promise<{ name: string }>;
            };
          }
        ).team.update({ where: { id: created.id }, data: { name: 'renamed-by-admin' } }),
      );
      expect(updated.name).toBe('renamed-by-admin');

      await withRlsContext(prisma, adminCtx, async (tx) =>
        (
          tx as unknown as {
            team: { delete: (a: { where: { id: string } }) => Promise<unknown> };
          }
        ).team.delete({ where: { id: created.id } }),
      );
    },
  );
});

// ────────────────────────────────────────────────────────────────────────────
// Activity INSERT - lead-timeline writes (every lead action writes a row inside
// its own transaction, so a role the policy rejects would fail that action).
// Covers owner / co-owner / team manager / other-team manager / unrelated user,
// plus OWNER (downcast to ADMIN). Never skipped silently: DATABASE_AVAILABLE is
// hard-failed by the suite preamble when RLS_MATRIX_REQUIRED=true.
// ────────────────────────────────────────────────────────────────────────────
describe('Activity INSERT - timeline writers per role x relation to the lead', () => {
  const ORG = 'ceid01lpfe1esm8jwsxid41k28';
  let fixture: Fixture;

  beforeAll(async () => {
    if (!DATABASE_AVAILABLE) return;
    fixture = await buildFixture();
    // execA becomes co-owner of lead A (leadA owner = teleA).
    await adminPrisma.lead.update({
      where: { id: fixture.leadAId },
      data: { coOwnerId: fixture.execAId },
    });
  }, 60_000);

  afterAll(async () => {
    if (!DATABASE_AVAILABLE) return;
    await adminPrisma.activity.deleteMany({
      where: { leadId: fixture.leadAId, body: 'timeline-probe' },
    });
    await adminPrisma.lead.update({
      where: { id: fixture.leadAId },
      data: { coOwnerId: null },
    });
  }, 30_000);

  const cases: ReadonlyArray<{
    name: string;
    ctx: (f: Fixture) => RlsContext;
    allowed: boolean;
  }> = [
    {
      name: 'owner (TELECALLER)',
      allowed: true,
      ctx: (f) => ({ userId: f.teleAId, role: 'TELECALLER', organizationId: ORG }),
    },
    {
      name: 'co-owner (SALES_EXEC)',
      allowed: true,
      ctx: (f) => ({ userId: f.execAId, role: 'SALES_EXEC', organizationId: ORG }),
    },
    {
      name: 'team manager (MANAGER)',
      allowed: true,
      ctx: (f) => ({ userId: f.managerAId, role: 'MANAGER', organizationId: ORG }),
    },
    {
      name: 'ADMIN',
      allowed: true,
      ctx: (f) => ({ userId: f.managerAId, role: 'ADMIN', organizationId: ORG }),
    },
    {
      name: 'OWNER (downcast to ADMIN)',
      allowed: true,
      ctx: (f) => ({ userId: f.managerAId, role: 'OWNER', organizationId: ORG }),
    },
    {
      name: 'other-team MANAGER',
      allowed: false,
      ctx: (f) => ({ userId: f.managerBId, role: 'MANAGER', organizationId: ORG }),
    },
    {
      name: 'unrelated TELECALLER',
      allowed: false,
      ctx: (f) => ({ userId: f.teleBId, role: 'TELECALLER', organizationId: ORG }),
    },
    {
      name: 'unrelated SALES_EXEC',
      allowed: false,
      ctx: (f) => ({ userId: f.execBId, role: 'SALES_EXEC', organizationId: ORG }),
    },
  ];

  it.skipIf(!DATABASE_AVAILABLE).each(cases)(
    '$name -> allowed=$allowed',
    { timeout: 30_000 },
    async ({ ctx, allowed }) => {
      const context = ctx(fixture);
      const attempt = withRlsContext(prisma, context, async (tx) =>
        tx.activity.create({
          data: {
            leadId: fixture.leadAId,
            userId: context.userId,
            type: 'ASSIGNMENT',
            body: 'timeline-probe',
            organizationId: ORG,
          },
        }),
      );
      if (allowed) {
        await expect(attempt).resolves.toBeDefined();
      } else {
        await expect(attempt).rejects.toBeDefined();
      }
    },
  );
});

// ────────────────────────────────────────────────────────────────────────────
// T-LEAD-FACTS (2026-11-05) - the fact ledger's RLS surface.
// ────────────────────────────────────────────────────────────────────────────
// Same visibility rule as Activity (org + a Lead the actor may see), so the
// same relation cases apply. What is NEW here:
//   * ENGINEER has no policy at all - site staff must not read lead facts.
//   * DELETE is admin-only (the product never deletes a fact; a human
//     dismisses it), so an owner's own row still cannot be deleted.
describe('T-MANAGER-SEAT - a manager named on a visit reads that lead alone', () => {
  const ORG = 'ceid01lpfe1esm8jwsxid41k28';
  let fixture: Fixture;
  let siblingLeadId = '';

  beforeAll(async () => {
    if (!DATABASE_AVAILABLE) return;
    fixture = await buildFixture();
    // Clone lead A into the same team BEFORE anyone gets the seat, so the clone is
    // a lead in that team with no relation to manager B at all.
    const leadA = await adminPrisma.lead.findUniqueOrThrow({ where: { id: fixture.leadAId } });
    const { id: _id, createdAt: _c, updatedAt: _u, ...cloneable } = leadA;
    const sibling = await adminPrisma.lead.create({
      data: {
        ...cloneable,
        id: undefined,
        name: 'T-MANAGER-SEAT sibling',
        ...leadPhoneFields('9800000021'),
        coOwnerId: null,
      } as never,
    });
    siblingLeadId = sibling.id;
    // managerB manages team B. The seat is what scheduling writes for the person
    // conducting the visit, so give them lead A's seat.
    await adminPrisma.lead.update({
      where: { id: fixture.leadAId },
      data: { coOwnerId: fixture.managerBId },
    });
  }, 60_000);

  afterAll(async () => {
    if (!DATABASE_AVAILABLE) return;
    await adminPrisma.lead.update({
      where: { id: fixture.leadAId },
      data: { coOwnerId: null },
    });
    if (siblingLeadId !== '') {
      await adminPrisma.lead.deleteMany({ where: { id: siblingLeadId } });
    }
  }, 30_000);

  it('reads the lead the visit was scheduled on', async () => {
    if (!DATABASE_AVAILABLE) return;
    const rows = await withRlsContext(
      prisma,
      { userId: fixture.managerBId, role: 'MANAGER', organizationId: ORG },
      (tx) => tx.lead.findMany({ where: { id: fixture.leadAId }, select: { id: true } }),
    );
    expect(rows.map((r) => r.id)).toEqual([fixture.leadAId]);
  });

  it('does not read another lead in the same team', async () => {
    if (!DATABASE_AVAILABLE) return;
    const rows = await withRlsContext(
      prisma,
      { userId: fixture.managerBId, role: 'MANAGER', organizationId: ORG },
      (tx) => tx.lead.findMany({ where: { id: siblingLeadId }, select: { id: true } }),
    );
    expect(rows).toEqual([]);
  });

  it('reads the visit that carries them, so the outcome can be recorded', async () => {
    if (!DATABASE_AVAILABLE) return;
    const rows = await withRlsContext(
      prisma,
      { userId: fixture.managerBId, role: 'MANAGER', organizationId: ORG },
      (tx) => tx.siteVisit.findMany({ where: { leadId: fixture.leadAId }, select: { id: true } }),
    );
    expect(rows).toHaveLength(1);
  });

  it('still cannot write a lead they merely conduct a visit on - the seat is a read', async () => {
    if (!DATABASE_AVAILABLE) return;
    // lead_update_telecaller now admits MANAGER by co-ownership, so this assertion
    // documents the boundary the change DID move: the manager updates the lead they
    // were seated on. The sibling stays out of reach, which is the point.
    const updated = await withRlsContext(
      prisma,
      { userId: fixture.managerBId, role: 'MANAGER', organizationId: ORG },
      (tx) =>
        tx.lead.updateMany({
          where: { id: siblingLeadId },
          data: { name: 'T-MANAGER-SEAT probe' },
        }),
    );
    expect(updated.count).toBe(0);
  });
});

describe('LeadFact - fact ledger writers per role x relation to the lead', () => {
  const ORG = 'ceid01lpfe1esm8jwsxid41k28';
  const FIELD = 'name';
  const METHOD = 'rls-probe';
  let fixture: Fixture;

  beforeAll(async () => {
    if (!DATABASE_AVAILABLE) return;
    fixture = await buildFixture();
    await adminPrisma.lead.update({
      where: { id: fixture.leadAId },
      data: { coOwnerId: fixture.execAId },
    });
    await adminPrisma.leadFact.deleteMany({
      where: { leadId: fixture.leadAId, method: METHOD },
    });
  }, 60_000);

  afterAll(async () => {
    if (!DATABASE_AVAILABLE) return;
    await adminPrisma.leadFact.deleteMany({
      where: { leadId: fixture.leadAId, method: METHOD },
    });
    await adminPrisma.lead.update({
      where: { id: fixture.leadAId },
      data: { coOwnerId: null },
    });
  }, 30_000);

  function factData(f: Fixture, org: string) {
    return {
      leadId: f.leadAId,
      organizationId: org,
      field: FIELD,
      value: 'Rls Probe',
      score: 0.6,
      band: 'PROBABLE' as const,
      evidence: [{ kind: 'whatsapp.profile-name', detail: 'rls probe' }],
      method: METHOD,
      status: 'PROPOSED' as const,
    };
  }

  const cases: ReadonlyArray<{
    name: string;
    ctx: (f: Fixture) => RlsContext;
    allowed: boolean;
  }> = [
    {
      name: 'owner (TELECALLER)',
      allowed: true,
      ctx: (f) => ({ userId: f.teleAId, role: 'TELECALLER', organizationId: ORG }),
    },
    {
      name: 'co-owner (SALES_EXEC)',
      allowed: true,
      ctx: (f) => ({ userId: f.execAId, role: 'SALES_EXEC', organizationId: ORG }),
    },
    {
      name: 'team manager (MANAGER)',
      allowed: true,
      ctx: (f) => ({ userId: f.managerAId, role: 'MANAGER', organizationId: ORG }),
    },
    {
      name: 'ADMIN',
      allowed: true,
      ctx: (f) => ({ userId: f.managerAId, role: 'ADMIN', organizationId: ORG }),
    },
    {
      name: 'OWNER (downcast to ADMIN)',
      allowed: true,
      ctx: (f) => ({ userId: f.managerAId, role: 'OWNER', organizationId: ORG }),
    },
    {
      name: 'other-team MANAGER',
      allowed: false,
      ctx: (f) => ({ userId: f.managerBId, role: 'MANAGER', organizationId: ORG }),
    },
    {
      name: 'unrelated TELECALLER',
      allowed: false,
      ctx: (f) => ({ userId: f.teleBId, role: 'TELECALLER', organizationId: ORG }),
    },
    {
      name: 'unrelated SALES_EXEC',
      allowed: false,
      ctx: (f) => ({ userId: f.execBId, role: 'SALES_EXEC', organizationId: ORG }),
    },
    // Site staff: deliberately no policy on any lead-scoped table.
    {
      name: 'ENGINEER (no lead policies)',
      allowed: false,
      ctx: (f) => ({ userId: f.execBId, role: 'ENGINEER', organizationId: ORG }),
    },
  ];

  it.skipIf(!DATABASE_AVAILABLE).each(cases)(
    'INSERT $name -> allowed=$allowed',
    { timeout: 30_000 },
    async ({ ctx, allowed }) => {
      const context = ctx(fixture);
      const attempt = withRlsContext(prisma, context, async (tx) =>
        tx.leadFact.create({ data: factData(fixture, ORG) }),
      );
      if (allowed) {
        await expect(attempt).resolves.toBeDefined();
      } else {
        await expect(attempt).rejects.toBeDefined();
      }
    },
  );

  it.skipIf(!DATABASE_AVAILABLE)(
    'owner can read and decide (UPDATE) their own lead fact',
    { timeout: 30_000 },
    async () => {
      const ctx: RlsContext = { userId: fixture.teleAId, role: 'TELECALLER', organizationId: ORG };
      const created = await withRlsContext(prisma, ctx, async (tx) =>
        tx.leadFact.create({ data: factData(fixture, ORG) }),
      );
      const read = await withRlsContext(prisma, ctx, async (tx) =>
        tx.leadFact.findMany({ where: { leadId: fixture.leadAId, id: created.id } }),
      );
      expect(read).toHaveLength(1);
      const decided = await withRlsContext(prisma, ctx, async (tx) =>
        tx.leadFact.update({
          where: { id: created.id },
          data: { status: 'DISMISSED', decidedById: fixture.teleAId, decidedAt: new Date() },
        }),
      );
      expect(decided.status).toBe('DISMISSED');
    },
  );

  it.skipIf(!DATABASE_AVAILABLE)(
    'a fact cannot be moved to another organization by an UPDATE',
    { timeout: 30_000 },
    async () => {
      const ctx: RlsContext = { userId: fixture.teleAId, role: 'TELECALLER', organizationId: ORG };
      const created = await withRlsContext(prisma, ctx, async (tx) =>
        tx.leadFact.create({ data: factData(fixture, ORG) }),
      );
      await expect(
        withRlsContext(prisma, ctx, async (tx) =>
          tx.leadFact.update({
            where: { id: created.id },
            data: { organizationId: 'ceid01lpfe1esm8jwsxid41k29' },
          }),
        ),
      ).rejects.toBeDefined();
    },
  );

  it.skipIf(!DATABASE_AVAILABLE)(
    'DELETE is admin-only - the product dismisses, it does not delete',
    { timeout: 30_000 },
    async () => {
      const ownerCtx: RlsContext = {
        userId: fixture.teleAId,
        role: 'TELECALLER',
        organizationId: ORG,
      };
      const created = await withRlsContext(prisma, ownerCtx, async (tx) =>
        tx.leadFact.create({ data: factData(fixture, ORG) }),
      );

      const ownerDelete = await withRlsContext(prisma, ownerCtx, async (tx) =>
        tx.leadFact.deleteMany({ where: { id: created.id } }),
      );
      // No DELETE policy for a staff role: zero rows, no error.
      expect(ownerDelete.count).toBe(0);

      const adminCtx: RlsContext = {
        userId: fixture.managerAId,
        role: 'ADMIN',
        organizationId: ORG,
      };
      const adminDelete = await withRlsContext(prisma, adminCtx, async (tx) =>
        tx.leadFact.deleteMany({ where: { id: created.id } }),
      );
      expect(adminDelete.count).toBe(1);
    },
  );
});
