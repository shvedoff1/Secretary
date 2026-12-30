-- chat_id remains the group for identity resolution, reconnection and audit.
-- A private preview lives on a particular message in tg_user_id's DM.
ALTER TABLE pending_expense ADD COLUMN private_message_id INTEGER;
CREATE UNIQUE INDEX pending_private_preview
  ON pending_expense(tg_user_id, private_message_id)
  WHERE private_message_id IS NOT NULL AND status = 'awaiting';
