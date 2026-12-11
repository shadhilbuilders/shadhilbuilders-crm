# Plan: Marketing Manager role

Date: 2026-12-10. Branch: main. Status: awaiting approval. Nothing implemented yet.

A new `MARKETING_MANAGER` role that works campaigns, not leads. They see the leads their projects
produce, import leads into those projects, move a lead to a telecaller, and never see or reach a
buyer's phone number.

Your five answers are baked in: phone and email omitted at the API, the import file is theirs,
visibility limited to projects assigned to them individually, campaign and form become real columns,
and the dashboard keeps its current structure and gains two campaign cards.

Revision note: an independent review against the code found 20 issues, 4 of them critical. This is
the corrected design, and section 14 lists every finding with its disposition. The correction that
changes the shape most: a read-only role cannot reassign a lead in this database, because RLS has no
column-level rules. Reassign therefore becomes one narrow SECURITY DEFINER function instead of a
broad UPDATE policy.

Amendments from the engineering review (section 18, 2026-12-11) supersede the specific lines they
name. Everything else in this plan stands as written.

## Implementation plan

### 1. The role

Add `MARKETING_MANAGER` to the Postgres enum `Role` and the Prisma enum beside it.

Properties:

- No team. `teamId` stays NULL, like ADMIN/OWNER. Never a TeamMember, never in team rosters, never in
  the auto-assign rotation.
- Never owns a lead. Two existing mechanisms would allow it and both get closed: `_createWithClient`
  falls back to `{ kind: 'fallback', userId: actor.sub }` when no owner is resolved, and
  `ownerTypeForRole()` ends in `return 'ADMIN'` for any unrecognised role, which would file a
  marketing-owned lead as admin-owned. The create core refuses `ownerId === actor.sub` for this role,
  the Lead INSERT policy refuses it in SQL, and `ownerTypeForRole` throws instead of defaulting.
- Provisioned by OWNER and ADMIN only. Rank alone would let a MANAGER create one (rank 2 outranks
  rank 1), so this is pinned the way ENGINEER and CUSTOMER are pinned.

#### Where the role has to be added, in lockstep

A role is not one enum. It appears in eleven places, and five of them fail hard rather than
degrading:

| #   | File                                                                                                                            | If missed                                                                                              |
| --- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 1   | `packages/database/prisma/schema.prisma` enum Role + migration                                                                  | no column can hold the value                                                                           |
| 2   | `packages/database/src/rls.ts`, the `Role` union AND the `ROLES` runtime array                                                  | throws on the first query of every request, so every page 500s                                         |
| 3   | `packages/auth-client/src/jwt.ts` `ROLES`                                                                                       | `verifyJwt` throws, so every API call is a 401                                                         |
| 4   | `packages/api-types/src/enums.ts` `RoleSchema`                                                                                  | every users and leads DTO rejects the role                                                             |
| 5   | `apps/web/src/apis/client.ts` `Role`, `STAFF_ROLES`, `normalizeRole`                                                            | `normalizeRole` throws a 500, the web session never resolves, login loops                              |
| 6   | `apps/backend/src/users/roles.ts` `RANK` + guards                                                                               | rank 1 with no guard means a MANAGER can create the role                                               |
| 7   | `apps/web/src/lib/labels.ts` `ROLES` / `ROLE_LABELS`                                                                            | the users table renders the raw enum string                                                            |
| 8   | `apps/web/src/lib/user-roles.ts` `CREATABLE_FOR_OWNER` / `_ADMIN`                                                               | an admin cannot pick the role in the console                                                           |
| 9   | `apps/web/src/lib/session.ts` `ROLE_RANK`                                                                                       | the web copy drifts. It already disagrees with the backend on CUSTOMER, so this duplicate is known-bad |
| 10  | `apps/web/.../dashboard/page.tsx` local `Role` union, `lib/queue-actions.ts` `QueueRole`, `lib/lead-transitions.ts` lane tables | the dashboard does not typecheck and `QUEUE_STATES_BY_ROLE` lookups are `undefined` at runtime         |
| 11  | `packages/database/test/rls-isolation.test.ts` role matrix (four hardcoded roles)                                               | the suite keeps passing while never exercising the new role                                            |

`packages/auth-client/src/auth.ts` needs no change: its better-auth `admin()` plugin lists only
admin-class roles in its statement map, and MANAGER, TELECALLER, ENGINEER and CUSTOMER are absent
today. MARKETING_MANAGER follows that pattern.

### 2. Projects the person can see, and who assigns them

One row per person and project in the existing `ProjectStaffRole` table with `kind = 'MARKETING'`.

Why that table and not a new one: it already means "one person, one project, one kind of authority",
with the composite key `(userId, projectId, kind)`, the org axis, `assignedBy` and `assignedAt`.
`PHOTO_LEAD` is the precedent. A second user-project table would be the same thing renamed.

Where you assign it: the specific-user page, `/admin/users/[userId]`. That page's Projects card is
read-only today and derived from the user's team. For a `MARKETING_MANAGER` only, it becomes an
editor with an add-project picker and a remove action. OWNER/ADMIN only, matching the existing
`project_staff_role_write_admin` policy.

New endpoints:

- `POST /api/users/:id/marketing-projects` body `{ projectId }`
- `DELETE /api/users/:id/marketing-projects/:projectId`
- `GET /api/users/:id` gains `marketingProjects: { id, name, slug }[]`

The detail projection lives in `apps/backend/src/users/users.directory.detail.ts`, not
`users.service.ts`. The create path lives in `users.writes.ts` and requires a `teamId` for every role
that is not ADMIN/CUSTOMER/MANAGER, so MARKETING_MANAGER must join that exemption or the admin
console 400s on a teamless user.

`UsersWrites.update()` guards on `outranks` alone and already carries a CUSTOMER-specific exception
for exactly this hole, with a comment describing a real shipped bug where a manager could rewrite a
buyer's login email. A MANAGER outranks a marketing user, so the same exception is needed, and
`assertCanChangeRole` must guard both `targetRole` and `newRole` or a manager can demote a marketing
user to telecaller.

### 3. Visibility, enforced in the database

The service mirrors these so the UI never offers a screen the database answers with nothing. The
database is the wall.

One helper, following the four things this repo requires of every definer function (the
`20261210140000` migration is the reference): `SECURITY DEFINER`, pinned `search_path`, `REVOKE ALL
FROM PUBLIC`, `GRANT EXECUTE TO shadhil_app`, a `COMMENT`, and ownership handed to `shadhil_rls`.

```sql
CREATE FUNCTION app_marketing_project_ids() RETURNS text[]
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT COALESCE(array_agg(psr."projectId"), '{}')
  FROM "ProjectStaffRole" psr
  WHERE psr."userId" = current_setting('app.user_id', true)
    AND psr."kind" = 'MARKETING'
    AND psr."organizationId" = (SELECT app_org_id());
$$;
REVOKE ALL ON FUNCTION app_marketing_project_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_marketing_project_ids() TO shadhil_app;
```

SELECT policies, one per table the granted surface touches:

