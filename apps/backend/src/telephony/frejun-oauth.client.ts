// FreJun's OAuth endpoints, in one place, behind an interface.
//
// The exchange is `GET /oauth/token/?code=...` with
// `Authorization: Bearer base64(client_id:client_secret)` and returns
// access_token + refresh_token + expires_in (frejun.com/docs/dialer/
// getting-started/create-tokens). FreJun does not document a refresh call, so
// the refresh path is attempted against the same endpoint with `refresh_token`
// and ANY failure becomes NeedsReconnectError: the telecaller consents again.
// That is deliberately not retried forever; a dead refresh token cannot be
// repaired from our side, and pretending otherwise leaves someone talking into
// a call that was never connected.
import { Injectable } from '@nestjs/common';

export type OAuthTokens = {
  accessToken: string;
  refreshToken: string;
  /** Seconds. FreJun returns `expires_in`. */
  expiresInSec: number;
};

export const FREJUN_OAUTH = Symbol('FREJUN_OAUTH');

export interface FreJunOAuthPort {
  exchangeCode(code: string): Promise<OAuthTokens>;
  refresh(refreshToken: string): Promise<OAuthTokens>;
}

export class FreJunOAuthError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'FreJunOAuthError';
  }
}

const DEFAULT_BASE = 'https://api.frejun.com/api/v1';
const TIMEOUT_MS = 10_000;

type TokenResponse = {
  success?: boolean;
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  message?: string;
};

@Injectable()
export class FreJunOAuthClient implements FreJunOAuthPort {
  constructor(private readonly fetchImpl: typeof fetch = globalThis.fetch) {}

  exchangeCode(code: string): Promise<OAuthTokens> {
    return this.request({ code });
  }

  refresh(refreshToken: string): Promise<OAuthTokens> {
    return this.request({ refresh_token: refreshToken });
  }

  private async request(params: Record<string, string>): Promise<OAuthTokens> {
    const clientId = process.env.FREJUN_CLIENT_ID;
    const clientSecret = process.env.FREJUN_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      throw new FreJunOAuthError(
        'FREJUN_CLIENT_ID and FREJUN_CLIENT_SECRET must both be set for the softphone',
      );
    }

    const base = process.env.FREJUN_OAUTH_BASE ?? DEFAULT_BASE;
    const url = `${base}/oauth/token/?${new URLSearchParams(params).toString()}`;
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${basic}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      // A network fault is not a revoked grant, but the caller still cannot
      // produce a session, so it surfaces the same way: reconnect or retry.
      throw new FreJunOAuthError(
        `FreJun token request failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }

    const body = (await response.json().catch(() => ({}))) as TokenResponse;
    if (!response.ok || body.success === false) {
      throw new FreJunOAuthError(
        body.message ?? `FreJun rejected the token request (${response.status})`,
        response.status,
      );
    }
    if (!body.access_token || !body.refresh_token) {
      throw new FreJunOAuthError('FreJun returned no access or refresh token');
    }

    return {
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      // Treat a missing expiry as short-lived rather than eternal: the cost of
      // refreshing early is one request, the cost of never refreshing is a dead
      // softphone mid-shift.
      expiresInSec:
        typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 300,
    };
  }
}

/** Where the consent window lives. Distinct from the dialer and the API. */
export const FREJUN_CONSENT_ORIGIN = 'https://product.frejun.com';

// Registered on the FreJun OAuth app itself. Changing this string without
// changing that page gives the user a redirect mismatch instead of a consent
// window, so it lives next to the reason it exists.
const DEFAULT_REDIRECT = 'https://api.crm.shadhilbuilders.in/api/telephony/oauth/callback';

/**
 * The URL to open for consent.
 *
 * FreJun redirects back with `?code=&email=` AND posts
 * `{eventName:'oauth-code', data:{code,email}}` to whoever opened the window,
 * so the CRM can consume the code without a callback page. `state` rides along
 * as an extra parameter and comes back in that message, which is the only
 * cross-check available without a server-side redirect.
 */
export function buildAuthorizeUrl(state: string): string {
  const clientId = process.env.FREJUN_CLIENT_ID;
  if (!clientId) {
    throw new FreJunOAuthError('FREJUN_CLIENT_ID is not set; the consent window cannot be opened');
  }
  const redirectUri = process.env.FREJUN_REDIRECT_URI ?? DEFAULT_REDIRECT;
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
  });
  return `${FREJUN_CONSENT_ORIGIN}/oauth/authorize/?${params.toString()}`;
}
