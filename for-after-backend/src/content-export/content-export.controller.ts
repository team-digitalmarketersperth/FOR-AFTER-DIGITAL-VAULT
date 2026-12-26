import { Controller, Get, HttpCode, Param, ParseIntPipe, ParseUUIDPipe, Post, Res, UseGuards } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Response } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import { CustomerGuard } from '../auth/guards/customer.guard.js';
import { SessionAuthGuard } from '../auth/guards/session-auth.guard.js';
import { AUTH } from '../config/swagger.js';
import type { SafeUser } from '../users/users.service.js';
import { type ContentExport, ContentExportService } from './content-export.service.js';

/**
 * The signed-in Customer's own content, also after the plan ended (no @RequiresPlan: reading is always open). The owner
 * comes from the session only. Recipients, Trusted Contacts and representatives have other sessions, or none.
 */
@ApiTags('Content export')
@ApiCookieAuth(AUTH.customer)
@Controller('users/me/content-export')
@UseGuards(SessionAuthGuard, CustomerGuard)
export class ContentExportController {
  constructor(private readonly exports: ContentExportService) {}

  @Get()
  status(@CurrentUser() user: SafeUser): Promise<{ export: ContentExport | null }> {
    return this.exports.status(user.id);
  }

  @Post()
  @HttpCode(200)
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async create(@CurrentUser() user: SafeUser): Promise<{ export: ContentExport }> {
    return { export: await this.exports.create(user.id) };
  }

  @Get(':exportId/parts/:number')
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  async download(
    @CurrentUser() user: SafeUser,
    @Param('exportId', ParseUUIDPipe) exportId: string,
    @Param('number', ParseIntPipe) number: number,
    @Res() res: Response,
  ): Promise<void> {
    const { fileName, send } = await this.exports.open(user.id, exportId, number);
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${fileName}"`, 'Cache-Control': 'private, no-store' });
    await send(res);
  }
}
