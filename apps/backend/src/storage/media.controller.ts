// Media controller - upload + read chat attachments.
//
// MEDIA (2026-09-17):
//   POST /api/media   - accept { filename, mimeType, base64 } (JSON, because
//                       the BFF proxy reads request.text() and re-posts as
//                       JSON - multipart would be re-serialized and break).
//                       Validates type/size, saves via StorageProvider,
//                       returns { key, mimeType, filename, size }.
//   GET  /api/media/:key - stream the stored file back to the web pane
//                       (proxied through the BFF).
//
// Auth: global JwtAuthGuard (not @Public). Upload and read both require a
// logged-in session. Upload writes into the CALLER's org namespace; read
// refuses any key whose first path segment is not the caller's org
// (media-key-scope.ts). The key namespace is the tenant wall, because the
// stored bytes carry no RLS of their own.
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Inject,
  NotFoundException,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { Response } from 'express';
import { z } from 'zod';

import type { AuthedRequest } from '../auth/jwt-auth.guard';
import { MediaAccessService } from './media-access.service';
import { parseRangeHeader, resolveSuffix } from './parse-range';
import { MAX_UPLOAD_BYTES } from './storage.limits';
import { sniffMime, reconcileUploadMime } from './sniff-mime';
import { STORAGE_PROVIDER } from './storage.tokens';
import type { StorageProvider } from './storage.provider';

// Upload cap moved to the shared storage.limits.ts module (issue #7 slice 1:
// the customer-progress module needs the same cap; one definition, two
// consumers).

const ALLOWED_MIME_PREFIXES = ['image/', 'application/pdf', 'text/', 'video/', 'audio/'];

const UploadSchema = z.object({
  filename: z.string().min(1).max(255),
  mimeType: z.string().min(1).max(120),
  // base64 data WITHOUT the data: prefix (client strips it). Validated
  // non-empty + size-bounded after decode.
  base64: z.string().min(1),
});

@ApiTags('media')
@ApiBearerAuth('jwt')
@Controller('media')
export class MediaController {
  constructor(
    @Inject(STORAGE_PROVIDER) private readonly storage: StorageProvider,
    @Inject(MediaAccessService) private readonly mediaAccess: MediaAccessService,
  ) {}

  @Post()
  @ApiOperation({
    summary: 'Upload a chat attachment (image/doc/video/audio). Returns a storage key.',
  })
  async upload(
    @Req() req: AuthedRequest,
    @Body() body: unknown,
  ): Promise<{ key: string; mimeType: string; filename: string; size: number }> {
    const parsed = UploadSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException('Invalid upload payload');
    }
    const { filename, base64 } = parsed.data;
    // The declared type is only checked against the broad prefix allowlist
    // below; the STORED type comes from the bytes (see reconcileUploadMime).
    const declaredMimeType = parsed.data.mimeType;

    if (!ALLOWED_MIME_PREFIXES.some((p) => declaredMimeType.startsWith(p))) {
      throw new BadRequestException(`Unsupported media type: ${declaredMimeType}`);
    }

    let buf: Buffer;
    try {
      buf = Buffer.from(base64, 'base64');
    } catch {
      throw new BadRequestException('Invalid base64 payload');
    }
    if (buf.length === 0) throw new BadRequestException('Empty file');
    if (buf.length > MAX_UPLOAD_BYTES) {
      throw new BadRequestException(`File too large (max ${MAX_UPLOAD_BYTES / (1024 * 1024)}MB)`);
    }

    // Same rule as the progress-photo upload: record what the BYTES are, not
    // what the filename implied. Falls back to the client's declaration when
    // the format is one we cannot identify (office documents, archives) - the
    // controller-wide prefix allowlist already vetted it.
    const mimeType = reconcileUploadMime(buf, declaredMimeType)?.mimeType ?? declaredMimeType;