| Table         | Why it is needed                                                                                                                                                        |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Project`     | **blocking.** `project_select_any_authenticated` enumerates five roles, so without this the project layout 404s, the switcher is empty and the app redirects to `/work` |
| `ProjectTeam` | the lead list's project columns and every team-on-project lookup                                                                                                        |
| `Lead`        | `projectId = ANY (app_marketing_project_ids())`                                                                                                                         |
| `SiteVisit`   | via the parent lead, same grant                                                                                                                                         |

The `Project` policy bounds on `id = ANY (app_marketing_project_ids())`, not on "authenticated", or
the switcher would list every project in the org.

`Team` and `TeamMember` get no new policy. The assignee picker reads them through one more definer
function, `marketing_project_telecallers(project_id)`, returning `(userId, name, teamId)` for
telecallers and sales execs whose team is linked to that project. One function instead of three new
SELECT policies on tables that hold the whole org's staff.

### 4. The two writes

RLS has no column-level restriction, so "read-only except reassign" cannot be expressed as a SELECT
policy plus a service guard. The honest options were a broad UPDATE policy, which also makes
`PATCH /leads/:id` database-legal for this role, or one narrow function. Taking the function.

`lead_reassign_marketing(p_lead_id, p_target_user_id, p_reason)`, SECURITY DEFINER, same four
requirements as section 3. It validates, in SQL:

1. the caller holds a MARKETING grant on the lead's project, in the caller's org;
2. the target is TELECALLER or SALES_EXEC;
3. the target's team is linked to the lead's project through `ProjectTeam` and has `acceptsLeads`;
4. then writes `ownerId`, `coOwnerId = NULL`, `ownerType`, `teamId` and one `Activity` row, in the
   function's own transaction.

The service keeps its own target checks so the message is human ("this team is switched off for lead
assignment") and calls the function to perform the write. That is the wall versus the message, not two
opinions about who may be assigned.

There is deliberately no UPDATE policy on `Lead` for this role, so `PATCH /leads/:id`, the state
machine, co-owner and delete all fail at the database even if a service guard is loosened later.

Import needs INSERT, and that one is safe as a policy because the row's values can be constrained:

```sql
CREATE POLICY lead_insert_marketing ON "Lead"
  FOR INSERT WITH CHECK (
    current_setting('app.user_role', true) = 'MARKETING_MANAGER'
    AND "organizationId" = (SELECT app_org_id())
    AND "projectId" = ANY (app_marketing_project_ids())
    AND "ownerId" <> current_setting('app.user_id', true)
  );
