import { BaseRevision } from '../../common/edit-revision.js';
import {
  ContentType,
  IfDefined,
  PrivateNote,
  RecipientIds,
  type SupportedContentType,
  TextContent,
  Title,
} from './create-message.dto.js';

// All optional. Only textContent can be cleared (null); status and ownership
// are not editable. Changing contentType never touches attached media.
// recipientIds, when present, replaces the whole assignment list.
export class UpdateMessageDto {
  /** Readiness S2-004: the `revision` this save was based on (from the last read). Stale → 409 STALE_EDIT. */
  @BaseRevision()
  baseRevision!: number;

  @IfDefined()
  @Title()
  title?: string;

  @ContentType()
  contentType?: SupportedContentType;

  @TextContent()
  textContent?: string | null;

  @PrivateNote()
  privateNote?: string | null;

  @IfDefined()
  @RecipientIds()
  recipientIds?: string[];
}