    const stored = await this.storage.save(buf, {
      organizationId: req.user!.organizationId,
      mimeType,
      filename,
    });
    return {
      key: stored.key,
      mimeType: stored.mimeType,
      filename: stored.filename,
      size: stored.size,
    };
  }

  @Get(':key')
  @ApiOperation({ summary: 'Read a stored chat attachment by key.' })
  async read(
    @Req() req: AuthedRequest,
    @Param('key') key: string,
    @Res() res: Response,
  ): Promise<void> {
    // The key may contain slashes (org/id/filename) - the frontend URL-encodes
    // it when building /api/media/:key, so decode here (Nest 12 route is a
    // single :key segment).
    let decoded: string;
    try {
      decoded = decodeURIComponent(key);
    } catch {
      throw new NotFoundException('Media not found');
    }
    // TENANT + ROW WALL (2026-11-07). Two checks, in this order:
    //   1. the key's org segment must be the caller's org (cheap, no query);
    //   2. an owning row must be VISIBLE under the caller's RLS context.
    // Row RLS protects the row; these protect the BYTES it points at. Without
    // (2) a session could read a photo hidden from them just by holding the
    // key. 404 either way - a 403 would confirm the key exists.
    await this.mediaAccess.assertReadable(req.user!, decoded);
    // AUDIO AND VIDEO STREAM WITH RANGES (2026-12-12). This used to key on
    // `.mp4` alone, so an archived call recording (.wav, .mp3) took the
    // buffered path below, which answers a `Range` request with a plain 200 and
    // no `Accept-Ranges`. Chrome then cannot compute the clip's length: the
    // player renders, the audio plays, and the duration reads null with the
    // playhead stuck at 0:00. Measured in production on the first two archived
    // calls. Images and documents deliberately stay on the buffered path even
    // when the request carries a Range, because their Content-Type is sniffed
    // from the bytes and a phone routinely names a JPEG `.png`.
    if (isSeekableKey(decoded)) {
      await this.streamObject(req, res, decoded, guessMime(decoded));
      return;
    }
    const data = await this.storage.read(decoded);
    if (data === null) throw new NotFoundException('Media not found');
    // Write the raw bytes directly to the response (no StreamableFile envelope,
    // no JSON serialization) so <img>/<a> load the exact file bytes.
    //
    // CONTENT-TYPE COMES FROM THE BYTES, NOT THE FILENAME (2026-11-06). The
    // key's extension is user-supplied and frequently lies: a phone's camera
    // roll names a JPEG `IMG_2676.PNG`, and serving that as `image/png` makes
    // the browser drop it outright under `X-Content-Type-Options: nosniff`
    // (set in apps/web/next.config.ts) - the image renders as nothing. Sniff
    // the magic number first and only fall back to the extension for formats
    // we cannot identify (documents, archives).
    res.setHeader('Content-Type', sniffMime(data) ?? guessMime(decoded));
    res.setHeader('Content-Length', String(data.length));
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.end(data);
  }

  /** Stream a clip: honours a single `Range`, answers 206/416, ends if the client leaves. */
  private async streamObject(
    req: AuthedRequest,
    res: Response,
    key: string,
    contentType: string,
  ): Promise<void> {
    const parsed = parseRangeHeader(req.headers.range);
    let range;
    if (parsed.kind === 'range') range = parsed.range;
    if (parsed.kind === 'suffix') {
      const info = await this.storage.stat(key);
      if (info === null) throw new NotFoundException('Media not found');
      range = resolveSuffix(parsed.length, info.size);
    }
    const object = await this.storage.readStream(key, range);
    if (object === null) throw new NotFoundException('Media not found');

    // UPSTREAM THAT IGNORES Range (2026-11-24). ImageKit answers a signed
    // original URL with 200 and the whole object no matter what range is asked
    // for, and the service reports that honestly rather than mislabelling it as
    // a 206. The consequence is not cosmetic: Safari will not seek a response
    // that came back 200, so the player's scrubber is dead until the download
    // finishes. So when a range was asked for and upstream answered 200, the
    // window is cut here. The clip still crosses the CDN in full, which is the
    // price; the ceiling is 14 MiB, and a correct 206 is what makes seeking work
    // at all.
    if (range !== undefined && object.status === 200 && object.body !== null) {
      const size = await this.sizeOf(key, object.headers);
      if (size !== null) {
        const end = range.end === undefined ? size - 1 : Math.min(range.end, size - 1);
        res.status(206);
        res.setHeader('Content-Range', `bytes ${range.start}-${end}/${size}`);
        res.setHeader('Content-Length', String(end - range.start + 1));
        res.setHeader('Content-Type', contentType);
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Cache-Control', 'private, max-age=3600');
        try {
          await pipeline(readWindow(object.body, range.start, end), res);
        } catch {
          res.destroy();
        }
        return;
      }
    }

    res.status(object.status);
    for (const [name, value] of Object.entries(object.headers)) res.setHeader(name, value);
    // The caller passed the type it wants; the provider's is advisory (ImageKit
    // labels these WAVs audio/vnd.wave, which some players refuse).
    res.setHeader('Content-Type', contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    // A length on the wire is what lets a player show a duration and a
    // scrubber; without it Chrome plays the clip and reports `duration: null`.
    // The provider usually sent one (copied above); ask for the size when it did
    // not, and only for a full response - a 206 already carries its own.
    if (object.status === 200 && object.headers['content-length'] === undefined) {
      const size = await this.sizeOf(key, object.headers);
      if (size !== null) res.setHeader('Content-Length', String(size));
    }
    if (object.body === null) {
      res.end();
      return;
    }
    try {
      await pipeline(Readable.fromWeb(object.body as never), res);
    } catch {
      // A seek or a closed tab destroys the response mid-stream: not an error.
      res.destroy();
    }
  }

  /**
   * The object's size: the provider's own `content-length` when it sent one,
   * otherwise a stat. Needed only on the range-cut path, where the window's end
   * and the `Content-Range` denominator both depend on it.
   */
  private async sizeOf(key: string, headers: Record<string, string>): Promise<number | null> {
    const raw = headers['content-length'];
    const parsed = raw === undefined ? Number.NaN : Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
    const info = await this.storage.stat(key);
    return info === null ? null : info.size;
  }
}

