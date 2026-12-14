import type { MessageReleaseQueue } from '../message-release/message-release-queue.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { DEATH_RECONCILE_BATCH, DeathVerificationQueue } from './death-verification-queue.service.js';
import type { DeathVerificationWorkflow } from './death-verification-workflow.service.js';

vi.mock('bullmq', () => ({ Queue: class { on() {} } }));

const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

const setup = (total: number) => {
  // VERIFIED cases with pending activations, served by id the way PostgreSQL would.
  const rows = Array.from({ length: total }, (_, i) => ({ id: id(i), status: 'VERIFIED', safeguardEndsAt: null }));
  const findMany = vi.fn(async (args: { where: { AND: [unknown, { id?: { gt: string } }] }; take: number }) => {
    const after = args.where.AND[1].id?.gt;
    return rows.filter((r) => !after || r.id > after).slice(0, args.take);
  });
  const prisma = { deathVerificationCase: { findMany } } as unknown as PrismaService;
  const workflow = { settings: { queueName: 'q', connection: {} } } as unknown as DeathVerificationWorkflow;
  const queue = new DeathVerificationQueue(prisma, workflow, {} as MessageReleaseQueue);
  const activated: string[] = [];
  vi.spyOn(queue as unknown as { activate: (id: string) => Promise<void> }, 'activate').mockImplementation(async (caseId) => {
    activated.push(caseId);
    if (caseId === id(3)) throw new Error('boom');
  });
  return { queue, findMany, activated, rows };
};

describe('DeathVerificationQueue.reconcile batching', () => {
  it('reads in bounded keyset batches and still processes every eligible case in one run', async () => {
    const total = DEATH_RECONCILE_BATCH * 2 + 7;
    const { queue, findMany, activated, rows } = setup(total);
    const result = await queue.reconcile();
    expect(activated).toEqual(rows.map((r) => r.id));
    expect(result).toMatchObject({ activations: total - 1, failed: 1 });
    expect(findMany).toHaveBeenCalledTimes(3);
    for (const [args] of findMany.mock.calls) {
      expect(args.take).toBe(DEATH_RECONCILE_BATCH);
      expect(args).toMatchObject({ orderBy: { id: 'asc' } });
    }
    expect(findMany.mock.calls.map(([a]) => a.where.AND[1].id?.gt)).toEqual([
      undefined,
      id(DEATH_RECONCILE_BATCH - 1),
      id(DEATH_RECONCILE_BATCH * 2 - 1),
    ]);
  });

  it('an exact multiple of the batch ends on one empty read', async () => {
    const { queue, findMany, activated } = setup(DEATH_RECONCILE_BATCH);
    await queue.reconcile();
    expect(activated).toHaveLength(DEATH_RECONCILE_BATCH);
    expect(findMany).toHaveBeenCalledTimes(2);
  });
});
