import { ConsoleLogger } from '@nestjs/common';

/**
 * @nestjs/observe 0.3.1 logs ERROR when a traced step ends after its request's trace has closed — the normal shape
 * of fire-and-forget work such as the verification email (`void this.tokens.sendVerification(user)`), even when the
 * send succeeded. Its sibling branch for the same situation logs WARN ("Ignore if this is the desired behavior").
 * Only that exact diagnostic is reclassified to WARN; every other error (provider failures log under their own
 * contexts) keeps its level, and Observe's patch of ConsoleLogger still appends the Trace ID.
 */
const LATE_STEP = /^No snapshot found for traceId: "[^"]*"\. Cannot end trace step for "[^"]*"\.$/;

export const isLateTraceStepNotice = (message: unknown, context: unknown): boolean =>
  context === 'OperationTraceRegistry' && typeof message === 'string' && LATE_STEP.test(message);

export class AppLogger extends ConsoleLogger {
  override error(message: unknown, ...optionalParams: unknown[]): void {
    // Nest's Logger passes (message, undefined, context) when there is no stack.
    const context = optionalParams.at(-1);
    if (optionalParams.slice(0, -1).every((p) => p === undefined) && isLateTraceStepNotice(message, context)) {
      super.warn(message, context as string);
      return;
    }
    super.error(message, ...optionalParams);
  }
}
