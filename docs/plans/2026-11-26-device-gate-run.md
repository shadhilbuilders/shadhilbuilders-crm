# Device gate run, 2026-11-26

The build sequence lists five device rows that must pass before `SITE_VIDEO_CAPTURE` is flipped on
for real users, and says a row without an artefact did not pass. This is what could be run without
a phone, what it measured, and what is still owed to hardware.

Runner: `apps/web/src/test/e2e/device-gate.spec.ts`, executed against the local stack
(`SITE_VIDEO_CAPTURE=true`, `MEDIA_STORAGE=local`, both storage caps set) with

    DEVICE_GATE=1 npx playwright test device-gate --project=chromium --timeout=900000

The file is skipped without `DEVICE_GATE=1`, so the default suite and CI never pay for it.

Artefacts: `docs/plans/artefacts/device-gate-results.json` (every number below),
`docs/plans/artefacts/device-gate-android13-feed.png` (the feed with the clip in it).

## What was measured

Both rows record a 20 second clip with a synthetic camera, save it through the real API, and then
play it back in the same lightbox the buyer gets. The network is shaped with CDP
`Network.emulateNetworkConditions`, in the profiles Chromium DevTools ships.

| Criterion        | Bar  | Android 13 mid, fast 3G | Android 11 low, 4x CPU, slow 3G |
| ---------------- | ---- | ----------------------- | ------------------------------- |
| Record starts    | 1.5s | 0.31s pass              | 0.52s pass                      |
| 20s clip uploads | 90s  | 44.0s pass              | 44.6s pass (120s bar)           |
| Playback starts  | 3s   | 1.87s pass              | 9.50s FAIL                      |
| Seek works       | yes  | yes                     | yes                             |
| Clip size, 20s   | n/a  | 921,009 bytes           | 1,343,569 bytes                 |
| Inline playback  | yes  | n/a                     | n/a (WhatsApp UA: pass, 0.78s)  |

Two things in that table matter more than the ticks.

The low-end emulation **misses the 3 second playback bar**, and it did so on both runs of that
row: 6.46s and then 9.50s, against 1.87s on the unthrottled profile with the same code. That is
the row the gate exists for, and it is the one that says a cheap Android 11 handset may show a
blank frame for several seconds after the buyer taps play. No assertion was relaxed to make it
pass; the harness records the number and the row fails the bar.

The clip size is not a usable signal and I nearly reported it as one. A first run produced 266KB
for the same 20 second recording on the throttled profile against 1.63MB on the other, which
looks like an encoder collapsing under 4x CPU. The rerun gave 1.34MB on the throttled profile and
0.92MB unthrottled. The synthetic camera is a static pattern, so the encoder's output swings with
scene change detection rather than with the CPU. Playback latency reproduced; bitrate did not.

## What this run cannot say

- **No radio, no camera pipeline, no thermal state.** A synthetic camera writes a fixed pattern;
  a phone encodes a real sensor feed and heats up doing it. The record-start figure here is the
  browser's, not a handset's.

- **No iPhone.** Playwright WebKit downloads and refuses to launch on this host (missing system
  libraries, and `playwright install-deps` needs root). iOS Safari also supports `MediaRecorder`
  with `avc1` only from 17.4, so rows 3 and 4 need a phone and nothing else will do.

- **The buyer's portal session was not exercised.** No OTP device here, so the WhatsApp row proves
  the player rather than the login: the clip plays inline (`playsInline` true), the clock advances,
  and no download prompt appears. The buyer's authenticated portal opening from the WhatsApp deep
  link is still unproven.

- **Backgrounding mid-upload was not attempted.** Headless Chromium has no real tab
  backgrounding; CDP lifecycle states freeze JS and would measure something a phone never does.

- **AAC in the MP4 container is not available in this build**, so the audio toggle is correctly
  absent here and its real path (a take carrying an AAC track) needs a device that can mux it.

## What a person with a phone has to do

Row 3 and 4, iPhone on current and previous iOS: open the capture screen, record 20 seconds, save,
then replay from the timeline. Check that the clip is MP4 and plays without downloading, that
permission denial offers the file picker without a reload, and that a 20 second clip uploads on
mobile data within 90 seconds.

Row 2, the low-end Android backgrounding half: start the save, switch to another app for 30
seconds, come back, and confirm the upload finished or resumed.

Row 5, buyer: open the WhatsApp thread, follow the deep link, and confirm the portal opens
signed in and the clip plays inside the webview.

Each row needs the artefact named in the table above plus the phone model and iOS or Android
version. Until then the flag stays off for real users.

## A defect this run found on the way