```

Plus `activity_insert_marketing`, scoped to leads in granted projects, because the create path writes
an Activity row and the existing activity policies admit only ADMIN or the working staff roles.
Without it the lead insert succeeds and the audit row rolls the whole transaction back.

### 5. Phone, email, notes

Omitted at the API. Nothing masked, so no partial value and no full value reaches that browser.

The projection is bigger than phone and email. `findOne` selects `notes` and the mapper returns them,
and the response also carries `marketingConsentNote` and a `whatsapp` reachability detail string. All
of it is nulled for this role:

- `phone: null`, `email: null`, `notes: null`, `marketingConsentNote: null`;
- the `whatsapp` detail string is audited and dropped if it can echo a number. The plan's default is
  to omit the detail and keep the three-state enum, which is the part the UI uses;
- search stops matching phone. `listConditions` builds phone `ILIKE` arms today; for this role the
  search matches name only, or typing digits into the box answers yes/no about a number;
- export stays OWNER/ADMIN/MANAGER only, so no phone-bearing file can be requested;
- import is unaffected: the file they upload contains phones, by your call.

The activity timeline is closed because `Activity` has no SELECT policy for this role, so
`/leads/:id/activities` returns `[]`. That is a mechanism, not a hidden component. The lead detail
page for this role renders a dedicated read-only view: no `PhoneNumber`, no `LeadChatPane`, no
`LeadNotes`, no `LeadActionPanel`, no edit dialog.

Type changes this forces, and the review corrected where I aimed them. `LeadRow` is a backend-local
interface in `leads.service.ts`, not an api-types schema; the web has its own third copy in
`leads/page.tsx`. The real compile breaks once `LeadDetail.phone` is nullable are the edit dialog
(whose prop requires `phone: string`, so it widens to `string | null`), and the list, dashboard and
user-leads cards that pass the value down. `PhoneNumber` already accepts null.

Stated plainly: every screen and every API response for this role is stripped. Free text a rep typed
into a note is not scrubbed at the data layer; it is never sent to this role.

### 6. What they can do

| Action                                                                      | MARKETING_MANAGER                |
| --------------------------------------------------------------------------- | -------------------------------- |
| View leads in granted projects                                              | yes                              |
| View lead detail (name, source, status, budget, campaign, form, owner)      | yes                              |
| View visits in granted projects                                             | yes                              |
| Import leads into a granted project                                         | yes                              |
| Reassign a lead to a telecaller                                             | yes, through the narrow function |
| Create a lead by hand                                                       | no                               |
| Edit a lead, change state, set co-owner                                     | no                               |
| Delete or bulk delete                                                       | no                               |
| Schedule or change a visit                                                  | no                               |
| Export leads                                                                | no                               |
| Inventory, plots, bookings, staff, my team, site, WhatsApp, feedback, admin | no                               |

Reassign is blocked in two more places before RLS sees it: `canActOnLead` returns false for any role
that is not ADMIN/OWNER/MANAGER, and the web's `canReassign` does the same so the row action is
hidden. Both get the granted-project arm, kept in lockstep as their own comments already demand.

### 7. Lead import and export

Neither exists today. Both are new.

Import: `POST /api/leads/import`, `multipart/form-data`, one CSV, max 2 MB and 5,000 rows. Both caps
are enforced in the interceptor: the global body-parser limit in `main.ts` does not apply to
multipart. `@nestjs/platform-express` bundles multer, so it is available today but as a transitive
dependency, and it gets declared in `apps/backend/package.json`.

- Columns: `name`, `phone` (both required), `email`, `source`, `notes`, `budget`. Unknown columns are
  ignored and the report says so.
- Rows are validated with the same rules as `CreateLeadDtoSchema`. A bad row does not abort the
  batch: the response is a per-row list `{ row, status: 'created'|'duplicate'|'invalid', message,
leadId? }` plus summary counts, the shape `BulkDeleteLeadsResult` already uses.
- Duplicate phone is reported per row, not thrown.
- The project comes from the active project, never from the file, and must be one of the actor's
  grants. Marketing importing into an ungranted project is a 403.
- Permission: OWNER, ADMIN, MANAGER, MARKETING_MANAGER.

Assignment, corrected. The review killed my first design. `PublicLeadsService.createLead` is not a
thin core: it resolves org and project from environment variables and mints a synthetic ADMIN actor.
The real core is `LeadsService._createWithClient`, and it derives `teamId` **from the actor**. For a
role outside the staff set, `teamId` stays null and the code falls back to
`client.team.findFirst({ acceptsLeads: true })`, the org's oldest team, which may not work that
project at all. So the work is not "extract a function", it is:

- give `_createWithClient` a team-resolution arm: for MARKETING_MANAGER, resolve a team from
  `ProjectTeam` for the lead's project, using the existing rotation cursor across the linked teams;
- refuse `ownerId === actor.sub` for this role;
- leave `PublicLeadsService` and the Meta webhook calling the same core, otherwise untouched.

Export: `GET /api/leads/export.csv`, same filters as the list, streams CSV with the phone column.
OWNER/ADMIN/MANAGER only, 403 otherwise. New endpoint, existing role gate.

CSV parsing: no new dependency. A ~60-line RFC 4180 reader (quoted fields, embedded commas and
newlines, CRLF, BOM) plus its own unit tests.

UI: an "Import leads" button for the roles that may import, a dialog with file picker, a dry-run
preview (first 20 rows and counts) and the per-row report after submit. "Export CSV" only for the
roles that may export.

### 8. Campaign name and form id

Today these are text lines inside `Lead.notes`, written by `composeNotes` in the Meta webhook.

- Add four nullable columns to `Lead`: `campaignId`, `campaignName`, `formId`, `formName`. Adset and
  ad names stay in the notes; they were not asked for.
- `MetaLeadgenService.handle` writes them from `LeadAttribution`.
- Backfill: `packages/database/scripts/backfill-lead-attribution.ts`, dry-run by default, parses the
  two notes prefixes on existing rows, reports matched, skipped and unparseable, and is idempotent.
- `LeadDetailSchema` gains the fields. A "Campaign and form" block shows name and id, or "Unknown"
  where the webhook never resolved a name. Visible to every role; it is not personal data.

### 9. Sidebar, routes, badges

Nav: one branch in `isNavItemVisible`, placed before the work catch-all:

```ts
if (role === 'MARKETING_MANAGER') {
  return ['/dashboard', '/leads', '/visits', '/notifications'].includes(item.href);
}
```

Route gating is not automatic. There is no role-aware middleware (`apps/web/src/proxy.ts` handles the
session cookie and public paths only); the one precedent is a segment gate (`inventory/layout.tsx`
renders `InventoryRouteGate`). So one shared component, `DisallowForMarketingManager`, mounted in the
layouts of the refused segments: `leads/new`, `inventory`, `plots`, `bookings`, `staff`, `my-team`,
`site`, `whatsapp-chat`, `feedback`. It renders the existing not-authorized state, the way
`InventoryRouteGate` does.

Server side, `POST /api/leads` has no role guard at all today; the insert policy is the only wall,
which means "create by hand" surfaces a raw RLS error instead of a 403. The leads controller gains an
explicit guard on create for this role so the error is honest.

The leads badge needs no change: it inherits `listConditions`, so it counts the granted projects. It
does depend on the `Project` policy from section 3 resolving an active project.

### 10. Dashboard

Existing structure, plus two cards.

- `DashboardStatsSchema` gains `leadsByCampaign` and `leadsByForm`, `{ label, count }[]` shaped like
  the existing `leadSources` bucket.
- `dashboard.service.ts` adds two `groupBy` queries inside the same RLS transaction, top 8 plus an
  "Other" bucket.
- Two cards beside the sources chart. Empty state says "No Meta campaign data yet" rather than
  drawing a zero chart.
- The queue strip needs real work, not none: `queueActionsFor` returns actions for a NEW lead before
  any role check, so "Called" and "Wants a visit" would render for a role whose `canTransition` is
  false. The role joins `QueueRole`, the page's local union and `QUEUE_STATES_BY_ROLE`, and the queue
  renders read-only for this role.

### 11. Notifications

The fourth sidebar item needs a producer or it is a permanently empty page. Decision: marketing gets
a notification for **new leads only**, in their granted projects. Implemented as one more definer
helper, `marketing_notification_audience(p_lead_id)`, unioned into the audience at the new-lead call
site in `_createWithClient`, and deliberately not into `resolveLeadAudience`, which fires for every
status change and would bury them.

### 12. Files and slices

Slice 1, role plumbing and read-only visibility. Two migrations (enum first, then policies and
functions), the `policies.sql` mirror, Prisma schema, the eleven plumbing files from section 1, a new
`marketing-projects` service and controller routes, `users.writes.ts`, `users.directory.detail.ts`,
`leads.service.ts` (list arms and projection), `visits.service.ts`, `dashboard.service.ts`,
`projects.service.ts`, `api-types/{enums,leads,auth}.ts`, `web/lib/{session,nav,labels,user-roles}.ts`,
`UserDetailView.tsx`, a new marketing lead detail component, nine route gates, seeds and fixtures.
About 34 files.

Slice 2, the two writes plus import and export: two SQL functions, the two INSERT policies,
`leads-import.service.ts`, `csv.ts`, controller routes, `LeadImportDialog.tsx`, leads page,
`canReassign`, `canActOnLead`. About 13 files.

Slice 3, campaign and form: one migration, backfill script, webhook service, api-types, detail mapper,
`LeadCampaignPanel.tsx`. About 8 files.

Slice 4, dashboard and notifications: api-types, dashboard service, two cards, `queue-actions.ts`,
`marketing_notification_audience`, one call site. About 7 files.

Total about 62 files. Slice 1 is the only one that changes security posture, and it is shippable on its
own.

### 13. Tests

- RLS isolation for the new role, in its own file rather than the four-role matrix: sees leads in a
  granted project, zero in an ungranted one, zero rows from a direct UPDATE (42501, not `count: 0`;
  the existing matrix file's own Bug-12 note is the trap here), and a reassign through the function
  succeeds while a direct UPDATE fails.
- Role plumbing: one test that walks `RoleSchema.options` and asserts every mirror list contains every
  value, so the next role cannot repeat this.
- `users/roles.ts`: a MANAGER cannot create or change a MARKETING_MANAGER; ADMIN can.
- `UsersWrites.create`: a teamless MARKETING_MANAGER is accepted; a telecaller without a team is not.
- `UsersWrites.update`: a MANAGER cannot rename or rewrite the email of a marketing user.
- Projection: list and detail return null phone, email and notes for the role, full values otherwise.
- Search: a phone fragment returns nothing, a name fragment returns the row.
- Reassign: allowed through the function to a telecaller on a linked team; refused cross-project,
  refused to a marketing user, refused to a closed team.
- Create: an import cannot set the owner to the actor, enforced in the service and by the policy.
- Import: parser (quotes, commas, CRLF, BOM), dedupe reporting, invalid rows, 403 on an ungranted
  project, the 2 MB and 5,000 row caps.
- Backfill: both notes shapes, unparseable rows untouched, idempotent.
- Nav: exactly four items. Queue: no action buttons for this role.
- Dashboard: campaign and form buckets match the fixture.

### 14. Review record

Voices: in-host adversarial subagent, completed, 20 findings. Codex outside pass, unavailable (exit
124, timed out at 540s, empty output). No finding was accepted without checking it against the code.

| #   | Severity | Finding                                                                                                | Disposition                                                                        |
| --- | -------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| 1   | Critical | `Project` has no policy for the role, so the layout 404s and the switcher is empty                     | fixed, section 3                                                                   |
| 2   | Critical | SELECT-only policies contradict reassign and import                                                    | fixed: narrow definer function for reassign, two scoped INSERT policies, section 4 |
| 3   | Critical | `packages/database/src/rls.ts` union and runtime array missing, every request 500s                     | fixed, section 1 table                                                             |
| 4   | Critical | JWT `ROLES`, web `normalizeRole` (throws 500), labels, `CREATABLE_FOR_*` reject the role               | fixed, section 1 table                                                             |
| 5   | High     | `UsersWrites.update()` outranks hole; change-role guards only `newRole`                                | fixed, section 2                                                                   |
| 6   | High     | The create-and-assign extraction lands leads on the org's oldest team and cannot read the project      | fixed: team-resolution arm inside `_createWithClient`, section 7                   |
| 7   | High     | fallback owner is `actor.sub`; `ownerTypeForRole` defaults to ADMIN                                    | fixed: refused in service and in the policy, throws on unmapped                    |
| 8   | High     | `canActOnLead` and web `canReassign` return false, so reassign 403s before RLS                         | fixed, section 6                                                                   |
| 9   | High     | `findOne` returns `notes`, `marketingConsentNote` and a WhatsApp detail string                         | fixed, section 5                                                                   |
| 10  | High     | The nullable-phone change was aimed at the wrong type; real breaks are elsewhere                       | fixed, section 5                                                                   |
| 11  | Medium   | Lead list project columns are RLS-filtered sub-selects and render blank                                | fixed by finding 1                                                                 |
| 12  | Medium   | The definer helper's recursion rationale was false and it skipped REVOKE, GRANT, COMMENT and ownership | fixed, section 3                                                                   |
| 13  | Medium   | `ProjectTeam` has no arm, so the assignee picker is always empty                                       | fixed: `marketing_project_telecallers`, section 3                                  |
| 14  | Medium   | Dashboard queue actions render before any role check                                                   | fixed, section 10                                                                  |
| 15  | Medium   | `UsersWrites.create` requires a team; the detail projection lives in a different file than I said      | fixed, section 2                                                                   |
| 16  | Medium   | No middleware exists, so "refused" routes are a wish; `POST /api/leads` has no role guard              | fixed, section 9                                                                   |
| 17  | Low      | Second rank table in the web drifts, already disagrees on CUSTOMER                                     | noted: add the role, and the duplicate should be deleted, not extended             |
| 18  | Low      | The import/export section contradicted itself; multer is transitive; caps belong in the interceptor    | fixed, section 7                                                                   |
| 19  | Low      | `policies.sql` is the canonical catalog and must be mirrored; avoid `::"Role"` casts (55P04)           | fixed, sections 3 and 12                                                           |
| 20  | Low      | The existing RLS matrix cannot cover a new role                                                        | fixed, section 13                                                                  |

Also taken from the review's missing list: `AGENTS.md` still lists four roles and says "never
hand-roll role strings", seeds and fixtures get a marketing user plus a grant, and the notification
audience needed a decision (section 11).

Nothing from the review was rejected.

### 15. Out of scope

- Cost per lead, spend, or any Meta Insights pull.
- Filtering the lead list by campaign or form. The columns make it possible; the filter is a follow-up.
- A marketing-specific dashboard layout or campaign report.
- Activity timeline, notes body or chat for this role.
- Deleting the duplicated rank table in the web. It should go; it is its own small change.

### 16. Hard calls

1. **`ProjectStaffRole.kind = 'MARKETING'` over a new table.** Uses the existing mechanism, no new
   RLS surface. Tradeoff: `kind` is a free string validated in the service, so a typo is a silent
   no-grant. Mitigated by a constant and validation at the write endpoint.
2. **Reassign through a SECURITY DEFINER function rather than a broad UPDATE policy.** More code, and
   the target checks exist in SQL as well as TypeScript, but it keeps the wall honest: with no UPDATE
   policy, no future service change can let this role patch a lead. The alternative is cheaper and
   weaker.
3. **Three definer functions, each replacing a set of new SELECT policies** on tables that hold the
   whole org (Team, TeamMember, ProjectTeam). Fewer policies, one place to audit.
4. **Phone, email and notes all nulled, so the type widens.** `LeadDetail.phone` becomes nullable and
   `LeadEditDialog`'s prop widens. The alternative, masking, keeps the type stable and ships digits
   to a role you said should not have them.
5. **Marketing gets new-lead notifications only.** Every lead event would bury them; none would leave
   a nav item that never fills.
6. **Two migrations for the enum and the policies.** `ALTER TYPE ... ADD VALUE` cannot be used in the
   same transaction that references the value, and Prisma wraps each migration in a transaction.
7. **Campaign columns rather than parsing notes on read.** Costs a migration and a backfill, buys a
   filterable column and removes a regex from a hot read path.

### 17. Taste decisions for the gate

- **d1** Reassign via definer function (recommended) versus a broad UPDATE policy with service guards.
  Cheaper versus a stronger wall.
- **d2** New-lead notifications only (recommended) versus every lead event versus none.
- **d3** Campaign and form visible to every role (recommended) versus marketing only. It is not
  personal data.

## Decision Audit Trail

| #   | Phase | Decision                                                      | Classification | Principle            | Rationale                                                          | Rejected              |
| --- | ----- | ------------------------------------------------------------- | -------------- | -------------------- | ------------------------------------------------------------------ | --------------------- |
| 1   | ceo   | Split into four shippable slices                              | mechanical     | leverage             | a 62-file change in one drop cannot be reviewed or rolled back     | one big branch        |
| 2   | eng   | Reassign enforced by a definer function, not an UPDATE policy | taste          | explicit over clever | RLS cannot restrict columns, so a policy would also legalise PATCH | broad UPDATE policy   |
| 3   | eng   | Marketing notified on new leads only                          | taste          | pragmatic            | every-event volume would be noise                                  | all events, none      |
| 4   | eng   | `ProjectStaffRole.kind` reused for the grant                  | mechanical     | DRY                  | the same shape already exists                                      | new join table        |
| 5   | eng   | Phone, email and notes nulled in the projection               | mechanical     | completeness         | a hidden component still ships the value                           | UI-only hide, masking |
| 6   | ceo   | Campaign and form as columns, not note parsing                | mechanical     | long-term value      | filterable and reportable later                                    | parse on read         |
| 7   | eng   | One cross-package test walks every role list                  | mechanical     | completeness         | five of the eleven silent failures were 500s                       | rely on TypeScript    |

### 18. Engineering review amendments (2026-12-11)

These supersede the lines they name. Everything else stands.

**A1. Section 4, the import INSERT policy.** Add a fourth condition, because the row-level `teamId`
is what decides whether a telecaller sees the lead:

```sql
AND "teamId" IN (
  SELECT pt."teamId" FROM "ProjectTeam" pt WHERE pt."projectId" = "Lead"."projectId"
)
```

Without it, `_createWithClient`'s default-team fallback (`leads.service.ts:1074`, the org's oldest
team that accepts leads, scoped to no project) can file an imported lead under a team that does not
work that project.

**A2. Section 4, the reassign function.** It must raise when it matched nothing:

```sql
IF NOT FOUND THEN RAISE EXCEPTION 'lead % not found or not eligible for marketing reassign', p_lead_id;
```

An UPDATE that matches zero rows is not an error in Postgres. Without this line the caller gets a
success shape while the lead never moved.

**A3. Section 7, route order.** `GET /api/leads/export.csv` must be declared above `@Get(':id')` in
`leads.controller.ts` (the file already does this for `badge` at line 128, above `:id` at line 148),
or `export.csv` is parsed as a lead id and answers 400.

**A4. Section 9, route gating.** One constant and one gate, not nine copies. Export
`MARKETING_ALLOWED` from `web/lib/nav.ts`, use it in `isNavItemVisible`, and mount a single
`MarketingRouteGate` in the project layout that compares the pathname against that same list. Nine
per-segment mounts would be a hand-synced list, which is the failure mode this repo has already
paid for once.

**A5. Section 5, the projection.** One helper, `contactFieldsFor(role)`, used by both the list and
the detail mapper. Four fields nulled in two places is the same decision living twice.

**A6. Section 10, the dashboard.** Add `@@index([projectId, campaignName])` and
`@@index([projectId, formName])`, or measure and state that the groupBy is acceptable without them.
An unindexed groupBy over a project's whole lead history is the slow path on the page this role
lands on.

**A7. Section 7, the import budget.** One transaction per row is deliberate (partial success), but
state it: 5,000 rows means 5,000 round trips plus 5,000 audit rows. Cap the default at 1,000 per
upload and let the operator repeat, unless a measured run says otherwise.

## Engineering review

Target (fixed): `docs/planning/PLAN-marketing-manager-role.md`, 443 lines at review start.
Commit: `3f5110f`. Reviewer: in-host. Mode: FULL_REVIEW. Plan-mode auto-selection announced before
review work.

### Scope Challenge

#### A. Assess

**What already solves each sub-problem.**

| Sub-problem                        | Existing thing                                                                                                                                 | Verdict                              |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| Per-user, per-project grant        | `ProjectStaffRole` with a `kind` discriminator, `schema.prisma:736-760`                                                                        | reuse, no new table                  |
| Reading a caller's grants past RLS | SECURITY DEFINER pattern, `lead_notification_audience`, `migration 20261210140000:20-51`; ownership sweep `scripts/rls-post-migrate.sql:23-27` | reuse                                |
| Org scoping inside a policy        | `app_org_id()`, `policies.sql:112` and elsewhere                                                                                               | reuse                                |
| Role-gated nav                     | `isNavItemVisible` role arms, `nav.ts:438-492`                                                                                                 | extend with one arm                  |
| Role parity web/backend            | `session.ts` mirrors `roles.ts` by convention, both file headers say so                                                                        | extend, and note the duplicate drift |
| Per-row bulk result shape          | `BulkDeleteLeadsResult`, `api-types/src/leads.ts:174-178`                                                                                      | reuse for the import report          |
| Chart bucket shape                 | `leadSources` in `DashboardStatsSchema:93-124`                                                                                                 | reuse for the two new buckets        |
| Route refusal precedent            | `InventoryRouteGate` mounted in `inventory/layout.tsx:9-15`                                                                                    | reuse the shape                      |
| CSV parsing                        | nothing in the repo, no dependency installed                                                                                                   | new, ~60 lines, no package           |

**Minimum changes.** Nothing in the plan is deferrable without dropping one of your five numbered
asks. Not proposed as cuts, and the reason is recorded: each item maps 1:1 to an ask.

**Complexity check.** 62 files [estimated], 3 new services (`LeadsImportService`,
`MarketingProjectsService`, the CSV reader counts as a util), 8 new components, 3 SQL functions,
2 migrations. Above the 8-file and 2-service thresholds, so the structure selector ran.

**Search check.** Aside is not installed on this host (`command -v aside` returns nothing), so per
the skill: search unavailable, proceeding with in-distribution knowledge only. Every pattern in the
plan is Layer 1, an existing in-repo precedent, listed in the table above. Nothing here is a new
architectural pattern needing external research.

**TODOS cross-reference.** `TODOS.md:169` records that all 22 SECURITY DEFINER helpers belong to
`shadhil_rls`; `TODOS.md:179-191` records that RLS is FORCEd on every table and that the owner role
still bypasses it. Neither blocks this plan. The owner-cutover work at `TODOS.md:198-212` is
orthogonal and does not change the policy design.

**Completeness check.** Full coverage chosen over shortcuts throughout. The one place a shortcut was
tempting, masking instead of omitting, is rejected because it ships digits to the role.

**Distribution check.** No new artifacts, no build or publish path changes. CLI, HTTP and migration
paths only.

**Reality rows.**

| Row               | Verdict | Receipt                                                                                                                                                |
| ----------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| premise-table     | pass    | every factual claim in sections 2-6 carries a file:line in section 14 or section 18; `unverified=0`                                                    |
| already-done      | pass    | `git log origin/main --since=2026-12-01 -- leads.service.ts users/roles.ts` shows lead assignment and notification work only, no role work             |
| surface-check     | finding | `GET /api/leads/export.csv` collides with `@Get(':id')`, `leads.controller.ts:148`; amended as A3                                                      |
| binding-decisions | pass    | prior decision 2026-10-26: "closed ROLES enum in rls.ts means role additions fail closed"; this plan satisfies it with the eleven-place lockstep table |
| numbers           | pass    | 62 files and 5,000 rows are labelled `[estimated]`; no measured claim is made                                                                          |
| deferred-asks     | pass    | no linked issue exists for this plan, so nothing can be left out                                                                                       |
| pr-count          | finding | no `.gstack/ship-policy.json`, default is one PR per wave; four slices means four review gates and four deploys, priced in the parallelization table   |

REALITY: premise-table pass every claim carries a file:line receipt, 0 unverified docs/planning/PLAN-marketing-manager-role.md:14
REALITY: already-done pass no prior marketing-role work on main apps/backend/src/users/roles.ts:19
REALITY: surface-check finding export.csv collides with the :id route apps/backend/src/leads/leads.controller.ts:148
REALITY: binding-decisions pass 2026-10-26 role-addition decision satisfied by the lockstep table packages/database/src/rls.ts:139
REALITY: numbers pass 62 files and 5000 rows tagged estimated docs/planning/PLAN-marketing-manager-role.md:340
REALITY: deferred-asks pass no linked issue docs/planning/PLAN-marketing-manager-role.md:1
REALITY: pr-count finding no ship-policy.json, 4 slices priced docs/planning/PLAN-marketing-manager-role.md:400

#### B. Complexity selectors

Two selectors were due. Both answered by the user's standing "rec" instruction, which takes the
recommended option at every decision point and is recorded here rather than asked:

- **Feature cuts.** None proposed. Each slice maps to one of your five numbered asks, and cutting any
  of them changes what you asked for rather than how it is built.
- **Structure.** `Original arrangement` chosen over a `Smaller arrangement`. The eleven role-plumbing
  files are irreducible (each is a hard failure), and the three services map 1:1 to a slice. A smaller
  arrangement would have to merge the import service into `leads.service.ts`, which makes that file
  carry a second responsibility for no reduction in commits.

feature answers: none required; structure: A Original arrangement; accepted scope: full plan,
slices 1-4; pending remedies: none.

#### C. Findings

**[CRITICAL] (confidence: 9/10) `leads.service.ts:1074` — imports can be filed on a team that does
not work the project.** The default-team fallback is scoped to nothing:
`const defaultTeam = await client.team.findFirst({ where: { acceptsLeads: true }, orderBy: { createdAt: 'asc' }`
It runs whenever `teamId === null`, which is every teamless actor, and a MARKETING_MANAGER is
teamless by design. The fallback is the org's oldest accepting team, not a team on the lead's
project. The plan's INSERT policy constrains `projectId` and `ownerType` but not `teamId`, so the row
is accepted and the telecaller who should have got it never sees it. Fixed by A1.
Disposition: accepted, folded as A1.

**[CRITICAL] (confidence: 8/10) `leads.controller.ts:148` — the export route is shadowed by `:id`.**
`@Get(':id')` is declared at line 148, before any export route would be. `export.csv` is a single
segment. Nest matches in declaration order, so the request lands in `findOne` and fails the cuid check
with a 400. The file already avoids this for `badge` by declaring it at line 128, above `:id`.
Fixed by A3. Disposition: accepted, folded as A3.

**[HIGH] (confidence: 8/10) The plan never states what happens when a granted project has no team
that accepts leads.** `ProjectTeam` may have no row, or the linked team may have `acceptsLeads=false`
(`leads.service.ts:1085-1092` throws for the admin path). For import, the plan says "resolve a team
from ProjectTeam" and stops there. Undefined behaviour becomes the A1 fallback in practice. The plan
must say: reject the row with "no team on this project accepts leads", not fall through.
Disposition: accepted, folded into A1's rationale and T3.

**[HIGH] (confidence: 7/10) One allowlist, two copies.** The plan asks for nine
`DisallowForMarketingManager` mounts plus a nav arm. That is the same four-item list in ten places,
which is red flag 8 (hand-synced list) and the exact class of drift `roles.ts` and `session.ts` have
already suffered. Fixed by A4. Disposition: accepted, folded as A4.

**[MEDIUM] (confidence: 7/10) `listWhere` has no production caller, so arming only `listConditions`
is right but the plan names the wrong file to test.** `list()` reads `listConditions` at
`leads.service.ts:574` and `:658`. `listWhere` at `:350` is referenced only from
`leads.service.test.ts` (ten call sites). Adding the marketing arm only to `listWhere` would prove
nothing while the suite went green; adding it only to `listConditions` leaves a second builder that
encodes a contract nobody runs. The plan must say which one is production and either delete
`listWhere` or add one test asserting both agree.
Disposition: accepted as T6, with the deletion left as the recommendation.

**[MEDIUM] (confidence: 7/10) The projection lives in two mappers.** `phone`, `email`, `notes` and
`marketingConsentNote` nulled in the list mapper and again in the detail mapper is one decision in
two places. Fixed by A5. Disposition: accepted, folded as A5.

**[MEDIUM] (confidence: 6/10) The reassign function's validation set does not include the state
lane.** The service checks `canRoleOwnState` today (`leads.service.ts:1625-1631`); the plan lists
grant, target role, team-on-project and team accepting leads, and claims the function "validates".
Either the function checks the state lane too, or the plan stops calling it the wall and says the
service check is load-bearing. Confusing the two is how a future caller skips it.
Disposition: accepted as T5 (function checks grant and row eligibility; state lane stays in the
service and the plan says so).

**[INFORMATIONAL] (confidence: 6/10) `ownerTypeForRole`'s ADMIN default is safe today for a reason
the plan does not state.** The create path already tags with the OWNER's role, not the actor's:
`ownerType: await this.ownerTypeForUserId(client, actor, ownerId)` at `leads.service.ts:1313`, and
the comment above it records why. So the mislabel risk exists only if a marketing user becomes the
owner, which A1's policy and the engine both prevent. Keep the throw as a belt; correct the plan's
claim so the next reader does not "fix" it by reverting to `ownerTypeForRole(actor.role)`.
Disposition: accepted as a one-line plan correction in T8.

**[INFORMATIONAL] (confidence: 7/10) The definer-ownership step is automatic, and the plan should
say so.** `scripts/rls-post-migrate.sql:23-27` sweeps
`FROM pg_proc p ... WHERE n.nspname = 'public' AND p.prosecdef`, handing every SECURITY DEFINER
function to `shadhil_rls` and granting execute. No per-function registration is needed. This
_verifies_ rather than corrects the plan; recording it stops the next reader adding a redundant step.
Disposition: accepted as a note in T2.

**[INFORMATIONAL] (confidence: 6/10) The policy helper's cost is unmeasured.** A STABLE, argument-free
function called from a policy should be evaluated once per statement (InitPlan), but nothing in the
plan proves it. Add an `EXPLAIN` assertion to the RLS test: the plan must show a single
`InitPlan` for `app_marketing_project_ids()`, not a per-row call.
Disposition: accepted as T7.

**[INFORMATIONAL] (confidence: 5/10) Import throughput has no budget.** 5,000 rows at one transaction
each is 5,000 round trips and 5,000 audit rows. The plan chose per-row transactions for partial
success, which is right, but a stated default of 1,000 per upload (A7) makes the cost visible.
Disposition: accepted, folded as A7.

### 1. Architecture review

**Two shapes (design-twice).** The plan introduces a real boundary (a new role with its own data
access), so the second shape is required.

- Shape A, chosen: the grant is a `kind` on the existing `ProjectStaffRole`, and access is read
  through one definer function that every policy calls.
- Shape B, the alternative: a dedicated `MarketingProjectGrant` table with its own RLS policy, and
  each policy joins it directly.

Shape A hides more behind less: one function name is the entire public surface of "which projects can
this person see", and every policy, service arm and UI gate reads through it. Shape B duplicates the
org axis, the assignedBy semantics and the RLS policy on a second table, and an agent editing one
grant table would not see the other. Shape A's cost is that `kind` is an unconstrained string, which
is bounded by a constant and one validated write endpoint. Pick: A, as planned.

**Eight red flags.** Two fire, both already reported: #8 hand-synced list (the route allowlist, A4)
and #2 information leakage (the projection in two mappers, A5). #4 pass-through method does not fire:
the definer functions do real work. #6 two ways to do one task is a live risk on the
`isMarketingManager()` helper, since `roles.ts` and `session.ts` both exist; the plan should put the
check in `roles.ts` and have the web read the mirrored helper, as it does today.

**System boundaries and coupling.** The new role touches five boundaries: Postgres enum and policies,
JWT claims, the NestJS service layer, the Next.js session/nav layer, and the admin console. The plan
names a file in each. The one boundary it treats too lightly is the deploy: `ALTER TYPE ... ADD VALUE`
and the policies referencing it must be separate migrations, and the app container must not receive
traffic for a role its JWT verifier rejects. Because `jwt.ts` throws on an unknown role
(`jwt.ts:68`), the deploy order is: migration, then API, then web. That order belongs in the plan.

**Security.** Three properties worth stating as invariants rather than behaviours: the role has no
UPDATE policy on Lead, no INSERT policy outside a granted project, and no read of Activity, Team or
TeamMember. All three are enforced by absence of a policy, which is the repo's own "permissive by
absence denies" rule (`schema.prisma:51-52`). Good; the test must assert the absences, not just the
positives.

**Failure per new path.** See the failure modes table below. The one with no error handling in the
plan is the zero-row UPDATE, now A2.

**Distribution architecture.** Not applicable, no new artifacts.

### 2. Code quality review

**Shared-code rubric.** Two verified first-party callers justify the projection helper A5: the list
mapper (`leads.service.ts:588-623`) and the detail mapper (`:690-740`). Estimated 10 lines added,
14 removed, net -4 plus tests. Small, so it is a convenience rather than a saving; it is justified by
the drift risk, not the line count.

**Error handling gaps.**

- The import path maps a policy violation to a raw Prisma error unless the service translates 42501
  and 23505. The plan names 23505 (duplicate) and not 42501 (policy refusal). Add the translation, or
  a broken import shows "permission denied for table Lead" to a marketing user.
- `MarketingProjectsService` grant/revoke must refuse a non-marketing target user, or an admin can
  attach a grant to a telecaller and it becomes dead data that blocks nothing and confuses the next
  reader.

**Edge cases missing from the plan.** Zero grants (covered in the test plan), a grant removed while a
tab is open (404, correct), a duplicate grant (composite PK gives 23505; the endpoint should be
idempotent instead of surfacing it), and a project soft-deleted while granted (`Project.deletedAt`
filtered in `PROJECT_ACTIVE`).

**Technical debt.** Section 5 of the plan widens `LeadEditDialog`'s `phone` prop. That is the
smallest change, but the dialog is not mounted for this role at all, so the widening exists only to
satisfy the type. Acceptable and cheaper than a bespoke form.

**ASCII diagrams.** The plan has no diagram of the RLS decision path. Add one to the migration
comment; the repo's own `policies.sql` comments are diagram-like and this should match.

### 3. Test review

**Framework.** `AGENTS.md:49-57`: Vitest, co-located `*.test.ts`, backend integration via supertest,
DB-backed tests against the live dev DB, and "The RLS matrix must NEVER be weakened". So the new
cases go in `packages/database/test/` and `apps/backend/src/**/*.test.ts`, not a new harness.

**Coverage diagram.** A plan review measures coverage against existing tests; every new path is a gap
by construction. Existing coverage is shown where it already protects the path.

```
CODE PATHS                                            USER FLOWS
[+] policies.sql (new)                                [+] Marketing user, granted project
  ├── app_marketing_project_ids()      [GAP]            ├── [GAP] [→E2E] open Leads, see granted only
  ├── lead_select_marketing            [GAP]            └── [GAP] [→E2E] zero grants -> honest empty
  ├── site_visit_select_marketing      [GAP]
  ├── project_select_marketing         [GAP]          [+] Import
  ├── projectteam_select_marketing     [GAP]            ├── [GAP] [→E2E] 100 rows -> assigned on project
  ├── lead_insert_marketing            [GAP]            ├── [GAP] duplicate phone row
  ├── activity_insert_marketing        [GAP]            ├── [GAP] invalid row
  └── lead_reassign_marketing          [GAP]            ├── [GAP] 403 ungranted project
      ├── grant ok / target wrong role [GAP]            └── [GAP] 2MB and 5k caps
      ├── team closed / not on project [GAP]
      └── zero rows matched            [GAP]          [+] Reassign
[+] leads.service.ts                                    ├── [GAP] [→E2E] picker lists project teams
  ├── listConditions marketing arm     [GAP]            └── [GAP] no accepting team -> explained empty
  ├── projection (4 fields)            [GAP]
  ├── canActOnLead marketing arm       [GAP]          [+] Admin console
  ├── _createWithClient team resolve   [GAP]            ├── [GAP] create marketing user, no team
  ├── ownerTypeForRole throw           [GAP]            └── [GAP] grant / revoke a project
  └── reassign service checks          [GAP]
[+] users/roles.ts guards
  ├── assertCanCreateRole              [★★ TESTED] roles tests, marketing case [GAP]
  └── assertCanChangeRole              [★★ TESTED] both-direction case   [GAP]
[+] leads-import.service.ts + csv.ts   [GAP]
[+] dashboard.service.ts buckets       [GAP]
[+] meta-leadgen.service.ts columns    [★★ TESTED] mapLeadFields, new columns [GAP]
[+] nav.ts                             [★★ TESTED] per-role cases, marketing [GAP]
[+] apis/client.ts normalizeRole       [GAP]
[+] auth-client/jwt.ts ROLES           [GAP]
[+] database/src/rls.ts ROLES          [GAP]
[+] MarketingRouteGate                 [GAP]

COVERAGE: 0/38 new paths (plan review: nothing implemented)
QUALITY: existing neighbours ★★★:2 ★★:2  |  GAPS: 38 (3 E2E, 0 eval)
```

**Test value cards.** Written into the Test Plan Artifact for the three critical paths (import
assignment, contact omission, reassign atomicity). Artifact:
`/home/paalstack/.gstack/projects/shadhilbuilders-shadhilbuilders-crm/paalstack-main-eng-review-test-plan-20261211-001609.md`

**Regression risk.** The plan makes `LeadDetail.phone` nullable and widens `LeadEditDialog`. That is a
regression surface for every existing role, so the projection test must assert both directions (null
for marketing, full value for the other seven roles) in one test, not only the new case.

**LLM/eval scope.** None. No prompt, model or tool definition changes.

**Tests made obsolete.** None proposed. `listWhere` is a deletion candidate, not a test.

### 4. Performance review

**[INFORMATIONAL] (confidence: 6/10) Two unindexed groupBy queries on a page load.**
`leadsByCampaign` and `leadsByForm` group over every lead in the project on the dashboard request.
Scale unknown; no measurement exists. Fixed by A6 (index or a measured decision).
Disposition: accepted as T9.

**[INFORMATIONAL] (confidence: 6/10) The policy helper may run per row.** Covered as T7. If the
planner does not hoist it, a marketing user's leads list pays one function call per candidate row on
a table that has no org-wide index on `projectId` alone.

**[INFORMATIONAL] (confidence: 7/10) Import is N transactions by design.** Covered as A7. No N+1 in
the request path; the cost is in the batch, not the query pattern.

**No findings** on caching or memory: nothing new is cached, and the import buffer is bounded at 2 MB.

### NOT in scope

- Meta Insights spend and cost per lead. Separate integration, separate credentials.
- Filtering the list by campaign or form. Columns make it possible; the filter is a follow-up.
- A marketing-specific dashboard layout.
- Activity timeline, notes body and chat for this role.
- Deleting the duplicated `ROLE_RANK` in `session.ts`. It should go; it is its own change.

### What already exists

Everything in the "What already solves each sub-problem" table above is reuse, not rebuild. The one
thing rebuilt is CSV parsing, because nothing exists and a 60-line reader is cheaper than a
dependency with its own CVE surface.

### Failure modes

| Path                  | Realistic failure                                                              | Test | Error handling     | User sees                                     |
| --------------------- | ------------------------------------------------------------------------------ | ---- | ------------------ | --------------------------------------------- |
| Reassign function     | UPDATE matches zero rows (function not owned by `shadhil_rls`, or wrong grant) | GAP  | A2 raises          | clear error after A2; **silent no-op before** |
| Import row            | `ProjectTeam` has no accepting team, default-team fallback runs                | GAP  | A1 policy refuses  | row-level "no team accepts leads"             |
| Import row            | project ungranted                                                              | GAP  | service 403        | clear                                         |
| Marketing lead detail | grant revoked mid-session                                                      | GAP  | 404                | clear                                         |
| Role deploy           | API deployed before migration, or JWT verifier before role                     | GAP  | `jwt.ts:68` throws | 401 with a role message                       |
| Dashboard             | groupBy over 100k leads                                                        | GAP  | none               | slow page, no budget                          |
| Import                | 2 MB / 5000 rows exceeded                                                      | GAP  | interceptor        | clear cap message                             |
| Search                | phone digits return nothing by design                                          | GAP  | none               | looks like a broken search                    |

**Critical gap flagged: 1.** The zero-row UPDATE is the only failure that would be both silent and
wrong before A2. Everything else fails loudly.

### Worktree parallelization strategy

**Dependency table.**

| Step                                       | Modules touched                                                                                                                                                   | Depends on               |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| S1 role plumbing + RLS + projections + nav | `packages/database`, `packages/auth-client`, `packages/api-types`, `apps/backend/src/{users,leads,visits,dashboard,projects}`, `apps/web/src/lib`, admin users UI | —                        |
| S2 writes + import/export                  | `apps/backend/src/leads`, `apps/web/src/components/leads`, api-types                                                                                              | S1 (enum + grant helper) |
| S3 campaign/form columns                   | `packages/database`, `apps/backend/src/webhooks`, api-types, leads detail                                                                                         | S1                       |
| S4 dashboard + notifications               | `apps/backend/src/dashboard`, `apps/backend/src/common`, web dashboard                                                                                            | S1, S3 (columns)         |

**Parallel lanes.** Lane A: S1 alone (shared `packages/database`). After S1 merges, Lane B: S2
(`apps/backend/src/leads`) and Lane C: S3 (`apps/backend/src/webhooks`) run in parallel. S4 waits for
S3.
**Execution order.** S1. Merge. Then S2 + S3 together. Merge. Then S4.
**Conflict flags.** `packages/api-types/src/leads.ts` is touched by S1, S2 and S3; sequence those
edits within the lane or expect a conflict there. `apps/web/.../leads/page.tsx` is touched by S1 and
S2.

## Implementation Tasks

Synthesized from this review's findings. Each task derives from a specific finding above. Run with
Claude Code or Codex; checkbox as you ship.

- [ ] **T1 (P1, human: ~3h / CC: ~25min)** — database — Add the marketing role enum, the grant helper and the five SELECT policies, in two migrations
  - Surfaced by: Section 1 "System boundaries" — deploy order and policy absences; section 3 table
  - Files: `packages/database/prisma/migrations/*_marketing_role_enum/`, `*_marketing_rls/`, `packages/database/prisma/rls/policies.sql`, `packages/database/prisma/schema.prisma`, `packages/database/src/rls.ts`
  - Verify: `pnpm --filter @shadhil/database test` with the new RLS file asserting granted, ungranted and the four policy absences
- [ ] **T2 (P1, human: ~2h / CC: ~20min)** — database — Lead INSERT and Activity INSERT policies with A1's teamId constraint, plus the reassign function with A2's NOT FOUND raise
  - Surfaced by: F1 (teamId fallback), F10 (zero-row silence), F9 (ownership is automatic, no extra step)
  - Files: same migration dir, `policies.sql`
  - Verify: db test proving a cross-project teamId is refused and that a reassign with no match raises rather than returning success
- [ ] **T3 (P1, human: ~2h / CC: ~20min)** — leads — Team resolution arm in `_createWithClient` that rejects, not falls through, when the project has no accepting team
  - Surfaced by: F1 and F3
  - Files: `apps/backend/src/leads/leads.service.ts`, `leads.service.test.ts`
  - Verify: unit test with `ProjectTeam` empty, and with only a closed team
- [ ] **T4 (P1, human: ~1h / CC: ~10min)** — web — One `MARKETING_ALLOWED` constant plus a single `MarketingRouteGate` in the project layout
  - Surfaced by: F4 (hand-synced list)
  - Files: `apps/web/src/lib/nav.ts`, `apps/web/src/components/shared/MarketingRouteGate.tsx`, project layout, `nav.test.ts`
  - Verify: nav test asserting four items; route test asserting `/leads/new` renders the not-authorized state
- [ ] **T5 (P1, human: ~2h / CC: ~20min)** — leads — Reassign service arm and the grant/target/team checks, with the state lane explicitly owned by the service
  - Surfaced by: F7
  - Files: `apps/backend/src/leads/leads.service.ts`, `leads.reassign.test.ts`
  - Verify: reassign allowed to a projected telecaller; refused cross-project, to a marketing user, to a closed team
- [ ] **T6 (P1, human: ~1h / CC: ~10min)** — leads — Marketing arm in `listConditions`; delete `listWhere` or add a parity test
  - Surfaced by: F5
  - Files: `apps/backend/src/leads/leads.service.ts`, `leads.service.test.ts`
  - Verify: phone-fragment search returns nothing, name search returns the row
- [ ] **T7 (P1, human: ~2h / CC: ~20min)** — leads — `contactFieldsFor(role)` projection applied in both mappers, plus the EXPLAIN assertion for the policy helper
  - Surfaced by: F6, F10
  - Files: `apps/backend/src/leads/leads.service.ts`, `leads.detail.test.ts`, `packages/database/test/`
  - Verify: both directions in one test; `EXPLAIN` shows one InitPlan
- [ ] **T8 (P2, human: ~4h / CC: ~30min)** — auth — Add the role to the eleven lockstep lists, including `jwt.ts`, `rls.ts`, `normalizeRole` and the creatable lists; correct the `ownerTypeForRole` comment
  - Surfaced by: Section 1 red flags; F8
  - Files: the eleven files in the plan's section 1 table
  - Verify: the cross-package parity test walking `RoleSchema.options`
- [ ] **T9 (P2, human: ~1h / CC: ~10min)** — dashboard — `leadsByCampaign` and `leadsByForm` buckets plus A6's indexes
  - Surfaced by: Performances finding 1
  - Files: `packages/api-types/src/dashboard.ts`, `apps/backend/src/dashboard/dashboard.service.ts`, `packages/database/prisma/schema.prisma`, dashboard page
  - Verify: service test asserting the buckets; `EXPLAIN` on the groupBy uses the index
- [ ] **T10 (P2, human: ~6h / CC: ~40min)** — leads — Import service, CSV reader, report shape, A3's route order and A7's caps
  - Surfaced by: F2, F10, A7
  - Files: `apps/backend/src/leads/{leads-import.service.ts,csv.ts,leads.controller.ts}`, `apps/backend/package.json`, `apps/web/src/components/leads/LeadImportDialog.tsx`, `leads/page.tsx`
  - Verify: parser cases, per-row report, 403 ungranted, caps, and a request to `/api/leads/export.csv` reaching the export handler
- [ ] **T11 (P2, human: ~3h / CC: ~25min)** — users — Grant/revoke endpoints, idempotent duplicate, non-marketing target refused, and the admin console editor
  - Surfaced by: Section 2 error handling gap
  - Files: `apps/backend/src/users/{marketing-projects.service.ts,users.controller.ts}`, `apps/web/src/components/users/UserDetailView.tsx`, `apps/web/src/hooks/queries/users.ts`
  - Verify: grant twice is idempotent; grant to a telecaller is 400
- [ ] **T12 (P3, human: ~2h / CC: ~20min)** — webhooks — Campaign/form columns, webhook write, backfill script and the detail panel
  - Surfaced by: plan section 8 (no review finding; carried so the task list matches the plan)
  - Files: `packages/database/prisma/schema.prisma`, `apps/backend/src/webhooks/meta-leadgen.service.ts`, `packages/database/scripts/backfill-lead-attribution.ts`, `apps/web/src/components/leads/LeadCampaignPanel.tsx`
  - Verify: backfill dry-run counts; webhook test writing the four columns

### Unresolved decisions

None. The two selectors were answered by the standing "rec" instruction and recorded in Scope
Challenge B.

### Completion summary

- Step 0: Scope Challenge — scope accepted as-is
- Reality rows: 7/7 applicable rows emitted (`PLAN_REALITY` line pending), 0 unverified premises
- Architecture Review: 3 issues found (export route shadowing, undefined no-accepting-team path, deploy order unstated)
- Code Quality Review: 3 issues found (duplicate projection, dead `listWhere`, missing 42501 translation)
- Test Review: diagram produced, 38 gaps identified (3 E2E, 0 eval)
- Performance Review: 3 issues found (two groupBy paths, policy helper cost, import transaction count)
- NOT in scope: written
- What already exists: written
- TODOS.md updates: 3 items proposed to user
- Failure modes: 1 critical gap flagged
- Unresolved decisions: 0 in this review
- Outside voice: disabled for this invocation (the user asked for the eng review; the adversarial subagent pass from /autoplan is recorded in the plan's section 14 as completed, Codex unavailable exit 124)
- Parallelization: 4 lanes, 2 parallel / 2 sequential
- Lake Score: N/A (no completeness-scored questions asked)

## GSTACK REVIEW REPORT

| Review          | Trigger                                          | Why                                                            | Runs | Status      | Findings                                                 |
| --------------- | ------------------------------------------------ | -------------------------------------------------------------- | ---- | ----------- | -------------------------------------------------------- |
| Eng Review      | `/plan-eng-review` on the marketing-manager plan | plan introduces a role, three DB policies and a new write path | 1    | ISSUES OPEN | 10 findings, all accepted and folded (A1-A7 plus T1-T12) |
| Scope Challenge | same                                             | 62 files estimate crossed both complexity thresholds           | 1    | PASS        | no feature cuts proposed, original arrangement kept      |
| Test Review     | same                                             | 38 new paths, 0 implemented                                    | 1    | GAPS        | 38 gaps (3 E2E), test plan artifact written              |
| Outside Voice   | same                                             | no cross-model pass requested for this invocation              | 0    | SKIPPED     | see plan section 14 for the /autoplan adversarial pass   |

VERDICT: ISSUES OPEN — 10 findings, every one accepted and mapped to T1-T12. No unresolved decisions.
Critical gaps: 1 (silent zero-row reassign, closed by A2).

NO UNRESOLVED DECISIONS
