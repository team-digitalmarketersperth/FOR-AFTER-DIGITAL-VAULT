import { Type } from 'class-transformer';
import { IsInt, IsISO8601, IsOptional, IsUUID, Max, Min, ValidateIf } from 'class-validator';
import { RECIPIENT_PAGE_DEFAULT, RECIPIENT_PAGE_MAX } from './recipient-messages.service.js';

/**
 * GET /recipient/messages. With no parameters: the newest page. The next page passes the last item's releasedAt and
 * id (both or neither); a page shorter than `limit` is the last one.
 */
export class RecipientMessagesQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(RECIPIENT_PAGE_MAX)
  limit: number = RECIPIENT_PAGE_DEFAULT;

  @ValidateIf((q: RecipientMessagesQueryDto) => q.cursorId !== undefined || q.cursorReleasedAt !== undefined)
  @IsISO8601({ strict: true }, { message: 'cursorReleasedAt and cursorId go together; cursorReleasedAt must be an ISO 8601 date-time' })
  cursorReleasedAt?: string;

  @ValidateIf((q: RecipientMessagesQueryDto) => q.cursorId !== undefined || q.cursorReleasedAt !== undefined)
  @IsUUID('all', { message: 'cursorReleasedAt and cursorId go together; cursorId must be a UUID' })
  cursorId?: string;
}