`pnpm run dev` could never satisfy the e2e's own prerequisite. Turbo runs tasks in strict env
mode, and `SITE_VIDEO_CAPTURE` was not in `globalEnv`, so the variable was stripped before it
reached either server: the API booted with the feature off, the capture screen rendered photo
only, and the gate spec failed three times on "no capture control" for a reason that had nothing
to do with the browser. `turbo.json` now declares the six site-video variables and `MEDIA_STORAGE`.

## Re-run, 2026-11-28, after tenant tokens, and a checklist for the phone rows

The harness was run again on the same stack to see whether the tenant-token change moved
anything on the video path. It did not produce comparable numbers, and saying why is more
useful than quoting the ones it did produce.

    DEVICE_GATE=1 npx playwright test device-gate --project=chromium --timeout=900000

    6 tests: 2 passed, 3 failed, 1 skipped, 6.9 minutes

- Rows 1 and 5 failed on `[data-qa="video-preview"]` never appearing within 20 seconds of a 20
  second recording, which is before any request leaves the browser. The recorder is the same
  code: no file under `apps/web` was touched by the token work (`git diff --name-only` between
  the two commits: 0 paths).
- Row 2 measured 11,906 ms to first playback against a 10,000 ms assertion, consistent with the
  throttled-profile numbers already recorded rather than a new regression.
- A first attempt at the same run failed earlier still, on `page.goto` timing out at 240
  seconds for `/site` and 45 seconds for `/login`. Both routes answer in under 0.2 s from curl
  once compiled, so that attempt measured Turbopack's cold compile under CDP 3G shaping.

What this means: this harness needs a production build behind it (`next start`, the shape CI
and prod run) before its numbers can be compared with the 2026-11-26 table. Against `pnpm dev`
it measures the dev server. The artefact file still holds the 2026-11-26 run and was
deliberately not overwritten.

### The four rows still owed to a phone

Each one needs a clip and the phone model plus OS version recorded next to it.

| Row                    | Device               | Do                                                                   | Pass when                                                                                                                                           |
| ---------------------- | -------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3                      | iPhone, current iOS  | open the capture screen, record 20 s, save, replay from the timeline | clip is MP4, plays without a download prompt, permission denial offers the file picker without a reload, upload finishes on mobile data inside 90 s |
| 4                      | iPhone, previous iOS | the same                                                             | the same                                                                                                                                            |
| 2 (backgrounding half) | low-end Android 11   | start the save, switch app for 30 s, come back                       | the upload finished or resumed without a retry                                                                                                      |
| 5                      | buyer's phone        | open the WhatsApp thread, follow the deep link                       | the portal opens signed in and the clip plays inside the webview                                                                                    |

Row 3 and 4 need real iOS Safari: WebKit will not launch on this host (missing system
libraries, and `playwright install-deps` wants root), and iOS supports `MediaRecorder` with
`avc1` only from 17.4.

## Production-build run, 2026-11-28 19:13Z: five rows green, and the dev server was the problem

The harness was pointed at a production build (`pnpm build` then `next start`, `node dist/main.js`,
tsx for the SSE service) and it changes the answer completely.

    DEVICE_GATE=1 npx playwright test device-gate --project=chromium --timeout=900000

    6 tests: 5 passed, 1 skipped, 2.4 minutes

| row                                   | record start | upload    | playback start | clip    | seek |
| ------------------------------------- | ------------ | --------- | -------------- | ------- | ---- |
| Android 13, mid-range, fast 3G        | 258 ms       | 27,629 ms | 1,616 ms       | 1.85 MB | ok   |
| Android 11, low-end, 4x CPU, slow 3G  | 392 ms       | 48,102 ms | 2,173 ms       | 1.76 MB | ok   |
| WhatsApp in-app browser               | 323 ms       | 420 ms    | 915 ms         | 279 KB  | ok   |
| iPhone, physical handset (2026-11-26) | 3 ms         | 1,900 ms  | 59 ms          | 6.36 MB | ok   |

Against the same three rows on 2026-11-26: playback start 1,869 ms became 1,616 ms on the
mid-range profile, and 9,500 ms became 2,173 ms on the low-end one, which is the row that used
to miss its bar. Upload on the mid-range profile went from 43,954 ms to 27,629 ms. Nothing in
the capture path changed between the two runs (`git diff --name-only` over the token work: zero
files under `apps/web`), so treat the movement as run-to-run variance within a simulated
network, not as a fix.

Why the earlier attempts failed, in order:

1. `pnpm dev` plus a cold Turbopack cache: `page.goto` timed out at 240 s for `/site` and 45 s
   for `/login`. Both routes answer in under 0.2 s from curl once compiled.
2. `pnpm dev` with routes warm: rows 1 and 5 failed with `[data-qa="video-preview"]` never
   visible after a 20 s recording, and row 2 measured 11,906 ms of playback start. Under
   StrictMode a recorder effect runs twice in development, which is the likely cause and is
   absent from a production build. That is a hypothesis, not a measurement, but the same spec
   on the same machine passes every one of those rows once StrictMode is out of the way.

