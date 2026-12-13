import { applyDecorators, ConflictException } from '@nestjs/common';
import { IsInt, Max, Min } from 'class-validator';

/**
 * Readiness S2-004: optimistic concurrency for owner editors. Every editable row carries `revision`, an integer the
 * server increments on each save. A save names the revision it was based on; a mismatch is refused, never merged.
 */
export const STALE_EDIT = 'STALE_EDIT';

export const staleEditError = () =>
  new ConflictException({
    statusCode: 409,
    error: 'Conflict',
    code: STALE_EDIT,
    message: 'This was changed in another tab or on another device after you opened it, so your changes weren’t saved.',
  });

/**
 * Required on every save: an old client without it is refused (400), never applied blind. `min` 0 for the guided
 * answers, where 0 means "no saved answer yet".
 */
export const BaseRevision = (min = 1) =>
  applyDecorators(
    IsInt({ message: 'baseRevision is required: reload the page to keep editing.' }),
    Min(min, { message: 'baseRevision is required: reload the page to keep editing.' }),
    Max(2_147_483_647),
  );
