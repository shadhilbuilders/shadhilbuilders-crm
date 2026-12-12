// MediaController.read for call recordings (2026-12-12).
// protects= a .wav/.mp3 key streams with byte ranges, so a player gets a 206 and
//           a Content-Range it can turn into a duration and a scrubber, and is
//           labelled audio/wav rather than audio/mpeg or octet-stream;
// fails_when= a recording takes the buffered path (the player renders, plays,
//           and reports duration: null with the playhead stuck at 0:00 - the
//           exact complaint against the first archived call), or an image key
//           starts taking the streaming path and loses its sniffed type;
// no_claim= the BFF relay (apps/web route tests) and the provider's range maths
//           (local-disk.storage.test.ts), both covered elsewhere.
import { PassThrough } from 'node:stream';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MediaController } from './media.controller';

const WAV_KEY = 'org-1/up1/call.wav';
const MP3_KEY = 'org-1/up1/call.mp3';
const IMAGE_KEY = 'org-1/up1/photo.png';
const BYTES = Buffer.from(Array.from({ length: 100 }, (_, i) => i));

function web(buf: Buffer): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      c.enqueue(new Uint8Array(buf));
      c.close();
    },
  });
}

function fakeRes() {
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on('data', (c: Buffer) => chunks.push(c));
  const headers: Record<string, string> = {};
  const res = Object.assign(sink, {
    statusCode: 200,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
  });
  const done = new Promise<void>((resolve) => sink.on('end', resolve).on('close', resolve));
  return { res, headers, done, body: () => Buffer.concat(chunks) };
}

function build() {
  const storage = {
    // The buffered path (images and documents) still uses this.
    read: vi.fn(async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    stat: vi.fn(async () => ({ size: 100, mimeType: 'audio/wav', isPrivate: true })),
    readStream: vi.fn(async (_k: string, range?: { start: number; end?: number }) => {
      if (range === undefined) {
        return {
          status: 200 as const,
          // ImageKit answers a signed original URL with 200 and the whole
          // object whatever range was asked for; the controller cuts it.
          headers: { 'content-length': '100' },
          body: web(BYTES),
        };
      }
      const end = Math.min(range.end ?? 99, 99);
      return {
        status: 206 as const,
        headers: { 'content-range': `bytes ${range.start}-${end}/100` },
        body: web(BYTES.subarray(range.start, end + 1)),
      };
    }),
  };
  const access = { assertReadable: vi.fn(async () => undefined) };
  const ctrl = new MediaController(storage as never, access as never);
  const read = async (key: string, range?: string) => {
    const r = fakeRes();
    const req = { user: { organizationId: 'org-1' }, headers: range ? { range } : {} };
    await ctrl.read(req as never, encodeURIComponent(key), r.res as never);
    await r.done;
    return r;
  };
  return { storage, access, read };
}

let h: ReturnType<typeof build>;
beforeEach(() => {
  h = build();
});

describe('call recordings', () => {
  it('gives the browser a 206 for its opening bytes=0- probe', async () => {
    // This is the request a <audio> element actually makes. A 206 with a
    // Content-Range is what lets Chrome compute the length of the clip.
    const r = await h.read(WAV_KEY, 'bytes=0-');
    expect(h.storage.readStream).toHaveBeenCalledWith(WAV_KEY, { start: 0 });
    expect(r.res.statusCode).toBe(206);
    expect(r.headers['content-range']).toBe('bytes 0-99/100');
    expect(r.headers['content-type']).toBe('audio/wav');
    expect(r.body()).toEqual(BYTES);
  });

  it('answers a whole-file request with Accept-Ranges and a length', async () => {
    const r = await h.read(WAV_KEY);
    expect(r.res.statusCode).toBe(200);
    expect(r.headers['content-type']).toBe('audio/wav');
    expect(r.headers['accept-ranges']).toBe('bytes');
    expect(r.headers['content-length']).toBe('100');
    expect(r.body()).toEqual(BYTES);
  });

  it('seeks inside a recording', async () => {
    const r = await h.read(WAV_KEY, 'bytes=50-59');
    expect(r.res.statusCode).toBe(206);
    expect(r.headers['content-range']).toBe('bytes 50-59/100');
    expect(r.body()).toEqual(BYTES.subarray(50, 60));
  });

  it('types an older mp3 row as audio/mpeg, not as a WAV', async () => {
    const r = await h.read(MP3_KEY);
    expect(r.headers['content-type']).toBe('audio/mpeg');
  });

  it('leaves images on the buffered, sniffed path', async () => {
    const r = await h.read(IMAGE_KEY);
    expect(h.storage.readStream).not.toHaveBeenCalled();
    expect(h.storage.read).toHaveBeenCalledWith(IMAGE_KEY);
    // The bytes say PNG, so the type does too, whatever the key claims.
    expect(r.headers['content-type']).toBe('image/png');
  });

  it('still checks access before reading a byte', async () => {
    h.access.assertReadable.mockRejectedValueOnce(new Error('nope'));
    await expect(h.read(WAV_KEY)).rejects.toThrow('nope');
    expect(h.storage.readStream).not.toHaveBeenCalled();
    expect(h.storage.read).not.toHaveBeenCalled();
  });
});
