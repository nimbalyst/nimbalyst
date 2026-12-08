-- ----------------------------------------------------------------------------
-- 0057_repair_message_fts_mirror  (GitHub #2110)
--
-- The canonical definition of the `ai_agent_messages_fts` mirror (v2). This
-- file is the only place its table and triggers are defined. The Electron
-- MigrationRunner and the headless node runner both execute it, and the
-- PGLite-to-SQLite bulk copy re-installs exactly the triggers this migration
-- left in the target database (see messageFtsMirror.ts).
--
-- The index is SPARSE: only rows whose searchable_text IS NOT NULL are
-- indexed. An empty string is indexed (zero tokens); NULL is not searchable.
--
-- Why a repair, not only new triggers:
--   0008 split the AFTER UPDATE trigger into `_au_delete` + `_au_insert`. Two
--   triggers on one event run in an unspecified order (insert first on SQLite
--   3.53), so the delete removed the docsize/postings just inserted, and both
--   fired on every UPDATE, including content-only and message_kind-only writes.
--   The bulk-copy migrator also re-created the unguarded pre-0008 AFTER UPDATE
--   trigger next to that pair (five triggers), which raises
--   SQLITE_CORRUPT_VTAB on maintenance of rows with NULL searchable_text.
--   Documents those triggers already dropped stay lost until the index is
--   rebuilt from the base table.
--
-- Atomicity: the runner executes this file inside one BEGIN IMMEDIATE
-- transaction and records the version only after the last statement. Any
-- failure (including the coverage gate below) rolls back to the previous
-- triggers and index, and the next launch retries. ai_agent_messages is only
-- read. Measured on a 1.3M-row, 5.2 GB synthetic store: 6-9 s, once.
-- ----------------------------------------------------------------------------

DROP TRIGGER IF EXISTS ai_agent_messages_ai;
DROP TRIGGER IF EXISTS ai_agent_messages_ad;
DROP TRIGGER IF EXISTS ai_agent_messages_au;
DROP TRIGGER IF EXISTS ai_agent_messages_au_delete;
DROP TRIGGER IF EXISTS ai_agent_messages_au_insert;

-- Dropping the virtual table discards every shadow table, including state a
-- 'delete-all' would not reset.
DROP TABLE IF EXISTS ai_agent_messages_fts;

CREATE VIRTUAL TABLE ai_agent_messages_fts USING fts5(
  searchable_text,
  content='ai_agent_messages',
  content_rowid='id',
  tokenize='porter unicode61'
);

-- Not FTS5 'rebuild': that indexes every content row, NULL included, and
-- breaks the sparse contract.
INSERT INTO ai_agent_messages_fts(rowid, searchable_text)
  SELECT id, searchable_text FROM ai_agent_messages
  WHERE searchable_text IS NOT NULL;

CREATE TRIGGER ai_agent_messages_ai AFTER INSERT ON ai_agent_messages
WHEN new.searchable_text IS NOT NULL
BEGIN
  INSERT INTO ai_agent_messages_fts(rowid, searchable_text)
    VALUES (new.id, new.searchable_text);
END;

CREATE TRIGGER ai_agent_messages_ad AFTER DELETE ON ai_agent_messages
WHEN old.searchable_text IS NOT NULL
BEGIN
  INSERT INTO ai_agent_messages_fts(ai_agent_messages_fts, rowid, searchable_text)
    VALUES ('delete', old.id, old.searchable_text);
END;

-- One trigger, statements in order: the old entry is removed before the new
-- one is added. It fires only when the indexed text or the rowid changes, so
-- writes to other columns never touch the index.
CREATE TRIGGER ai_agent_messages_au AFTER UPDATE OF id, searchable_text ON ai_agent_messages
WHEN old.id IS NOT new.id OR old.searchable_text IS NOT new.searchable_text
BEGIN
  INSERT INTO ai_agent_messages_fts(ai_agent_messages_fts, rowid, searchable_text)
    SELECT 'delete', old.id, old.searchable_text WHERE old.searchable_text IS NOT NULL;
  INSERT INTO ai_agent_messages_fts(rowid, searchable_text)
    SELECT new.id, new.searchable_text WHERE new.searchable_text IS NOT NULL;
END;

-- Gate before the version is recorded. FTS5 'integrity-check' (without
-- rank=1, which rejects a valid sparse index) checks internal consistency and
-- raises on failure. It cannot see lost documents, so the coverage check
-- compares the index's document set (docsize) with the searchable base rows
-- in both directions, and the trigger set with exactly the three above. A
-- false result violates the CHECK and aborts the migration.
INSERT INTO ai_agent_messages_fts(ai_agent_messages_fts) VALUES ('integrity-check');

DROP TABLE IF EXISTS temp.ai_agent_messages_fts_repair_gate;
CREATE TEMP TABLE ai_agent_messages_fts_repair_gate (
  verified INTEGER NOT NULL CONSTRAINT ai_agent_messages_fts_coverage CHECK (verified = 1)
);
INSERT INTO temp.ai_agent_messages_fts_repair_gate (verified)
SELECT
  (SELECT count(*) FROM ai_agent_messages WHERE searchable_text IS NOT NULL)
    = (SELECT count(*) FROM ai_agent_messages_fts_docsize)
  AND NOT EXISTS (
    SELECT id FROM ai_agent_messages WHERE searchable_text IS NOT NULL
    EXCEPT SELECT id FROM ai_agent_messages_fts_docsize
  )
  AND NOT EXISTS (
    SELECT id FROM ai_agent_messages_fts_docsize
    EXCEPT SELECT id FROM ai_agent_messages WHERE searchable_text IS NOT NULL
  )
  AND (
    SELECT group_concat(name, ',') FROM (
      SELECT name FROM sqlite_master
      WHERE type = 'trigger' AND tbl_name = 'ai_agent_messages'
        AND name IN ('ai_agent_messages_ai', 'ai_agent_messages_ad', 'ai_agent_messages_au',
                     'ai_agent_messages_au_delete', 'ai_agent_messages_au_insert')
      ORDER BY name
    )
  ) = 'ai_agent_messages_ad,ai_agent_messages_ai,ai_agent_messages_au';
DROP TABLE temp.ai_agent_messages_fts_repair_gate;
