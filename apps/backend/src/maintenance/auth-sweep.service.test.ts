// Auth sweep tests.
//
// The sweep deletes authentication rows, so each test states the thing that must
// stay true: only expired rows go, the boundary is strict for both tables, one
// instance cannot overlap itself, and a failure cannot wedge the cron.
import { describe, expect, it, vi } from 'vitest';

import type { PrismaService } from '../prisma/prisma.module';

import { AuthSweepService } from './auth-sweep.service';

type Fn = ReturnType<typeof vi.fn>;

function makeService(opts: { sessions?: Fn; verifications?: Fn } = {}) {
  const sessionDelete = opts.sessions ?? vi.fn().mockResolvedValue({ count: 0 });
  const verificationDelete = opts.verifications ?? vi.fn().mockResolvedValue({ count: 0 });
  const prisma = {
    $client: {
      session: { deleteMany: sessionDelete },
      verification: { deleteMany: verificationDelete },
    },
  } as unknown as PrismaService;
  return { service: new AuthSweepService(prisma), sessionDelete, verificationDelete };
}

const AT = new Date('2026-11-29T03:30:00.000Z');

describe('AuthSweepService', () => {
  it('protects= expired session rows are removed', async () => {
    const { service, sessionDelete } = makeService({
      sessions: vi.fn().mockResolvedValue({ count: 7 }),
    });

    const result = await service.sweep(AT);

    expect(sessionDelete).toHaveBeenCalledWith({ where: { expiresAt: { lt: AT } } });
    expect(result).toEqual({ sessions: 7, verifications: 0, skipped: false });
  });

  it('protects= expired verification tokens are removed', async () => {
    const { service, verificationDelete } = makeService({
      verifications: vi.fn().mockResolvedValue({ count: 4 }),
    });

    const result = await service.sweep(AT);

    expect(verificationDelete).toHaveBeenCalledWith({ where: { expiresAt: { lt: AT } } });
    expect(result.verifications).toBe(4);
  });

  it('protects= a live row of either kind survives, because the bound is strictly less than', async () => {
    const { service, sessionDelete, verificationDelete } = makeService();

    await service.sweep(AT);

    // `lt` and not `lte`: a row expiring at exactly `now` is still valid at that
    // instant and must not be swept. Reading the operator out of each call is the
    // assertion, since the fakes cannot model row dates.
    for (const del of [sessionDelete, verificationDelete]) {
      const arg = del.mock.calls[0][0] as { where: { expiresAt: Record<string, Date> } };
      expect(Object.keys(arg.where.expiresAt)).toEqual(['lt']);
      expect(arg.where.expiresAt.lt.getTime()).toBe(AT.getTime());
    }
  });

  it('protects= one instance cannot run two sweeps at once', async () => {
    let release: (v: { count: number }) => void = () => {};
    const pending = new Promise<{ count: number }>((resolve) => {
      release = resolve;
    });
    const { service, sessionDelete } = makeService({
      sessions: vi.fn().mockReturnValueOnce(pending),
      verifications: vi.fn().mockResolvedValue({ count: 2 }),
    });

    const first = service.sweep(AT);
    const second = await service.sweep(AT);

    expect(second).toEqual({ sessions: 0, verifications: 0, skipped: true });
    expect(sessionDelete).toHaveBeenCalledTimes(1);

    release({ count: 3 });
    expect(await first).toEqual({ sessions: 3, verifications: 2, skipped: false });

    // The flag is released, so the next tick sweeps normally.
    sessionDelete.mockResolvedValue({ count: 1 });
    expect(await service.sweep(new Date('2026-11-30T03:30:00.000Z'))).toEqual({
      sessions: 1,
      verifications: 2,
      skipped: false,
    });
  });

  it('protects= a failing delete releases the guard instead of wedging the cron', async () => {
    const { service } = makeService({
      sessions: vi
        .fn()
        .mockRejectedValueOnce(new Error('connection reset'))
        .mockResolvedValueOnce({ count: 2 }),
    });

    await expect(service.sweep(AT)).rejects.toThrow('connection reset');
    expect(await service.sweep(AT)).toEqual({ sessions: 2, verifications: 0, skipped: false });
  });
});
