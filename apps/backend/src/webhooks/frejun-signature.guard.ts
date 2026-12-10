// FreJun HMAC signature guard for POST /api/webhooks/frejun.
//
// WHY THIS EXISTS: the controller applies WhatsappSignatureGuard at class
// level, which demands Meta's `X-Hub-Signature-256` on EVERY route in the
// controller - including the FreJun one. FreJun sends its own header, so the
// class guard rejected every delivery with 401 and the endpoint could never
// receive a call event. The FreJun handler opt out of the Meta guard with
// @SkipWaSignatureCheck() and takes this guard instead, so the route is
// authenticated by the scheme the sender actually implements rather than left
// open.
//
// THE SCHEME (frejun.com/docs/dialer/webhooks/validating-requests):
//   string_to_sign = HTTP method + the callback URL exactly as registered +
//                    the RAW request body
//   frejun-signature = base64(HMAC-SHA256(client_secret, string_to_sign))
// The raw body matters for the same reason it does for Meta: re-serialising
// `JSON.parse(body)` changes whitespace and key order and breaks the digest,
// which is why main.ts enables `rawBody: true`.
//
// The callback URL is read from FREJUN_WEBHOOK_URL because the digest covers
// the URL the sender was configured with, not the URL the request arrived on
// (a tunnel, a proxy hop or a trailing slash would all change it). Falling back
// to the request's own origin keeps a local run working without ceremony.
//
// Two-mode behaviour, mirroring WhatsappSignatureGuard: with no
// FREJUN_CLIENT_SECRET in dev the guard logs once and passes through so a
// fresh checkout can receive webhooks; in production a missing secret fails
// closed with 503 so a broken deploy is loud instead of silently open.

import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import * as crypto from 'node:crypto';

interface RawBodyRequest {
  rawBody?: Buffer;
  headers: Record<string, string | string[] | undefined>;
  method: string;
  originalUrl?: string;
  url?: string;
  protocol?: string;
  get?: (name: string) => string | undefined;
}

const SIGNATURE_HEADER = 'frejun-signature';

@Injectable()
export class FrejunSignatureGuard implements CanActivate {
  private readonly logger = new Logger(FrejunSignatureGuard.name);
  private hasWarned = false;

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<RawBodyRequest>();

    const secret = process.env['FREJUN_CLIENT_SECRET'];
    if (typeof secret !== 'string' || secret.length === 0) {
      if (process.env['NODE_ENV'] === 'production') {
        throw new ServiceUnavailableException(
          'FREJUN_CLIENT_SECRET is unset; refusing to accept unsigned FreJun webhooks in production',
        );
      }
      this.warnOnce(
        'FREJUN_CLIENT_SECRET unset; FreJun webhook signature verification SKIPPED (dev mode).',
      );
      return true;
    }

    const header = req.headers[SIGNATURE_HEADER];
    const signature = Array.isArray(header) ? header[0] : header;
    if (typeof signature !== 'string' || signature.length === 0) {
      throw new UnauthorizedException('Missing frejun-signature header');
    }

    const rawBody = req.rawBody;
    if (rawBody === undefined || rawBody.length === 0) {
      throw new UnauthorizedException('Cannot verify signature: request body was not captured');
    }

    const callbackUrl = this.callbackUrl(req);
    const expected = crypto
      .createHmac('sha256', secret)
      .update(Buffer.from(`${req.method}${callbackUrl}${rawBody.toString('utf8')}`, 'utf8'))
      .digest('base64');

    const sigBuf = Buffer.from(signature);
    const expBuf = Buffer.from(expected);
    // Constant-time compare, and compare lengths first because
    // timingSafeEqual throws on a length mismatch.
    const matches = sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
    if (!matches) {
      this.logger.warn('FreJun webhook signature mismatch');
      throw new UnauthorizedException('Invalid webhook signature');
    }

    return true;
  }

  /**
   * The URL the sender signed. FREJUN_WEBHOOK_URL is authoritative (it must be
   * byte-identical to what was registered with FreJun); the request's own
   * origin is only a convenience for a local run.
   */
  private callbackUrl(req: RawBodyRequest): string {
    const configured = process.env['FREJUN_WEBHOOK_URL'];
    if (typeof configured === 'string' && configured.length > 0) return configured;

    const proto = req.headers['x-forwarded-proto'];
    const host = req.headers['x-forwarded-host'] ?? req.headers['host'];
    const protocol = Array.isArray(proto) ? proto[0] : (proto ?? req.protocol ?? 'https');
    const hostname = Array.isArray(host) ? host[0] : (host ?? 'localhost');
    const path = req.originalUrl ?? req.url ?? '/';
    return `${protocol}://${hostname}${path}`;
  }

  private warnOnce(message: string): void {
    if (this.hasWarned) return;
    this.hasWarned = true;
    this.logger.warn(message);
  }
}
