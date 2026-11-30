# Production data dry run: the test projects

Read-only. Nothing was deleted, renamed or written. Every number below came from a `SELECT`
against the production database over the SSH tunnel on 2026-11-30, run as the bootstrap
superuser, which is the only role that can see across tenants.

The question was whether the projects named "Test Greens" and "Test Villas" can go. The answer
is no, and the reason matters more than the count.

## The five projects in production

| id                        | name                  | slug                  | created    | verdict                           |
| ------------------------- | --------------------- | --------------------- | ---------- | --------------------------------- |
| szv8hj1cgl743gb8sr8pbtuj  | Test Greens           | test-greens           | 2026-09-05 | **keep**, staff wrote to it today |
| cmuq1oip0000a01li24k18svy | sadsad                | sadsad                | 2026-10-01 | safe to drop                      |
| uo4inf3gya03lyssknswpljq  | Test Villas           | test-villas           | 2026-10-03 | **keep**, staff wrote to it today |
| cmusda8v3000101mnzdsrn0oe | Shadhil Metro Heights | villas                | 2026-10-03 | safe to drop, empty duplicate     |
| cmwnv0lar003s01rurz0x9oko | Shadhil Metro Heights | shadhil-metro-heights | 2026-11-19 | the live project                  |

## What hangs off each one

    slug          leads  phases  units  bookings  messages  visits  reminders  photos  notif.
    test-greens      79       2     61        61       237      84         60       6     853
    test-villas      81       2     66        63       224      76         60       0   40543
    sadsad            0       0      0         0         0       0          0       0       0
    villas            0       1      0         0         0       0          0       0       0
    live              12       1      1         1         1       1          0       0       n/a

Both `Test *` projects also carry `ProjectOption` rows (8 and 7), `ProjectTeam` rows (8 and 9)
and 2 phases each. `sadsad` and `villas` carry 9 `ProjectOption` rows each, and `villas` has 2
`ProjectTeam` rows and 1 phase.

## Why the two "Test" projects are not deletable

**Somebody is working in them, today.** In the last three days:

- `test-greens`: 2 leads created (source WALK_IN), 2 `lead.assigned` audit rows, 1 outgoing
  WhatsApp message sent on 2026-11-30.
- `test-villas`: 1 lead created (source LANDING_SITE), 1 `lead.assigned`, 2 outgoing WhatsApp
  messages sent on 2026-11-30.

One of those leads is called `Pool Check 9806405099`, created 2026-11-27 in `test-villas`. That
is a person testing something by hand, not a generator.

**The history is synthetic, but the activity is not.** The bulk of the leads were created at a
metronomic 1 or 2 per day from 2026-08-29 onward, with sequential phones (`919876530001`,
`919876530003`, `919876530005` ...), owned across 105 distinct staff accounts. That is seeded
demo data. On top of it, real people have been entering walk-ins and sending WhatsApp from those
projects within the last 72 hours. Deleting the project deletes their work.

**The blast radius, if it went ahead anyway:** 160 leads, 124 bookings, 461 messages, 160
site visits, 120 reminders, 6 progress photos, 124 units, 4 phases, 41,396 notifications, and
every audit row pointing at those rows.

## What deletion would have to fight through

`Lead.projectId` is the only `RESTRICT` foreign key into `Project`; the other six
(`Phase`, `ProjectOption`, `ProjectStaffRole`, `ProjectTeam`, `ProjectMilestone`,
`ProjectStorageUsage`) cascade. So a project cannot be deleted while it holds a lead, and the
leads must go first, which is a deliberate stop sign rather than an inconvenience: it is the
schema refusing to lose customer records as a side effect of tidying a project.

Two things would make that harder than it looks:

- **60 bookings already point across projects.** Their lead is in one project and their unit in
  another. That is a pre-existing inconsistency in production data, independent of any cleanup.
  Deleting a project would either orphan or block those rows depending on which side it took.
- **One phone number exists in both worlds.** `919445450410` (Paalamugan S, VISITED) is a lead in
  `test-greens` and again in the live project. Any merge or delete has to decide which record is
  the real one.

## What is safe today

`sadsad` and the duplicate `Shadhil Metro Heights` on slug `villas` hold no leads, no units, no
messages and no notifications. Their only children are 9 `ProjectOption` rows each, 2
`ProjectTeam` rows and 1 phase on `villas`, all of which cascade. `sadsad` also has 2 audit rows
and `villas` has 5; `AuditLog.entityId` is a plain column, not a foreign key, so those rows
survive the delete as text rather than blocking it.

They are still not deleted here. A production delete is not a thing to run because it looks
empty, and the client may have a reason for either name.

## The question that actually needs an answer

The two projects are being used as working projects with test names. That means the client's
real pipeline is split three ways: 12 leads on `shadhil-metro-heights` (source "IPS 2026 Dubai",
UAE numbers), 79 on `Test Greens`, 81 on `Test Villas`. Which one is the business, and are the
other two meant to be renamed, archived or merged? That is a question for the client, and it
should be asked before anyone runs a delete.

## Also found, not acted on

The organisation holds 136 user accounts. 105 of them own at least one lead in the two test
projects, and the name pattern (`Nithya Kumar (Telecaller)`, `Telecaller 8187`) reads as
generated staff. Three accounts are `gmail.com`, two are `users.invalid`, and there is one each
at `gmacias.cin`, `fgh.com` and `sjjasl.com`. Cleaning up accounts is a bigger blast radius than
cleaning up projects, because audit rows, sessions and assignments all point at users. It needs
its own dry run and it is not part of this question.
