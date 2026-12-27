import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { InjectThrottlerStorage, ThrottlerException, type ThrottlerStorage } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { UserRole } from '../../generated/prisma/client.js';

// Far above any person (autosave is about 25 a minute per editor); stops a script filling the database or signing
// endless upload links. Per account, across all Customer routes; stricter per-route limits still apply.
const WRITES_PER_MINUTE = 300;

// Use after SessionAuthGuard, which loads req.user. Vault features are
// Customer-only (docs/authorization.md), so admins get 403 here.
@Injectable()
export class CustomerGuard implements CanActivate {
  constructor(@InjectThrottlerStorage() private readonly counters: ThrottlerStorage) {}

  canActivate(context: ExecutionContext): boolean | Promise<boolean> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    if (req.user?.role !== UserRole.CUSTOMER) return false;
    if (req.method === 'GET' || req.method === 'HEAD') return true;
    return this.countWrite(req.user.id, http.getResponse<Response>());
  }

  private async countWrite(userId: string, res: Response): Promise<true> {
    const { isBlocked, timeToBlockExpire } = await this.counters.increment(
      `customer-writes:${userId}`, 60_000, WRITES_PER_MINUTE, 60_000, 'customer-writes',
    );
    if (!isBlocked) return true;
    res.header('Retry-After', String(timeToBlockExpire));
    throw new ThrottlerException();
  }
}
