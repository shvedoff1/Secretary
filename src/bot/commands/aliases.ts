import type { Context } from 'grammy';
import { replyLong } from '../../util/telegramText.js';
import { expensesAllowedIn, splidActiveIn } from '../../core/chatScope.js';
import { getProvider } from '../../core/registry.js';
import { resolveHint } from '../../core/expenseService.js';
import type { Member } from '../../core/types.js';
import { getChatConfig } from '../../db/repos/chatConfig.repo.js';
import { getAliasMap, listAliases } from '../../db/repos/nameAlias.repo.js';
import { normalizeName } from '../../util/ids.js';
import { forgetNickname, saveNickname, validNickname } from '../flows/nicknames.js';

const usage = 'Напиши /alias Кабан = Александр Иванов. Имена в Splid — /members.';
const inactive = 'Клички доступны в группе с подключённым Splid (/group).';

export async function cmdAliases(ctx: Context) {
  if (!ctx.chat) return;
  if (!splidActiveIn(ctx.chat.id)) return ctx.reply(inactive);
  const rows = listAliases(ctx.chat.id);
  const lines = rows.map(row => `• ${row.alias} → ${row.member_name}`);
  await replyLong(ctx, lines.length ? ['Клички для трат', ...lines].join('\n') : 'Кличек пока нет. ' + usage);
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

function target(query: string, members: Member[], aliases: Map<string, string>, accusative: boolean) {
  const name = normalizeName(query);
  const exact = members.filter(m => normalizeName(m.name) === name);
  if (exact.length) return exact.length === 1 ? exact[0] : undefined;
  const initials = members.filter(m => m.initials && normalizeName(m.initials) === name);
  if (initials.length) return initials.length === 1 ? initials[0] : undefined;
  // «Шведа ещё называем Шведос» can refer to an existing alias or roster name.
  const forms = [name];
  if (accusative && name.endsWith('а')) forms.push(name.slice(0, -1));
  const ids = new Set(forms.map(f => aliases.get(f)).filter(Boolean));
  for (const m of members) {
    if (forms.some(f => normalizeName(m.name).split(' ').includes(f))) ids.add(m.id);
  }
  return ids.size === 1 ? members.find(m => ids.has(m.id)) : undefined;
}

async function add(ctx: Context, alias: string, query: string, source: 'command' | 'remember' | 'also' = 'command') {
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
  const aliases = getAliasMap(chatId);
  const member = target(query, members, aliases, source === 'also');
  if (!member) {
    // Leave unrelated «запомни, X — это Y» facts to the ordinary memory flow.
    if (source === 'remember' && !members.some(m => normalizeName(m.name).includes(normalizeName(query)))) return false;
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
  } else if (rosterId && rosterId !== member.id) {
    await ctx.reply('Так уже определяется другой участник Splid. Выбери другую кличку.');
  } else {
    saveNickname(chatId, alias, member);
    await ctx.reply(`Запомнил для трат. «${alias}» → ${member.name}`);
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
  const text = raw.trim().replace(/^(?:@\w+|скай|бот|секретарь)[,!: ]+\s*/i, '').replace(/[.?!]+$/, '').trim();
  if (/^(?:какие (?:клички|прозвища) (?:ты )?знаешь|покажи (?:клички|прозвища))$/i.test(text)) {
    await cmdAliases(ctx);
    return true;
  }
  const forget = /^забудь (?:кличку|прозвище) (.+)$/i.exec(text);
  if (forget) {
    await remove(ctx, forget[1]!.trim());
    return true;
  }
  const remember = /^запомни[,:]?\s+(.+?)\s+(?:[—–-]\s+)?это\s+(.+)$/i.exec(text);
  if (remember) return add(ctx, remember[1]!.trim(), remember[2]!.trim(), 'remember');
  const also = /^(.+?)\s+ещ[её] называ(?:ем|ют)\s+(.+)$/i.exec(text);
  return also ? add(ctx, also[2]!.trim(), also[1]!.trim(), 'also') : false;
}
