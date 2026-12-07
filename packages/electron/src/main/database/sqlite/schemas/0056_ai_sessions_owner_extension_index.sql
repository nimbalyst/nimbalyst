-- ----------------------------------------------------------------------------
-- 0056_ai_sessions_owner_extension_index
--
-- The extension-owned session lookup (OWNED_SESSIONS_SQL in
-- services/extensionSessions/extensionSessionsService.ts) filters on the owner
-- path inside metadata. With no index each call parsed the metadata of every
-- session to return the few an extension owns: 365 calls and 20.1s of worker
-- time in 27 minutes on an 11,440-session database (NIM-7870).
--
-- The expression MUST match the lookup's expression for the planner to use the
-- index. The PGLite mirror is created idempotently in worker.js.
-- ----------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_ai_sessions_owner_extension
  ON ai_sessions (metadata->'sessionOwner'->>'extensionId');
