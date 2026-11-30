# Device gate: what is left, and how to close each row

`SITE_VIDEO_CAPTURE` is on in production. The gate that was supposed to precede that flip is
partly done: two Apple-handset runs exist, two Android rows have only ever been emulated
Chromium with a synthetic camera, and the buyer's WhatsApp in-app browser has only been
faked by setting the UA string on a desktop. This page is the work order for the rest. A row
without an artefact did not pass.

Everything already measured is in `docs/plans/artefacts/device-gate-results.json`, and the
history of how the numbers were taken is in `2026-11-26-device-gate-run.md`.

## Where each row stands on 2026-11-30

| Row                    | State                                                                                                                                           | Evidence                   |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| Android 13 mid-range   | Emulated only (Chromium, Pixel viewport, fake camera, fast 3G). 5 of 5 criteria pass                                                            | results.json, row 1        |
| Android 11 low-end     | Emulated only (4x CPU throttle, slow 3G). Playback 2,173 ms, inside the 3 s bar                                                                 | results.json, row 2        |
| iPhone, current iOS    | Real handset, twice. 59 ms lightbox paint on the 2026-11-26 run; server-verified container, codecs, 206 range and inline playback on 2026-11-28 | results.json, rows 4 and 5 |
| iPhone, previous iOS   | Never run                                                                                                                                       | none                       |
| Buyer, WhatsApp in-app | Emulated UA on desktop Chromium only. Portal login as a buyer was never exercised                                                               | results.json, row 3        |

Two corrections to older notes, because both were still being read as fact: the 9.50 s
playback failure was a 2026-11-26 emulator reading, not a live defect, and the 21.33 s clip
stored from the 2026-11-28 handset run proves the recorder and the pipeline on a real iPhone
(ftyp iso5/isom/hlsf, h264 720x1280 portrait, aac, moov ahead of mdat).

## The four rows still owed

### 1. Android 13 mid-range, Chrome

Phone: any Redmi Note class handset on Android 13, Chrome updated to current.
Pass bars: record starts under 1.5 s, a 20 s clip uploads within 90 s on throttled 3G,
playback starts under 3 s, seek works, and the file's own container is MP4 with H.264 Main or
Baseline and no B-frames.

1. Open the site route for a villa assigned to your ENGINEER login, with `?timings=1`.
2. Tap Record, wait for the 3 s countdown to clear, read `recordStartMs` off the overlay.
3. Record 20 s, save, and time the upload from the progress bar to "Saved".
4. Open the clip from the feed, time tap to first frame, then scrub to the middle and back.
5. Pull the stored file (`ProgressPhoto.key`) and run
   `ffprobe -v error -show_entries stream=codec_name,profile,width,height,has_b_frames -of json <file>`.

Artefact: a screenshot of the timings overlay, the ffprobe JSON, and one line in
`device-gate-results.json` naming the handset, Chrome version, and the four numbers.

### 2. Android 11 low-end, Chrome

Same steps as row 1, with the upload bar at 120 s instead of 90 s, plus one extra check:
background the browser mid-upload and bring it back. The clip must finish, not restart.

Artefact: same set, plus a note that the backgrounding survived (or a recording of it failing).

### 3. iPhone, previous iOS, Safari

Any iPhone that cannot run the current iOS release, on Safari.
Pass bars: same as row 1, plus permission denial recovering without a reload, and MP4
recording working at all (iOS only supports in-app recording; a Photos `.mov` is refused by
design with "iPhone videos are HEVC").

The denial case: deny the camera at the prompt, confirm the message names what to do, then
allow it on the next tap without reloading the page.

Artefact: the timings screenshot, and a sentence on the denial path. `seekLanded` was left
null on the 2026-11-28 run because nobody reported the scrub landing, so report it this time.

### 4. Buyer, WhatsApp in-app browser, Android and iOS

This one needs a real buyer conversation, not a UA string.
Pass bars: the portal link opens inside WhatsApp, the clip plays inline, and no download
prompt appears.

1. Capture a fresh clip on the villa the buyer owns.
2. Let the delivery go out (or resend it from the site update card).
3. Open the link in WhatsApp on both an Android and an iPhone, signed in as the buyer.
4. Play the clip, then scrub.

Artefact: a screen recording per platform, plus the `SiteUpdateDelivery` row id and its status.

## Why not do these from here

The emulated rows cannot produce a real codec profile, and headless Chromium's fake camera
cannot prove a phone's hardware encoder. The Android row that matters is the one where the
encoder decides whether the file is High profile with B-frames, which Android WhatsApp refuses.
The runner is `apps/web/src/test/e2e/device-gate.spec.ts`, skipped unless `DEVICE_GATE=1`, and
it needs a running stack:

    SITE_VIDEO_CAPTURE=true MEDIA_STORAGE=local \
      DEVICE_GATE=1 npx playwright test device-gate --project=chromium --timeout=900000

Phone access to a local stack goes through the Windows-hosted proxy described in the
`mobile-phone-testing-tailscale` reference in the shadhil-crm-dev skill. Rebuilding that proxy
as a WSL one behind `netsh portproxy` does not work; the recipe there is the working one.
