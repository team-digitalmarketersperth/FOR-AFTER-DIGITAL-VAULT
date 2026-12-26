import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { adminActor } from '../audit/audit-log.service.js';
import { AdminGuard } from '../auth/guards/admin.guard.js';
import { SessionAuthGuard } from '../auth/guards/session-auth.guard.js';
import { AUTH } from '../config/swagger.js';
import { AfterDeathCaseService } from './after-death-case.service.js';
import { AfterDeathEntryDto } from './billing.dto.js';

/** Task 24: what staff do after a verified death (docs/billing.md §7). A representative never gets an account or access here. */
@ApiTags('Admin')
@ApiCookieAuth(AUTH.admin)
@Controller('admin/death-verifications/:caseId/after-death')
@UseGuards(SessionAuthGuard, AdminGuard)
export class AdminAfterDeathController {
  constructor(private readonly cases: AfterDeathCaseService) {}

  @Get()
  get(@Param('caseId', ParseUUIDPipe) caseId: string, @Req() req: Request) {
    return this.cases.get(caseId, req.user!.role);
  }

  @Post('entries')
  @HttpCode(200)
  add(@Param('caseId', ParseUUIDPipe) caseId: string, @Body() dto: AfterDeathEntryDto, @Req() req: Request) {
    return this.cases.add(caseId, adminActor(req), req.user!.role, dto);
  }
}
