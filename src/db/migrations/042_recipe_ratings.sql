-- The UUID also identifies the result on the site. Once closed, a poll and
-- its submitted ballots form the durable payload for every delivery attempt.
CREATE TABLE recipe_poll (
  id         TEXT PRIMARY KEY,
  chat_id    INTEGER NOT NULL,
  thread_id  INTEGER NOT NULL,
  slug       TEXT NOT NULL,
  title      TEXT NOT NULL,
  author_id  INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'cancelled')),
  synced     INTEGER NOT NULL DEFAULT 0 CHECK (synced = 0 OR (synced = 1 AND status = 'closed')),
  UNIQUE (chat_id, message_id),
  UNIQUE (chat_id, thread_id, id)
) STRICT;

CREATE UNIQUE INDEX recipe_open_poll ON recipe_poll (chat_id, thread_id, slug) WHERE status = 'open';
CREATE INDEX recipe_poll_pending ON recipe_poll (synced) WHERE status = 'closed' AND synced = 0;

CREATE TABLE recipe_review (
  chat_id     INTEGER NOT NULL,
  thread_id   INTEGER NOT NULL,
  poll_id     TEXT NOT NULL,
  user_id     INTEGER NOT NULL,
  message_id  INTEGER NOT NULL,
  step        INTEGER NOT NULL DEFAULT 0 CHECK (step BETWEEN 0 AND 4),
  cooking     INTEGER CHECK (cooking BETWEEN 1 AND 5),
  ingredients INTEGER CHECK (ingredients BETWEEN 1 AND 5),
  value       INTEGER CHECK (value BETWEEN 1 AND 5),
  overall     INTEGER CHECK (overall BETWEEN 1 AND 5),
  CHECK (step < 4 OR (cooking IS NOT NULL AND ingredients IS NOT NULL AND
         value IS NOT NULL AND overall IS NOT NULL)),
  PRIMARY KEY (poll_id, user_id),
  UNIQUE (chat_id, message_id),
  FOREIGN KEY (chat_id, thread_id, poll_id) REFERENCES recipe_poll (chat_id, thread_id, id)
) STRICT;
