import type { Context } from 'grammy';
import { replyLong } from '../../util/telegramText.js';
import { expensesAllowedIn, splidActiveIn } from '../../core/chatScope.js';
import { getProvider } from '../../core/registry.js';
import { resolveHint } from '../../core/expenseService.js';
import type { Member } from '../../core/types.js';
import { getChatConfig } from '../../db/repos/chatConfig.repo.js';
import {
  getAliasMap,
  listAliases,
  reviews,
  syncPeople,
  saveNickname,
  forgetNickname,
} from '../../db/repos/nameAlias.repo.js';
import { normalizeName } from '../../util/ids.js';
import { aliasTarget, identityMatches, parseIdentity, validNickname } from '../../core/people.js';

const usage = 'Напиши /alias Кабан = Александр Иванов. Имена в Splid — /members.';
const inactive = 'Клички доступны в группе с подключённым Splid (/group).';

export async function cmdAliases(ctx: Context) {
  if (!ctx.chat) return;
  if (!splidActiveIn(ctx.chat.id)) return ctx.reply(inactive);
  const id = ctx.chat.id;
  const cfg = getChatConfig(id)!;
  let members: Member[] | undefined;
  try {
    members = await getProvider(cfg.provider_name).listMembers({ groupId: cfg.provider_group_id! });
    if (getChatConfig(id)?.provider_group_id !== cfg.provider_group_id)
      return ctx.reply('Группа изменилась. Повтори /aliases.');
    syncPeople(id, cfg.provider_group_id!, members);
  } catch {
    await ctx.reply('Не удалось проверить состав Splid. Показываю сохранённые клички.');
  }
  const lines = listAliases(id).map((row) => {
    const missing = members && !members.some((m) => m.id === row.member_id);
    const conflict = members?.some((m) => m.id !== row.member_id && normalizeName(m.name) === row.alias);
    return `• ${row.alias} → ${row.member_name}${missing ? ' (выбыл из группы)' : conflict ? ' (совпадает с именем, выбери другую кличку)' : ''}`;
  });
  const pending = reviews(id);
  if (pending.length) {
    lines.push(
      'Нужно уточнить. Укажи точное имя из /members через /alias Кличка = Имя или удали через /unalias Кличка.',
    );
    for (const row of pending) lines.push(`• ${row.alias} → ${row.target}?`);
  }
  await replyLong(
    ctx,
    lines.length ? ['Клички чата', ...lines].join('\n') : 'Кличек пока нет. ' + usage,
  );
}

async function remove(ctx: Context, alias: string) {
  if (!ctx.chat) return;
  if (!splidActiveIn(ctx.chat.id)) return ctx.reply(inactive);
  if (!alias) return ctx.reply('Напиши /unalias Кабан');
  await ctx.reply(forgetNickname(ctx.chat.id, alias) ? 'Кличка удалена.' : 'Такой клички нет.');
}

export async function cmdUnalias(ctx: Context) {
  await remove(ctx, String(ctx.match ?? '').trim());
}

async function add(
  ctx: Context,
  alias: string,
  query: string,
  source: 'command' | 'remember' | 'also' = 'command',
) {
  if (!ctx.chat) return false;
  const chatId = ctx.chat.id;
  const cfg = getChatConfig(chatId);
  if (!cfg?.provider_group_id || !expensesAllowedIn(chatId)) {
    if (source === 'remember') return false;
    await ctx.reply(inactive);
    return true;
  }
  if (!validNickname(alias) || !query) {
    if (source === 'remember') return false;
    await ctx.reply(usage);
    return true;
  }
  let members: Member[];
  try {
    members = await getProvider(cfg.provider_name).listMembers({ groupId: cfg.provider_group_id });
  } catch {
    await ctx.reply('Не удалось загрузить участников из Splid.');
    return true;
  }
  syncPeople(chatId, cfg.provider_group_id, members);
  const aliases = getAliasMap(chatId);
  const member = aliasTarget(query, members, aliases, source === 'also');
  if (!member) {
    // Leave unrelated «запомни, X — это Y» facts to the ordinary memory flow.
    if (source === 'remember' && !identityMatches(query, members).length) return false;
    await ctx.reply('Не удалось однозначно определить участника. ' + usage);
    return true;
  }
  // The roster can change while Splid is fetching. Re-check the current group.
  if (getChatConfig(chatId)?.provider_group_id !== cfg.provider_group_id) {
    await ctx.reply('Группа Splid изменилась. Повтори команду.');
    return true;
  }
  const existing = aliases.get(normalizeName(alias));
  const rosterId = resolveHint(alias, members, null);
  if (existing && existing !== member.id) {
    await ctx.reply(`Кличка занята. Чтобы заменить, сначала напиши /unalias ${alias}`);
  } else if (
    (rosterId && rosterId !== member.id) ||
    identityMatches(alias, members).some((m) => m.id !== member.id)
  ) {
    await ctx.reply('Так уже определяется другой участник Splid. Выбери другую кличку.');
  } else {
    saveNickname(chatId, alias, member);
    await ctx.reply(`Запомнил для чата и трат. «${alias}» → ${member.name}`);
  }
  return true;
}

export async function cmdAlias(ctx: Context) {
  const parts = String(ctx.match ?? '').split('=');
  if (parts.length !== 2) return ctx.reply(usage);
  await add(ctx, parts[0]!.trim(), parts[1]!.trim());
}

export async function handleAliasText(ctx: Context, raw: string): Promise<boolean> {
  if (!ctx.chat || !expensesAllowedIn(ctx.chat.id)) return false;
  const text = raw
    .trim()
    .replace(/^(?:@\w+|скай|бот|секретарь)[,!: ]+\s*/i, '')
    .replace(/[.?!]+$/, '')
    .trim();
  if (/^(?:какие (?:клички|прозвища) (?:ты )?знаешь|покажи (?:клички|прозвища))$/i.test(text)) {
    await cmdAliases(ctx);
    return true;
  }
  if (/[?？]/.test(raw)) return false;
  const forget = /^забудь (?:кличку|прозвище) (.+)$/i.exec(text);
  if (forget) {
    await remove(ctx, forget[1]!.trim());
    return true;
  }
  if (/^запомни[,:]?\s/i.test(text)) {
    const pair = parseIdentity(text);
    if (pair) return add(ctx, pair.alias, pair.target, 'remember');
  }
  const also = /^(.+?)\s+ещ[её] называ(?:ем|ют)\s+(.+)$/i.exec(text);
  return also ? add(ctx, also[2]!.trim(), also[1]!.trim(), 'also') : false;
}