/**
 * The `[start, end]` window of an already-open object, skipping forward from
 * byte 0. Used only when upstream ignored a Range, so the early bytes are
 * discarded rather than asked for again; the source connection is destroyed as
 * soon as the window is complete.
 */
function readWindow(body: ReadableStream<Uint8Array>, start: number, end: number): Readable {
  const source = Readable.fromWeb(body as never) as Readable;
  return Readable.from(
    (async function* window() {
      let seen = 0;
      for await (const chunk of source) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        const from = Math.max(0, start - seen);
        const to = Math.min(buf.length, end - seen + 1);
        if (to > from) yield buf.subarray(from, to);
        seen += buf.length;
        if (seen > end) break;
      }
      source.destroy();
    })(),
  );
}

/** Infer a coarse Content-Type from the key's filename, for the GET serve. */
function guessMime(key: string): string {
  const ext = key.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'pdf':
      return 'application/pdf';
    case 'mp4':
      return 'video/mp4';
    case 'webm':
      return 'video/webm';
    case 'mp3':
      return 'audio/mpeg';
    case 'wav':
      return 'audio/wav';
    case 'm4a':
      return 'audio/mp4';
    case 'aac':
      return 'audio/aac';
    case 'ogg':
    case 'oga':
      return 'audio/ogg';
    default:
      return 'application/octet-stream';
  }
}

/**
 * Whether the browser may seek this key, which decides if it is streamed with
 * byte ranges instead of buffered.
 *
 * True for the extensions a media element opens. A call recording is `wav`
 * (FreJun records 8 kHz mono WAV and the archive now names it honestly), and
 * the older rows are `mp3`; both must take the ranged path or the player has no
 * duration and no scrubber.
 */
function isSeekableKey(key: string): boolean {
  const ext = key.split('.').pop()?.toLowerCase() ?? '';
  return SEEKABLE_EXTENSIONS.has(ext);
}

const SEEKABLE_EXTENSIONS = new Set(['mp4', 'webm', 'mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga']);
