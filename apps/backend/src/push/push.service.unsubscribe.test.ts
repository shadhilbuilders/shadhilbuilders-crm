// PushService.unsubscribe - the OFF half of the per-device push switch.
//
// Value: protects=a person who turns notifications off stays off, on the server
// as well as in the browser; fails_when=the row survives the switch (the device
// keeps receiving pushes it asked to stop), or the delete is keyed on the endpoint
// alone so one account can silence another person's device.
// no_claim=no web-push network call and no real RLS execution - the transaction
// is faked, so this pins the WHERE clause, which is the whole safety argument.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  deleteMany: vi.fn(),
}));

vi.mock('web-push', () => ({
  default: { setVapidDetails: vi.fn(), sendNotification: vi.fn() },
}));

vi.mock('@shadhil/database', () => ({
  rlsContextFrom: vi.fn((actor: unknown) => actor),
  withRlsContext: vi.fn(async (_c: unknown, _ctx: unknown, cb: (tx: unknown) => unknown) =>
    cb({ pushSubscription: { deleteMany: mocks.deleteMany } }),
  ),
}));

import { PushService } from './push.service';

const ACTOR = { sub: 'user-1', organizationId: 'org-1', role: 'TELECALLER' } as never;
const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/device-1';

const service = new PushService({ $client: {} } as never);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.deleteMany.mockResolvedValue({ count: 1 });
});

describe('unsubscribe', () => {
  it('deletes this device row and reports that it existed', async () => {
    await expect(service.unsubscribe(ACTOR, ENDPOINT)).resolves.toEqual({ removed: true });
    expect(mocks.deleteMany).toHaveBeenCalledWith({
      where: { endpoint: ENDPOINT, userId: 'user-1' },
    });
  });

  it('scopes the delete to the caller, so an endpoint cannot be silenced by someone else', async () => {
    await service.unsubscribe(ACTOR, ENDPOINT);
    const args = mocks.deleteMany.mock.calls[0]?.[0] as { where: Record<string, unknown> };
    expect(args.where['userId']).toBe('user-1');
  });

  it('says nothing was removed when the row was already gone', async () => {
    mocks.deleteMany.mockResolvedValue({ count: 0 });
    await expect(service.unsubscribe(ACTOR, ENDPOINT)).resolves.toEqual({ removed: false });
  });
});
