CREATE TABLE recipe_topic (
  chat_id INTEGER NOT NULL,
  thread_id INTEGER NOT NULL,
  style TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (chat_id, thread_id)
);

-- A turn is both a durable job and the mapping from either side of a
-- Telegram reply to one draft. No chat-wide "last recipe" pointer.
CREATE TABLE recipe_turn (
  chat_id INTEGER NOT NULL,
  thread_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  draft_id TEXT NOT NULL,
  request TEXT NOT NULL,
  answer TEXT,
  reply_id INTEGER,
  pending INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (chat_id, message_id)
);
CREATE INDEX recipe_reply ON recipe_turn(chat_id, reply_id);
CREATE INDEX recipe_history ON recipe_turn(draft_id, message_id);
CREATE INDEX recipe_pending ON recipe_turn(pending, draft_id) WHERE pending = 1;
