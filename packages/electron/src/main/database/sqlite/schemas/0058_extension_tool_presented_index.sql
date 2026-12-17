-- Startup visits only extension presentations, including a presentation that
-- committed just before a crash prevented the session pending bit from being set.
CREATE INDEX IF NOT EXISTS idx_ai_agent_messages_extension_tool_presented
  ON ai_agent_messages(source, id) WHERE source = 'extension-tool-presented';
