-- Readiness S2-004 cutover fence: once this migration is applied, an older API/worker build (which edits without
-- touching "revision") can no longer overwrite editable content. The current build always changes "revision" in the
-- same statement as an edit, so it never trips the fence. Additive: functions and triggers only, no data changes.
--
-- Rollback/emergency switch (data untouched; re-enable on roll-forward):
--   ALTER TABLE "<table>" DISABLE TRIGGER for_after_revision_fence;   -- and *_join_fence / *_created
--
-- Join rows (Message recipients, Memory Vault tags) may change only in a transaction that changed their parent's
-- revision or created the parent; cascaded deletes (parent or other side removed) always pass. The parents are
-- remembered in one transaction-local setting ("for_after.revised"), never one setting per row.

CREATE FUNCTION for_after_revision_mark(row_id text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('for_after.revised', coalesce(current_setting('for_after.revised', true), '') || ',' || row_id || ',', true);
END $$;

-- BEFORE UPDATE, per row. TG_ARGV: the editable columns of the table.
CREATE FUNCTION for_after_revision_fence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  o jsonb := to_jsonb(OLD);
  n jsonb := to_jsonb(NEW);
  col text;
BEGIN
  IF n -> 'revision' IS DISTINCT FROM o -> 'revision' THEN
    PERFORM for_after_revision_mark(n ->> 'id');
    RETURN NEW;
  END IF;
  -- A deleted row is not live content: restoring or re-creating it is never an overwrite of someone's edit.
  IF o ->> 'deletedAt' IS NOT NULL THEN
    RETURN NEW;
  END IF;
  FOREACH col IN ARRAY TG_ARGV LOOP
    IF n -> col IS DISTINCT FROM o -> col THEN
      RAISE EXCEPTION 'for_after_revision_fence: "%"."%" changed without a revision change (an older API or worker build?)', TG_TABLE_NAME, col
        USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;

-- AFTER INSERT, per row: a new parent may get its join rows in the same transaction.
CREATE FUNCTION for_after_revision_created() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM for_after_revision_mark(NEW.id::text);
  RETURN NULL;
END $$;

-- BEFORE INSERT OR DELETE on a join table. TG_ARGV: parent column, parent table, other column, other table.
CREATE FUNCTION for_after_revision_join_fence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r jsonb := to_jsonb(CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END);
  parent_id text := r ->> TG_ARGV[0];
  other_id text := r ->> TG_ARGV[2];
  both_live boolean;
BEGIN
  IF position(',' || parent_id || ',' IN coalesce(current_setting('for_after.revised', true), '')) = 0 THEN
    IF TG_OP = 'DELETE' THEN
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE id = $1::uuid) AND EXISTS (SELECT 1 FROM %I WHERE id = $2::uuid)', TG_ARGV[1], TG_ARGV[3])
        INTO both_live USING parent_id, other_id;
    ELSE
      both_live := true;
    END IF;
    IF both_live THEN
      RAISE EXCEPTION 'for_after_revision_fence: "%" changed without a revision change of its "%" (an older API or worker build?)', TG_TABLE_NAME, TG_ARGV[1]
        USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER for_after_revision_fence BEFORE UPDATE ON "Message"
  FOR EACH ROW EXECUTE FUNCTION for_after_revision_fence('title', 'contentType', 'textContent', 'privateNote');
CREATE TRIGGER for_after_revision_fence BEFORE UPDATE ON "MemoryVaultItem"
  FOR EACH ROW EXECUTE FUNCTION for_after_revision_fence('title', 'category', 'textContent', 'privateNote');
CREATE TRIGGER for_after_revision_fence BEFORE UPDATE ON "Recipient"
  FOR EACH ROW EXECUTE FUNCTION for_after_revision_fence('firstName', 'lastName', 'relationship', 'email', 'mobile', 'birthday', 'privateNote');
CREATE TRIGGER for_after_revision_fence BEFORE UPDATE ON "TrustedContact"
  FOR EACH ROW EXECUTE FUNCTION for_after_revision_fence('firstName', 'lastName', 'relationship', 'email', 'mobile');
CREATE TRIGGER for_after_revision_fence BEFORE UPDATE ON "MyStoryResponse"
  FOR EACH ROW EXECUTE FUNCTION for_after_revision_fence('textContent', 'privateNote');
CREATE TRIGGER for_after_revision_fence BEFORE UPDATE ON "MyWishResponse"
  FOR EACH ROW EXECUTE FUNCTION for_after_revision_fence('textContent', 'privateNote');

CREATE TRIGGER for_after_revision_created AFTER INSERT ON "Message"
  FOR EACH ROW EXECUTE FUNCTION for_after_revision_created();
CREATE TRIGGER for_after_revision_created AFTER INSERT ON "MemoryVaultItem"
  FOR EACH ROW EXECUTE FUNCTION for_after_revision_created();

CREATE TRIGGER for_after_revision_join_fence BEFORE INSERT OR DELETE ON "MessageRecipient"
  FOR EACH ROW EXECUTE FUNCTION for_after_revision_join_fence('messageId', 'Message', 'recipientId', 'Recipient');
CREATE TRIGGER for_after_revision_join_fence BEFORE INSERT OR DELETE ON "MemoryVaultItemTag"
  FOR EACH ROW EXECUTE FUNCTION for_after_revision_join_fence('memoryVaultItemId', 'MemoryVaultItem', 'tagId', 'MemoryVaultTag');
