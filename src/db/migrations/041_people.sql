-- An alias is a structured index on ONE memory fact. Removing the fact
-- through any path (including /forget and admin tools) drops its binding.
ALTER TABLE name_alias ADD COLUMN memory_id INTEGER REFERENCES chat_memory_item(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX alias_fact ON name_alias(memory_id);

-- Only new/changed facts are parsed. A non-null alias awaits human review.
CREATE TABLE nickname_queue (
  memory_id INTEGER PRIMARY KEY REFERENCES chat_memory_item(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL,
  alias TEXT,
  target TEXT,
  review_only INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX nickname_by_chat ON nickname_queue(chat_id, alias);
INSERT INTO nickname_queue(memory_id,chat_id)
 SELECT id,chat_id FROM chat_memory_item WHERE chat_id < 0 AND scope <> 'persona' AND kind = 'trait';

CREATE TRIGGER nickname_new AFTER INSERT ON chat_memory_item
WHEN NEW.chat_id < 0 AND NEW.scope <> 'persona' AND NEW.kind = 'trait'
BEGIN
  INSERT INTO nickname_queue(memory_id,chat_id) VALUES(NEW.id,NEW.chat_id);
END;

CREATE TRIGGER nickname_change AFTER UPDATE OF content,scope,source ON chat_memory_item
WHEN OLD.content <> NEW.content OR OLD.scope <> NEW.scope OR OLD.source <> NEW.source
BEGIN
  DELETE FROM name_alias WHERE memory_id = NEW.id;
  DELETE FROM nickname_queue WHERE memory_id = NEW.id;
  INSERT INTO nickname_queue(memory_id,chat_id)
    SELECT NEW.id,NEW.chat_id WHERE NEW.chat_id < 0 AND NEW.scope <> 'persona' AND NEW.kind = 'trait';
END;

-- A roster snapshot disambiguates first names even for people who have
-- never used /link. Expense resolution always uses the live roster.
CREATE TABLE chat_person (
  chat_id INTEGER NOT NULL,
  member_id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY(chat_id,member_id)
);

-- Provider IDs and unconfirmed expense drafts belong to one roster. Keep
-- chat knowledge on reconnection, but don't guess identities in a new group.
CREATE TRIGGER change_splid_group AFTER UPDATE OF provider_group_id,provider_name ON chat_config
WHEN OLD.provider_group_id IS NOT NULL AND
 (OLD.provider_group_id IS NOT NEW.provider_group_id OR OLD.provider_name <> NEW.provider_name)
BEGIN
  INSERT OR IGNORE INTO nickname_queue(memory_id,chat_id)
    SELECT memory_id,chat_id FROM name_alias WHERE chat_id=NEW.chat_id AND memory_id IS NOT NULL;
  UPDATE nickname_queue SET review_only=1 WHERE chat_id=NEW.chat_id;
  DELETE FROM name_alias WHERE chat_id=NEW.chat_id;
  DELETE FROM chat_person WHERE chat_id=NEW.chat_id;
  DELETE FROM member_map WHERE chat_id=NEW.chat_id;
  UPDATE pending_expense SET status='expired' WHERE chat_id=NEW.chat_id AND status='awaiting';
END;
