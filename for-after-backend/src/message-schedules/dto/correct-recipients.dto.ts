import { BaseRevision } from '../../common/edit-revision.js';
import { RecipientIds } from '../../messages/dto/create-message.dto.js';

/** Readiness S2-005: who should receive a scheduled message that has no one left to receive it. */
export class CorrectRecipientsDto {
  @RecipientIds()
  recipientIds!: string[];

  @BaseRevision()
  baseRevision!: number;
}
