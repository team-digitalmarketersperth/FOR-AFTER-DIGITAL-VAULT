-- Step 3: the backup records each complete run; the worker alerts when the newest is too old (missed or failed run).
ALTER TYPE "AuditEventType" ADD VALUE 'BACKUP_COMPLETED';
