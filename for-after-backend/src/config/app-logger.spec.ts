import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConsoleLogger, Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppLogger, isLateTraceStepNotice } from './app-logger.js';

// Railway debug Step 2 (BUG-03): a successful fire-and-forget email logged 3–5 ERROR lines from @nestjs/observe.
const LATE =
  'No snapshot found for traceId: "01a2069b-6b2e-7a27-bd9f-5f51a60e15ba". Cannot end trace step for "MicrosoftGraphEmailProvider#send".';

describe('AppLogger', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Logger.overrideLogger(new ConsoleLogger());
  });

  const spies = () => ({
    error: vi.spyOn(ConsoleLogger.prototype, 'error').mockImplementation(() => undefined),
    warn: vi.spyOn(ConsoleLogger.prototype, 'warn').mockImplementation(() => undefined),
  });

  it("logs Observe's late-trace-step notice as WARN, keeping its context (the exact call shape Nest's Logger makes)", () => {
    const s = spies();
    Logger.overrideLogger(new AppLogger());
    new Logger('OperationTraceRegistry').error(LATE);
    expect(s.error).not.toHaveBeenCalled();
    expect(s.warn).toHaveBeenCalledWith(LATE, 'OperationTraceRegistry');
  });

  it('keeps every other error at ERROR: real provider failures, other contexts, other registry messages, stacks', () => {
    const s = spies();
    Logger.overrideLogger(new AppLogger());
    new Logger('MicrosoftGraphEmailProvider').error('email_failed verify-email status 503');
    new Logger('MalwareScan').error(LATE); // same text, wrong context
    new Logger('OperationTraceRegistry').error('Trace failed to flush');
    new Logger('OperationTraceRegistry').error(LATE, 'Error: stack line'); // carries a stack: not the diagnostic
    expect(s.warn).not.toHaveBeenCalled();
    expect(s.error).toHaveBeenCalledTimes(4);
    expect(s.error).toHaveBeenCalledWith('email_failed verify-email status 503', undefined, 'MicrosoftGraphEmailProvider');
  });

  it('the installed @nestjs/observe still logs that sentence with logger.error (else this filter is dead code)', () => {
    const dist = dirname(fileURLToPath(import.meta.resolve('@nestjs/observe')));
    const src = readFileSync(join(dist, 'services', 'operation-trace.registry.js'), 'utf8');
    expect(src).toContain(
      'this.logger.error(`No snapshot found for traceId: "${traceId}". Cannot end trace step for "${className}#${methodKey}".`)',
    );
  });

  it('matches only the exact library sentence', () => {
    expect(isLateTraceStepNotice(LATE, 'OperationTraceRegistry')).toBe(true);
    expect(isLateTraceStepNotice(`${LATE} extra`, 'OperationTraceRegistry')).toBe(false);
    expect(isLateTraceStepNotice({ message: LATE }, 'OperationTraceRegistry')).toBe(false);
    expect(isLateTraceStepNotice(LATE, undefined)).toBe(false);
  });
});
