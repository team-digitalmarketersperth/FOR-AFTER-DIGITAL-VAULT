import { BaseRevision } from '../../common/edit-revision.js';
import { MemoryVaultCategory } from '../../generated/prisma/client.js';
import {
  IfDefined,
  PrivateNote,
  TextContent,
  Title,
} from '../../messages/dto/create-message.dto.js';
import { Category, Tags } from './create-memory-vault-item.dto.js';

// All optional. Missing = unchanged; only textContent can be cleared (null).
// tags present = the memory's whole tag set is replaced ([] removes all).
export class UpdateMemoryVaultItemDto {
  /** Readiness S2-004: the `revision` this save was based on. Stale → 409 STALE_EDIT. */
  @BaseRevision()
  baseRevision!: number;

  @IfDefined()
  @Title()
  title?: string;

  @IfDefined()
  @Category()
  category?: MemoryVaultCategory;

  @TextContent()
  textContent?: string | null;

  @PrivateNote()
  privateNote?: string | null;

  @Tags()
  tags?: string[];
}
