import { type Api, InlineKeyboard } from 'grammy';
import { isListenOnly } from '../db/repos/chatSettings.repo.js';
import {
  finishRecipe, type Job, pendingRecipes, recipeHistory, stillPending,
} from '../db/repos/recipe.repo.js';
import { logger } from '../logger.js';
import { cook } from './chef.js';
import { currentDraft, draftLink, recipeLink, recipesConfigured, saveDraft } from './site.js';

function active(job: Job) {
  return stillPending(job) && !isListenOnly(job.chat_id);
}

async function prepare(job: Job) {
  const { draft_id: id, message_id: revision } = job;
  const draft = await currentDraft(id);
  // A crash between PUT and Telegram delivery shouldn't trigger regeneration.
  if (draft && draft.revision >= revision) {
    return { message: 'Черновик готов.', recipe: draft.recipe };
  }
  const result = await cook({
    style: job.style, history: recipeHistory(job), current: draft?.recipe ?? null, request: job.request,
  });
  if (result.recipe && draft?.publishedSlug) {
    return {
      recipe: null,
      message: `Этот рецепт уже опубликован. Для другой версии создай новый черновик отдельным сообщением.\n${recipeLink(draft.publishedSlug)}`,
    };
  }
  if (result.recipe && active(job)) await saveDraft(id, revision, result.recipe);
  return result;
}

async function processJob(api: Api, job: Job) {
  const { chat_id: chat, message_id: message, thread_id: thread } = job;
  if (!active(job)) return finishRecipe(job);
  let text: string;
  let answer: string | undefined;
  let buttons: InlineKeyboard | undefined;
  try {
    const result = await prepare(job);
    answer = result.message;
    if (result.recipe) {
      buttons = new InlineKeyboard()
        .text('⭐ Оценить', 'rc:rate')
        .text('Опубликовать', 'rc:publish');
    }
    text = result.recipe
      ? [result.recipe.title, answer, draftLink(job.draft_id),
          'Черновик открыт всем на сайте. Ответь на это сообщение, чтобы задать вопрос или изменить рецепт.'].join('\n\n')
      : answer;
  } catch (error) {
    // Don't log a draft URL, API response body or the content of a request.
    logger.warn({ chat, message, error: error instanceof Error ? error.name : 'unknown' }, 'recipe preparation failed');
    text = 'Не удалось подготовить рецепт. Ответь «повтори» на это сообщение, чтобы попробовать ещё раз.';
  }

  if (!active(job)) return finishRecipe(job);
  let reply: number | undefined;
  try {
    const sent = await api.sendMessage(chat, text, {
      message_thread_id: thread,
      reply_markup: buttons,
      reply_parameters: { message_id: message, allow_sending_without_reply: true },
      link_preview_options: { is_disabled: true },
    });
    reply = sent.message_id;
  } catch {
    logger.warn({ chat, message }, 'recipe delivery failed');
  }
  finishRecipe(job, answer, reply);
  await api.setMessageReaction(chat, message,
    reply && answer ? [{ type: 'emoji', emoji: '👍' }] : [],
  ).catch(() => {});
}

// The bot owns a single SQLite database and runs one polling process. Bound
// concurrency while allowing different dishes (and ordinary chat) to proceed.
const running = new Set<string>();

export function runRecipes(api: Api): void {
  if (!recipesConfigured() || running.size >= 2) return;
  for (const job of pendingRecipes()) {
    if (running.has(job.draft_id)) continue;
    running.add(job.draft_id);
    void processJob(api, job).then(() => {
      running.delete(job.draft_id);
      runRecipes(api);
    }).catch(() => {
      running.delete(job.draft_id);
      logger.warn({ chat: job.chat_id }, 'recipe queue failed');
    });
    if (running.size >= 2) break;
  }
}
