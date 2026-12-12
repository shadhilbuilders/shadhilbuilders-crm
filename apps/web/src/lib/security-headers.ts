// The headers every response carries, in a module of their own so a test can
// pin them. They used to be a local const inside next.config.ts, which meant
// nothing in the repo could assert them.
//
// THE LINE THAT MATTERS: the microphone allowlist names the FreJun origin.
//
// The softphone dock is an iframe on https://dialer.frejun.com. An iframe
// attribute of allow="microphone" is NOT sufficient: the feature has to be
// allowed by THIS document's Permissions-Policy too, and `self` means
// "same-origin frames only". With `microphone=(self)` the widget loads,
// authorizes, and then cannot capture a microphone, which the other side of
// the call experiences as silence with no error anywhere.
export const FREJUN_DIALER_ORIGIN = 'https://dialer.frejun.com';

export const SECURITY_HEADERS = [
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  // `camera=(self)` and `microphone=(self ...)`, NOT `camera=()`: the empty
  // allowlist denies the feature to every origin INCLUDING this one, and the
  // site recorder calls getUserMedia from this origin. Chromium does not
  // enforce the empty allowlist on a top-level document, which is why
  // recording worked in the device gate while the header said it could not;
  // Safari and Firefox do enforce it, so an iPhone would have got a permission
  // error from our own header.
  //
  // `self` alone is still no cross-origin use, so the vendor origin is listed
  // explicitly for the softphone dock. Remove it and the dock goes mute.
  {
    key: 'Permissions-Policy',
    value: `camera=(self), microphone=(self "${FREJUN_DIALER_ORIGIN}"), geolocation=()`,
  },
  { key: 'X-DNS-Prefetch-Control', value: 'on' },
] as const;
