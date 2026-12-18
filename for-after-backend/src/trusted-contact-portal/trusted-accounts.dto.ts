import { Type } from 'class-transformer';
import { IsInt, IsISO8601, IsOptional, IsUUID, Max, Min, ValidateIf } from 'class-validator';
import { TRUSTED_ACCOUNTS_PAGE_DEFAULT, TRUSTED_ACCOUNTS_PAGE_MAX } from './trusted-contact-portal.service.js';

/**
 * GET /trusted-contact/accounts. With no parameters: the first (oldest) page. The next page passes the last item's
 * namedAt and trustedContactId (both or neither); a page shorter than `limit` is the last one.
 */
export class TrustedAccountsQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(TRUSTED_ACCOUNTS_PAGE_MAX)
  limit: number = TRUSTED_ACCOUNTS_PAGE_DEFAULT;

  @ValidateIf((q: TrustedAccountsQueryDto) => q.cursorId !== undefined || q.cursorNamedAt !== undefined)
  @IsISO8601({ strict: true }, { message: 'cursorNamedAt and cursorId go together; cursorNamedAt must be an ISO 8601 date-time' })
  cursorNamedAt?: string;

  @ValidateIf((q: TrustedAccountsQueryDto) => q.cursorId !== undefined || q.cursorNamedAt !== undefined)
  @IsUUID('all', { message: 'cursorNamedAt and cursorId go together; cursorId must be a UUID' })
  cursorId?: string;
}
