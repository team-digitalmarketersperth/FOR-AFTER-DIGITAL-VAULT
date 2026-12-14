import { Controller, ForbiddenException, Headers, HttpCode, Post, Query, Req } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Request } from 'express';
import twilio from 'twilio';
import { smsStatusCallbackBase, smsStatusCallbackUrl } from '../sms/sms-sender.js';
import { TrustedContactInvitationsService } from './trusted-contact-invitations.service.js';

/**
 * Twilio → For After: delivery status of a Trusted Contact invitation text. No session: Twilio's signature over the
 * configured public URL (never one rebuilt from request headers) and the form parameters is the only trust, and the
 * AccountSid must be ours. Valid but unknown, duplicate or out-of-order callbacks get 204 and change nothing.
 */
@ApiExcludeController()
@Controller('webhooks/twilio/sms-status')
export class TwilioSmsStatusController {
  constructor(
    private readonly invitations: TrustedContactInvitationsService,
    private readonly config: ConfigService,
  ) {}

  @Post()
  @HttpCode(204)
  async receive(
    @Req() req: Request,
    @Query('ref') ref?: string,
    @Headers('x-twilio-signature') signature?: string,
  ) {
    const base = smsStatusCallbackBase(this.config);
    const token = this.config.get<string>('TWILIO_AUTH_TOKEN');
    const params = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
    if (
      !base ||
      !token ||
      typeof ref !== 'string' ||
      !signature ||
      !twilio.validateRequest(token, signature, smsStatusCallbackUrl(base, ref), params)
    ) {
      throw new ForbiddenException();
    }
    const field = (k: string) => (typeof params[k] === 'string' ? (params[k] as string) : '');
    if (field('AccountSid') !== this.config.get<string>('TWILIO_ACCOUNT_SID')) return;
    await this.invitations.recordSmsStatus({
      ref,
      messageSid: field('MessageSid'),
      status: field('MessageStatus'),
      errorCode: field('ErrorCode') || undefined,
    });
  }
}
