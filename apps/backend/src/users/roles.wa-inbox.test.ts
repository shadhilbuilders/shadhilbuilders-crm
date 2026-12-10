// The WhatsApp inbox gate (2026-12-10).
//
// It used to be manager-and-above, so a telecaller could not open the thread a
// customer had just written in. It is now the same role set the Message RLS
// policies describe; the database is what limits the rows. These cases pin the
// gate in both directions: who gets in, and who still does not.
import { describe, expect, it } from 'vitest';

import { canUseWhatsappInbox } from './roles';

describe('canUseWhatsappInbox', () => {
  it.each(['OWNER', 'ADMIN', 'MANAGER', 'TELECALLER', 'SALES_EXEC'] as const)(
    'admits %s',
    (role) => {
      expect(canUseWhatsappInbox(role)).toBe(true);
    },
  );

  it.each(['ENGINEER', 'CUSTOMER'] as const)('still refuses %s', (role) => {
    expect(canUseWhatsappInbox(role)).toBe(false);
  });
});
