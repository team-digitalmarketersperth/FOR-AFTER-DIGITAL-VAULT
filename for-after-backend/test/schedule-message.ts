import type TestAgent from 'supertest/lib/agent.js';
import type { ReleaseTriggerType } from '../src/generated/prisma/client.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';

type Schedule = { triggerType: ReleaseTriggerType; afterDeathDays?: number; timezone?: string; localTime?: string };

/**
 * Schedules a draft through the API. The API no longer accepts after-death triggers, so those are stored as the rows
 * it wrote before the after-death policy (docs/billing.md §7): existing schedules must keep working.
 */
export async function scheduleMessage(agent: TestAgent, prisma: PrismaService, messageId: string, schedule: object) {
  const { triggerType } = schedule as Schedule;
  if (!['ON_DEATH', 'AFTER_DEATH', 'ANNUAL_AFTER_DEATH'].includes(triggerType)) {
    await agent.post(`/api/v1/messages/${messageId}/schedule`).send(schedule).expect(201);
    return;
  }
  await prisma.$transaction([
    prisma.messageSchedule.create({ data: { messageId, ...(schedule as Schedule) } }),
    prisma.message.update({ where: { id: messageId }, data: { status: 'SCHEDULED' } }),
  ]);
}
