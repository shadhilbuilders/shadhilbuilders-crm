# Telephony slice 1 (FreJun) - what exists, what is verified, what is not

Branch `feat/telephony-slice-1`. Nothing is merged, pushed or deployed. Feature
is dark until an organisation is configured (step 3 below), so merging it cannot
change behaviour for anyone.

Plan and review: `.hermes/plans/2026-12-10_203900-frejun-telephony-slice-1.md`.

## 1. What is built

| Piece      | File                                                   | What it does                                                                             |
| ---------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Schema     | `packages/database/prisma/schema.prisma`               | `Call` + three enums, `User.frejunAgentId`, `Organization.telephonyDid/telephonyEnabled` |
| Migration  | `.../migrations/20261211060000_telephony_slice_1/`     | table, GRANTs, RLS policies, and the two partial unique indexes                          |
| Seam       | `apps/backend/src/telephony/telephony.provider.ts`     | `startCall`, `fetchRecordingUrl`, `parseEvent`, typed `TelephonyError`                   |
| FreJun     | `apps/backend/src/telephony/frejun.provider.ts`        | v2 management, v1 placement, defensive status mapping, E.164 helper                      |
| Placement  | `calls.service.ts` + `telephony.controller.ts`         | five guards, row-first insert, provider call, FAILED on failure                          |
| Webhook    | `webhooks.controller.ts` + `frejun-signature.guard.ts` | signature, dedupe, org resolution from the DID, apply                                    |
| Events     | `call-events.service.ts`                               | maps a parsed event onto the Call row as CRON_SERVICE                                    |
| Recordings | `recording-archive.service.ts`                         | cron + claim lease, copy to `StorageProvider`, READY/FAILED                              |
| Playback   | `storage/media-access.service.ts`                      | `Call` added to the media owner resolver                                                 |
| DTOs       | `packages/api-types/src/telephony.ts`                  | `StartCallDto`, `CallDto`, blocked reasons                                               |

## 2. What is verified (and how)

- `pnpm --filter @shadhil/backend test` -> 140 files, 2455 tests pass.
- `turbo run type-check --filter=@shadhil/backend` -> 4/4 tasks.
- `eslint --max-warnings 0` -> 0 errors.
- `node scripts/check-bare-prisma.mjs` -> passes (no bare client outside `withRlsContext`).
- Migration applied to the dev database and to `shadhil_crm_test` (139 migrations, FORCE RLS tables 34).
- Live, against the real FreJun account: `Api-Key` on `/api/v2` returns 200; the same header on `/api/v1/integrations/call-to-voip/` reaches the business rules (so auth is right); `Bearer base64(id:secret)` is rejected there, contradicting the docs.
- Unit tests pin the mapping table, the E.164 rules, the parser against the documented payload shapes, the signature guard, and the media owner arm.

## 3. Turning it on (once, per organisation)

```sql
UPDATE "Organization" SET "telephonyDid" = '+91...', "telephonyEnabled" = true WHERE id = '<org>';
UPDATE "User" SET "frejunAgentId" = '<user_id from GET /api/v2/integrations/users/>' WHERE id = '<user>';
```

Environment (already in `.env` locally, needs Coolify in prod): `FREJUN_API_KEY`,
`FREJUN_CLIENT_SECRET`, `FREJUN_DID`, `FREJUN_WEBHOOK_URL`. `FREJUN_CLIENT_SECRET`
must be SINGLE-QUOTED in `.env` if it contains `$`, or
`packages/database/scripts/reset-test-db.sh` dies on `set -u` (it sources the file).

## 4. The live test, when FreJun clears the number

Currently blocked: placement returns `400 Number not verified for outbound calls`.
Once that clears:

1. `PATCH` the two webhooks to a reachable callback, or deploy the guard fix so
   the production URL is accepted (the two subscriptions already exist, ids 2111
   and 2112, and currently 401 against production).
2. `POST /api/telephony/calls {leadId}` for a lead whose owner has an agent id.
3. Answer the customer leg, then the softphone leg.
4. Expect: `call.status` events (answered, completed) and `call.recording`.
5. Check the `Call` row flips to `COMPLETED`, `durationSec` is seconds not ms,
   and the archive job moves the recording to `READY` with a key the media route
   serves.

Two numbers still unknown and worth capturing then: the DID's concurrent-call
cap, and the sticky-agent fallback when the owner is busy.

## 5. The UI: history shipped, dialer blocked on FreJun

Shipped (2026-12-11): a `Calls` card on the lead page, below the visits panel and
above the timeline. `apps/web/src/components/leads/call-history.tsx` renders one
row per call with a status dot, direction, duration in tabular numerals, the
customer's number and, when the archive job has the bytes, a native `<audio>`
player pointed at the authenticated BFF path. `recordingUrl` is computed on the
server through `storage/media-display.ts`, so the browser never handles a storage
key and a recording can never leak as a public URL.

NOT shipped, and the reason is a vendor gate rather than time:

- **No Call button.** FreJun's browser calling is the **Dialer Widget**, an
  iframe at `https://dialer.frejun.com/` driven by `postMessage`
  (`ready` -> `authorize` -> `initiate-call`). It needs an OAuth **access token**
  plus the agent's FreJun email. FreJun OAuth is a per-user consent flow
  (authorize URL -> `code` -> token exchange); our current integration uses the
  API key, which the widget does not accept. Placing a call through the API
  without the widget means the customer's phone rings with no audio path at our
  end, which is worse than no button, so the button is not wired.
- **No in-call bar** (timer, mute, hang up). Those controls live inside the
  widget's own UI until we drive the iframe.
- **No call transfer.** Vendor supports it; slice 1 is not.

To finish the dialer, in this order:

1. Decide the consent model: one FreJun account authorising the app (simplest,
   all agents share `contact@shadhilbuilders.in`) or per-agent OAuth (each
   telecaller authorises once, and the token belongs to them).
2. Add the token exchange to the backend and store refresh tokens per user,
   encrypted, next to `User.frejunAgentId`.
3. Host the iframe in a `TelephonyProvider` at app shell level, send
   `authorize` on every `ready`, and route `incoming-call` to a visible panel.
4. Then wire the Call button: our `POST /api/telephony/calls` still creates the
   row and takes the two locks, and the widget's `initiate-call` carries our
   `transaction_id` so the webhook lands on the same row.

Still open outside the dialer:

- **Missed-call notification.** The event arrives and the row updates, but
  nobody is notified. The `Notification` insert policy is owner-scoped and the
  webhook runs as CRON_SERVICE, so this needs its own policy or a service path
  (the review's Task 6 remainder).
- **Transcription.** Not bought, not wired.

## 6. Watch items

- The FreJun trial has ONE user. Five-agent concurrency is untested until more
  licences exist.
- `WebhookEvent.externalId` is globally unique; two orgs sharing one FreJun
  account would collide. Fine today (one account per deployment).
- The `Call` update policy lets an agent update their own row. That exists only
  so placement can write `providerCallId` / `FAILED`; staff never change call
  state otherwise.
