import type { Context } from 'grammy';
import { getProvider } from '../../core/registry.js';
import type { Member } from '../../core/types.js';
import { aliasTarget } from '../../core/people.js';
import { getAliasMap, syncPeople } from '../../db/repos/nameAlias.repo.js';
import { getChatConfig } from '../../db/repos/chatConfig.repo.js';
import { upsertMapping } from '../../db/repos/memberMap.repo.js';
import { isAdmin } from '../../db/repos/users.repo.js';

export async function cmdLink(ctx: Context): Promise<void> {
  if (!ctx.chat || !ctx.from) return;
  const cfg = getChatConfig(ctx.chat.id);
  if (!cfg?.provider_group_id) {
    await ctx.reply('Группа не подключена. Используйте /group <код>.');
    return;
  }

  // Determine the target Telegram user (default: the caller).
  let target = ctx.from;
  const reply = ctx.message?.reply_to_message;
  if (reply?.from) target = reply.from;
  for (const e of ctx.message?.entities ?? []) {
    if (e.type === 'text_mention' && e.user) target = e.user;
  }

  if (target.id !== ctx.from.id && !isAdmin(ctx.from.id)) {
    await ctx.reply('Привязывать других может только администратор.');
    return;
  }

  const query = ((ctx.match as string | undefined) ?? '').trim();
  if (!query) {
    await ctx.reply(
      'Использование: /link <имя или инициалы участника Splid>\n(в ответ на сообщение — привяжет того пользователя)',
    );
    return;
  }

  let members: Member[];
  try {
    members = await getProvider(cfg.provider_name).listMembers({
      groupId: cfg.provider_group_id,
    });
  } catch {
    await ctx.reply('Не удалось загрузить участников из Splid.');
    return;
  }

  if (getChatConfig(ctx.chat.id)?.provider_group_id !== cfg.provider_group_id) {
    await ctx.reply('Группа изменилась. Повтори /link.');
    return;
  }
  syncPeople(ctx.chat.id, cfg.provider_group_id, members);
  const member = aliasTarget(query, members, getAliasMap(ctx.chat.id));
  if (!member) {
    await ctx.reply(`Не удалось однозначно определить участника «${query}» в Splid. Список: /members`);
    return;
  }

  upsertMapping({
    chatId: ctx.chat.id,
    tgUserId: target.id,
    providerMemberId: member.id,
    memberName: member.name,
  });

  const who =
    target.id === ctx.from.id
      ? 'вас'
      : [target.first_name, target.last_name].filter(Boolean).join(' ') ||
        `tg:${target.id}`;
  await ctx.reply(`🔗 Связал ${who} ↔ ${member.name}.`);
}
