import { getProvider } from '../../core/registry.js';
import { listChatConfigs } from '../../db/repos/chatConfig.repo.js';
import { syncPeople } from '../../db/repos/nameAlias.repo.js';
import { logger } from '../../logger.js';

// Startup is best effort. A failed lookup leaves facts queued for the next
// live roster fetch. Don't delay Telegram polling on a remote provider.
export async function importPeople() {
  for (const chat of listChatConfigs()) {
    if (chat.chat_id >= 0 || !chat.provider_group_id) continue;
    try {
      const groupId = chat.provider_group_id;
      const members = await getProvider(chat.provider_name).listMembers({ groupId });
      syncPeople(chat.chat_id, groupId, members);
    } catch (err) {
      logger.warn({ err, chatId: chat.chat_id }, 'nickname import deferred');
    }
  }
}
