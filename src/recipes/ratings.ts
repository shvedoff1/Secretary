import { markSynced, pendingPolls, pollResult, type Poll } from '../db/repos/recipeRating.repo.js';
import { logger } from '../logger.js';
import { recipeSiteConfigured, sendRating } from './site.js';

// A closed poll is the durable retry queue. Send only the totals, using the
// same random poll ID even if the site committed the write but we timed out.
const sending = new Set<string>();

export async function syncRating(poll: Poll): Promise<boolean> {
  if (sending.has(poll.id)) return false;
  sending.add(poll.id);
  try {
    await sendRating(poll.id, pollResult(poll));
    markSynced(poll.id);
    return true;
  } catch {
    logger.warn({ pollId: poll.id }, 'recipe rating sync failed, will retry');
    return false;
  } finally {
    sending.delete(poll.id);
  }
}

let retrying = false;

export async function retryRatings() {
  if (retrying || !recipeSiteConfigured()) return;
  retrying = true;
  try {
    for (const poll of pendingPolls()) await syncRating(poll);
  } finally {
    retrying = false;
  }
}
