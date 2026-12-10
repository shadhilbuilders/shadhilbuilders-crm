import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import * as crypto from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FrejunSignatureGuard } from './frejun-signature.guard';

const SECRET = 'test-client-secret';
const URL = 'https://api.crm.example.com/api/webhooks/frejun';
const BODY = JSON.stringify({ event: 'call.status', call_id: 'cs_01H', call_status: 'answered' });

function sign(body: string, opts: { method?: string; url?: string; secret?: string } = {}): string {
  const method = opts.method ?? 'POST';
  const url = opts.url ?? URL;
  const secret = opts.secret ?? SECRET;
  return crypto
    .createHmac('sha256', secret)
    .update(Buffer.from(`${method}${url}${body}`, 'utf8'))
    .digest('base64');
}

function context(req: Record<string, unknown>): never {
  return {
    switchToHttp: () => ({ getRequest: () => req }),
  } as never;
}

function request(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    method: 'POST',
    headers: { 'frejun-signature': sign(BODY) },
    rawBody: Buffer.from(BODY, 'utf8'),
    originalUrl: '/api/webhooks/frejun',
    ...overrides,
  };
}

describe('FrejunSignatureGuard', () => {
  const saved = {
    secret: process.env['FREJUN_CLIENT_SECRET'],
    url: process.env['FREJUN_WEBHOOK_URL'],
    env: process.env['NODE_ENV'],
  };

  beforeEach(() => {
    process.env['FREJUN_CLIENT_SECRET'] = SECRET;
    process.env['FREJUN_WEBHOOK_URL'] = URL;
    process.env['NODE_ENV'] = 'test';
  });

  afterEach(() => {
    for (const [key, value] of [
      ['FREJUN_CLIENT_SECRET', saved.secret],
      ['FREJUN_WEBHOOK_URL', saved.url],
      ['NODE_ENV', saved.env],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('accepts a request signed with the registered callback URL', () => {
    expect(new FrejunSignatureGuard().canActivate(context(request()))).toBe(true);
  });

  it('rejects a signature computed over a different body', () => {
    const req = request({ headers: { 'frejun-signature': sign('{"event":"call.recording"}') } });
    expect(() => new FrejunSignatureGuard().canActivate(context(req))).toThrow(
      UnauthorizedException,
    );
  });

  it('rejects a signature computed for a different callback URL', () => {
    const req = request({
      headers: {
        'frejun-signature': sign(BODY, { url: 'https://other.example.com/api/webhooks/frejun' }),
      },
    });
    expect(() => new FrejunSignatureGuard().canActivate(context(req))).toThrow(
      UnauthorizedException,
    );
  });

  it('rejects a signature computed with the wrong secret', () => {
    const req = request({
      headers: { 'frejun-signature': sign(BODY, { secret: 'not-the-secret' }) },
    });
    expect(() => new FrejunSignatureGuard().canActivate(context(req))).toThrow(
      UnauthorizedException,
    );
  });

  it('rejects a request with no signature header', () => {
    const req = request({ headers: {} });
    expect(() => new FrejunSignatureGuard().canActivate(context(req))).toThrow(
      UnauthorizedException,
    );
  });

  it('rejects a request whose raw body was not captured', () => {
    const req = request({ rawBody: undefined });
    expect(() => new FrejunSignatureGuard().canActivate(context(req))).toThrow(
      UnauthorizedException,
    );
  });

  it('derives the signed URL from the request when FREJUN_WEBHOOK_URL is unset', () => {
    delete process.env['FREJUN_WEBHOOK_URL'];
    const req = request({
      headers: {
        'frejun-signature': sign(BODY),
        host: 'api.crm.example.com',
        'x-forwarded-proto': 'https',
      },
    });
    expect(new FrejunSignatureGuard().canActivate(context(req))).toBe(true);
  });

  it('fails closed in production when the secret is unset', () => {
    delete process.env['FREJUN_CLIENT_SECRET'];
    process.env['NODE_ENV'] = 'production';
    expect(() => new FrejunSignatureGuard().canActivate(context(request()))).toThrow(
      ServiceUnavailableException,
    );
  });

  it('passes through in development when the secret is unset', () => {
    delete process.env['FREJUN_CLIENT_SECRET'];
    process.env['NODE_ENV'] = 'development';
    expect(new FrejunSignatureGuard().canActivate(context(request()))).toBe(true);
  });
});
