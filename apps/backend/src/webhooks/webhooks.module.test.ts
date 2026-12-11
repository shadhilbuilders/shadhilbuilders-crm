import 'reflect-metadata';

import { MODULE_METADATA } from '@nestjs/common/constants';
import { describe, expect, it } from 'vitest';

import { TelephonyModule } from '../telephony/telephony.module';

import { WebhooksModule } from './webhooks.module';

// A WIRING guard, not a behaviour test.
//
// WebhooksController takes CallEventsService and TELEPHONY_PROVIDER as
// @Optional() dependencies, which is right for the older tests that construct
// it with no arguments - but it means a missing module import cannot fail at
// boot. It fails on the first real FreJun delivery, in production, with
// 503 "Telephony is not wired in this process". That happened on 2026-12-11:
// the module exported both providers, the controller asked for both, and
// nothing imported the module.
//
// Keep this assertion honest: it pins the import, and the behaviour behind it
// is covered by the signed webhook probe described in
// docs/operations/telephony-slice-1.md.
describe('WebhooksModule', () => {
  it('imports TelephonyModule so the FreJun route can resolve its dependencies', () => {
    const imports = (Reflect.getMetadata(MODULE_METADATA.IMPORTS, WebhooksModule) ??
      []) as unknown[];
    expect(imports).toContain(TelephonyModule);
  });
});
