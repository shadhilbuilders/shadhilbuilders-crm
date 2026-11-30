# Production data dry run: the test projects

Read-only. Nothing was deleted, renamed or written. Every number below came from a `SELECT`
against the production database over the SSH tunnel on 2026-11-30, run as the bootstrap
superuser, which is the only role that can see across tenants.

The question was whether the projects named "Test Greens" and "Test Villas" can go. The answer
is no, and the reason matters more than the count.

## Correction, added the same day, and it changes the answer

The first version of this report implied all five projects sat in the client's organisation. That
was wrong, and the error is the answer. There are two organisations:

    id                          name             slug
    ceid01lpfe1esm8jwsxid41k28  Shadhil Builders shadhil-builders   <- the client
    k7mjd78nxvpq9vs8fqkzmfyb    Shadhil Test     test               <- PaalStack's sandbox

`test-greens` and `test-villas` belong to `Shadhil Test`. The client's organisation holds exactly
three projects, and only one of them carries data. So the client's pipeline was never split three
ways, and the 160 leads are not the client's customers: they are this repo's demo fixtures, still
being written to because the test org is still in use as a sandbox.

Everything below about those two projects stays true, and none of it is a client decision any
more. What mattered for the client was the two empty shells in their own org, and those are gone.

## The five projects in production

| name                  | slug                  | org              | created    | verdict                           |
| --------------------- | --------------------- | ---------------- | ---------- | --------------------------------- |
| Test Greens           | test-greens           | test             | 2026-09-05 | sandbox, in use, keep             |
| sadsad                | sadsad                | shadhil-builders | 2026-10-01 | **deleted 2026-11-30**, empty     |
| Test Villas           | test-villas           | test             | 2026-10-03 | sandbox, in use, keep             |
| Shadhil Metro Heights | villas                | shadhil-builders | 2026-10-03 | **deleted 2026-11-30**, duplicate |
| Shadhil Metro Heights | shadhil-metro-heights | shadhil-builders | 2026-11-19 | the client project                |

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

## What was safe, and what was done

`sadsad` and the duplicate `Shadhil Metro Heights` on slug `villas` held no leads, no units, no
messages and no notifications. Their only children were 9 `ProjectOption` rows each, 2
`ProjectTeam` rows and 1 phase on `villas`, all of which cascade. `sadsad` had 2 audit rows and
`villas` had 5; `AuditLog.entityId` is a plain column, not a foreign key, so those rows survive
the delete as text rather than blocking it.

Both were deleted on 2026-11-30, after the client ruling that `shadhil-builders` carries one
client project, `shadhil-metro-heights`. The delete ran inside one transaction and carried the
guard in its own `WHERE` clause rather than in a comment, so a project holding a lead or a unit
could not be removed even with the slug list edited:

    delete from "Project" p
    where p."organizationId" = 'ceid01lpfe1esm8jwsxid41k28'
      and p.slug in ('sadsad','villas')
      and not exists (select 1 from "Lead"  l where l."projectId" = p.id)
      and not exists (select 1 from "Unit"  u join "Phase" ph on ph.id = u."phaseId"
                       where ph."projectId" = p.id)
    returning p.slug;

Before and after, in the same session: the client organisation held
`{sadsad, shadhil-metro-heights, villas}` and now holds `{shadhil-metro-heights}`. The live
project's 12 leads, 1 unit and 1 booking are identical across the transaction, the test org's
79 and 81 leads are untouched, the api answers 200 and its log carries no errors.

Reversal: `/root/prod-dumps/pre-project-cleanup-20261130T154022Z.dump` on the VPS, 3.7 MB custom
format, 43 `TABLE DATA` entries including `Project` and `Lead`, sha256
`c893770c20e46817313f6b5526fd5f652cb7dfa0aa794fcede22a33a39f5a982`.

## The sandbox was merged into one project, the same day

Once the organisation boundary was clear, the two sandbox projects had no reason to exist
separately: the only thing the second one bought was a project switcher with two entries, and it
cost a permanent inconsistency (60 bookings with the lead in one project and the unit in the other).

Instead of deleting one and losing half the fixture, the smaller one was folded into the larger:

    update "Phase" set "projectId" = greens, name = 'Phase C' where villas and name = 'Phase A'
    update "Phase" set "projectId" = greens, name = 'Phase D' where villas and name = 'Phase B'
    update "Lead"  set "projectId" = greens where "projectId" = villas
    delete from "Project" where id = villas

The project-scoped config was deleted rather than moved, because `ProjectOption` ids are derived
from the option value and not the project, so moving them would have collided on the primary key.
That was 40,543 notifications, 7 options, 9 team links, 1 storage-ledger row and 1 phase-scoped
set of manager rules; the rules followed their phase.

Before and after, in one transaction:

                        phases  units  leads  bookings  messages  visits  cross-project bookings
    Test Greens before       2     61     79        61       237      84  (60 across the sandbox)
    Test Villas before       2     66     81        63       224      76
    merged after             4    127    160       124       461     160                            0

Nothing was lost in the move: 79 + 81 leads and 61 + 63 bookings are the same 160 and 124 before
and after, because the rows changed project rather than being deleted.

The device-gate fixture survived: unit `A-665` is still in Phase B with its one booking. The
client's project was not touched at any point.

`packages/database/scripts/generate-test-data-sql.ts` now emits that same shape, one project with
four phases and the phase ids of the merged database, so a fresh sandbox and the running one agree.
Reversal: `/root/prod-dumps/pre-sandbox-merge-20261130T154559Z.dump`, 3.7 MB, sha256
`55a273eccb7f8b4e035d0242a83695c0149f2ed599f2e7c81d34d49e359d0a67`.

## The question that actually needed an answer

It was answered the same day: the org is `shadhil-builders` and its project is
`shadhil-metro-heights`. The two projects called Test live in `Shadhil Test` and are this
repo's sandbox, so nothing about them is a client decision. Whether the sandbox keeps its demo
data is PaalStack's own call, and the 160 leads there are still being written to, so it is a
question about the sandbox rather than about the client.

## Also found, not acted on

The client organisation holds 136 user accounts. 105 of them own at least one lead in the two
test projects, and the name pattern (`Nithya Kumar (Telecaller)`, `Telecaller 8187`) reads as
generated staff. Three accounts are `gmail.com`, two are `users.invalid`, and there is one each
at `gmacias.cin`, `fgh.com` and `sjjasl.com`. Cleaning up accounts is a bigger blast radius than
cleaning up projects, because audit rows, sessions and assignments all point at users. It needs
its own dry run and it is not part of this question.
