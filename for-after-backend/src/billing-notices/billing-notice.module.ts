import { Module } from '@nestjs/common';
import { BillingNoticeQueue } from './billing-notice-queue.service.js';

// Step 3 billing emails: producer side (queue + planner). The worker (BillingNoticeProcessor) lives in
// QueueWorkersModule, in the worker process only.
@Module({
  providers: [BillingNoticeQueue],
  exports: [BillingNoticeQueue],
})
export class BillingNoticeModule {}
