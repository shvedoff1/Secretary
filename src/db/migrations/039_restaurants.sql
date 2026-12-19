-- Each visit has one shared Telegram message. Reposting an open survey
-- replaces that message id, keeping the visit and every participant's progress.
CREATE TABLE restaurant_visit (
  id          INTEGER PRIMARY KEY,
  chat_id     INTEGER NOT NULL,
  name        TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  name_key    TEXT NOT NULL,
  author_id   INTEGER NOT NULL,
  message_id  INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'cancelled')),
  UNIQUE (chat_id, message_id),
  UNIQUE (chat_id, id)
) STRICT;

CREATE UNIQUE INDEX restaurant_open ON restaurant_visit (chat_id, name_key) WHERE status = 'open';
CREATE INDEX restaurant_history ON restaurant_visit (chat_id, status, name_key);

-- Steps 0..4 collect the scores, 5 asks for a comment, 6 is a submitted ballot.
CREATE TABLE restaurant_review (
  chat_id      INTEGER NOT NULL,
  visit_id     INTEGER NOT NULL,
  user_id      INTEGER NOT NULL,
  display_name TEXT NOT NULL,
  message_id   INTEGER NOT NULL,
  step         INTEGER NOT NULL DEFAULT 0 CHECK (step BETWEEN 0 AND 6),
  impression   INTEGER CHECK (impression BETWEEN 1 AND 5),
  service      INTEGER CHECK (service BETWEEN 1 AND 5),
  uniqueness   INTEGER CHECK (uniqueness BETWEEN 1 AND 5),
  taste        INTEGER CHECK (taste BETWEEN 1 AND 5),
  interior     INTEGER CHECK (interior BETWEEN 1 AND 5),
  comment      TEXT CHECK (length(comment) BETWEEN 1 AND 1000),
  CHECK (step < 5 OR (impression IS NOT NULL AND service IS NOT NULL AND
         uniqueness IS NOT NULL AND taste IS NOT NULL AND interior IS NOT NULL)),
  PRIMARY KEY (visit_id, user_id),
  UNIQUE (chat_id, message_id),
  FOREIGN KEY (chat_id, visit_id) REFERENCES restaurant_visit (chat_id, id)
) STRICT;