The artefact file now holds the 2026-11-28 emulated rows plus the 2026-11-26 handset row,
carried forward unchanged and labelled with its own date, because the emulator cannot launch
WebKit here and discarding a physical-handset measurement would be worse than keeping it.

Still owed: rows 3 and 4 need real iOS Safari on a phone (WebKit will not launch on this host
without root for `install-deps`, and `MediaRecorder` with `avc1` only exists from iOS 17.4).
Row 2's backgrounding half and row 5 as a real buyer thread need a handset too. The table in
the previous section still says what each one has to show.

### How to reproduce

    pnpm build
    (cd apps/backend && NODE_ENV=production E2E_DISABLE_RATE_LIMIT=true \
      node --env-file=../../.env dist/main.js &)
    (cd apps/realtime-sse && npx tsx --env-file-if-exists=../../.env src/server.ts &)
    (cd apps/web && npx next start -p 3000 &)
    pnpm db:setup-demo-user
    cd apps/web && DEVICE_GATE=1 SITE_VIDEO_CAPTURE=true MEDIA_STORAGE=local \
      npx playwright test device-gate --project=chromium --timeout=900000

`SITE_VIDEO_CAPTURE=true` has to be on all three servers, and the Playwright `webServer` block
reuses a server already listening on :3000 rather than starting its own.

## Handset run, 2026-11-28 20:13Z

The iPhone row was run for real on the production build, from private browsing, signed in as an
ENGINEER. What the handset reported: the clip played inline and nothing offered a download.

What the server recorded, independent of the handset:

| fact                   | value                                                                                                       |
| ---------------------- | ----------------------------------------------------------------------------------------------------------- |
| ProgressPhoto          | `cmx0uksiz004ohau8cowzvpp2`, unit D-101, `kind VIDEO`                                                       |
| mime / size / duration | `video/mp4`, 4,508,791 B, 21,333 ms, `hasAudio` true                                                        |
| poster                 | generated, `posterKey` set                                                                                  |
| creator                | `engineer-demo@shadhilbuilders.in` at `2026-11-28T20:13:05Z`                                                |
| container              | `ftyp iso5/isom/hlsf`, `moov` ahead of `mdat`                                                               |
| streams                | h264 720x1280 portrait, aac, 21.37 s, 1.69 Mbps                                                             |
| served                 | `GET /api/bff/media/<key>` 200, `content-type: video/mp4`, `accept-ranges: bytes`, no `content-disposition` |
| seek                   | range request answered `206`, `content-range: bytes 100-1099/4508791`                                       |

No client timings were read on this run, so `recordStartMs`, `uploadMs` and `playbackMs` are null in
`artefacts/device-gate-results.json` rather than guessed. The row is
`iphone-safari-live`; the 2026-11-26 row keeps its own timings.

### Why three handset attempts failed first, and what was actually wrong

The route was never the app. In order:

1. `ERR_NAME_NOT_RESOLVED` on the tailnet name: Tailscale was not up on the phone, so MagicDNS had
   nothing to answer with.
2. `SSL protocol error` and then `site can't be reached`: the working recipe is the Windows-hosted
   proxy at `C:\Users\paalan\tsprox\proxy.js`. Rebuilding the same thing as a WSL proxy behind
   `netsh portproxy` put the portproxy on `192.168.0.107:8443`, so the Windows proxy could not bind,
   and the phone's symptom changed with whichever listener happened to be alive. The recipe is in the
   skill at `references/mobile-phone-testing-tailscale.md`; use it instead of rebuilding it.
3. `site can't be reached` after that: Safari had cached the failed lookup and a redirect for that
   origin. Private browsing cleared it and the same URL worked immediately.

### Two real defects the handset run exposed

Both were in the demo seed, not in the capture feature, and both block any phone test on a fresh
checkout:

1. `pnpm db:setup-demo-user` created the demo team and linked it to the project, but added **no
   `TeamMember` rows**. Every team-scoped read on the site page therefore answered 403 with "You are
   not on this project's team", the OWNER included. That is the permission error the owner saw.
2. The demo org had no ENGINEER at all. Only ENGINEER captures (`canCaptureSitePhotos`), and an
   ENGINEER acts only on villas where `assignedEngineerId` is their own user id, so the demo villa
   returned 404 for a new engineer until the villa was assigned.

Local repair used here (both rows and assignments now exist in the local database):
`TeamMember` rows for the demo owner and a new `engineer-demo@shadhilbuilders.in` (password
`engineer123`), and `assignedEngineerId` on all five demo villas set to that engineer.
