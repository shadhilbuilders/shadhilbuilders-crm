// Session sweep tests.
//
// The sweep deletes authentication rows, so each test states the thing that
// must stay true: only expired rows go, the boundary is strict, and one instance
// cannot overlap itself.
import { describe, expect, it, vi } from 'vitest';

import type { PrismaService } from '../prisma/prisma.module';

import { SessionSweepService } from './session-sweep.service';

function makeService(deleteMany = vi.fn().mockResolvedValue({ count: 0 })) {
  const prisma = { $client: { session: { deleteMany } } } as unknown as PrismaService;
  return { service: new SessionSweepService(prisma), deleteMany };
}

describe('SessionSweepService', () => {
  it('protects= an expired session row is removed', async () => {
    const { service, deleteMany } = makeService(vi.fn().mockResolvedValue({ count: 7 }));
    const at = new Date('2026-11-29T03:30:00.000Z');

    const result = await service.sweep(at);

    expect(deleteMany).toHaveBeenCalledWith({ where: { expiresAt: { lt: at } } });
    expect(result).toEqual({ deleted: 7, skipped: false });
  });

  it('protects= a live session survives, because the bound is strictly less than', async () => {
    const { service, deleteMany } = makeService();
    const at = new Date('2026-11-29T03:30:00.000Z');

    await service.sweep(at);

    // `lt` and not `lte`: a session expiring at exactly `now` is still valid at
    // that instant and must not be swept. Reading the operator out of the call
    // is the assertion, since the fake cannot model row dates.
    const arg = deleteMany.mock.calls[0][0] as { where: { expiresAt: Record<string, Date> } };
    expect(Object.keys(arg.where.expiresAt)).toEqual(['lt']);
    expect(arg.where.expiresAt.lt.getTime()).toBe(at.getTime());
  });

  it('protects= one instance cannot run two sweeps at once', async () => {
    let release: (v: { count: number }) => void = () => {};
    const pending = new Promise<{ count: number }>((resolve) => {
      release = resolve;
    });
    const deleteMany = vi.fn().mockReturnValueOnce(pending);
    const { service } = makeService(deleteMany);

    const first = service.sweep(new Date('2026-11-29T03:30:00.000Z'));
    const second = await service.sweep(new Date('2026-11-29T03:30:00.000Z'));

    expect(second).toEqual({ deleted: 0, skipped: true });
    expect(deleteMany).toHaveBeenCalledTimes(1);

    release({ count: 3 });
    expect(await first).toEqual({ deleted: 3, skipped: false });

    // The flag is released, so the next tick sweeps normally.
    deleteMany.mockResolvedValue({ count: 1 });
    expect(await service.sweep(new Date('2026-11-30T03:30:00.000Z'))).toEqual({
      deleted: 1,
      skipped: false,
    });
  });

  it('protects= a failing delete releases the guard instead of wedging the cron', async () => {
    const deleteMany = vi
      .fn()
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValueOnce({ count: 2 });
    const { service } = makeService(deleteMany);

    await expect(service.sweep(new Date('2026-11-29T03:30:00.000Z'))).rejects.toThrow(
      'connection reset',
    );
    expect(await service.sweep(new Date('2026-11-29T03:30:00.000Z'))).toEqual({
      deleted: 2,
      skipped: false,
    });
  });
});
