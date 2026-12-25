import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Context } from 'grammy';

// Live chat combines optional humour and vocabulary on the first request.
const slangMock = vi.fn(async (text: string) => `сленг: ${text}`);
vi.mock('../src/llm/slang.js', async () => {
  const actual = await vi.importActual<typeof import('../src/llm/slang.js')>('../src/llm/slang.js');
  return { ...actual, isSlangPassEnabled: () => true, applySlangOrOriginal: slangMock };
});

const humorizeMock = vi.fn(async (text: string) => `😂 ${text}`);

vi.mock('../src/llm/humorize.js', async () => {
  const actual = await vi.importActual<typeof import('../src/llm/humorize.js')>(
    '../src/llm/humorize.js',
  );
  return { ...actual, isHumorEnabled: () => true, humorizeOrOriginal: humorizeMock };
});

const runAssistantMock = vi.fn(async (_ctx: import('../src/llm/assistant.js').AssistantContext) => ({
  kind: 'text' as const,
  text: 'Готово.',
  humorizable: true,
}));
vi.mock('../src/llm/assistant.js', () => ({ runAssistant: runAssistantMock }));

const sent: string[] = [];

async function load() {
  process.env.BOT_TOKEN = 'x';
  process.env.ANTHROPIC_API_KEY = 'x';
  process.env.ADMIN_TELEGRAM_ID = '1';
  process.env.DATABASE_PATH = ':memory:';
  delete process.env.OPENAI_API_KEY;
  vi.resetModules();
  const { migrate } = await import('../src/db/migrate.js');
  migrate();
  return import('../src/bot/flows/assist.js');
}

function ctx(chatId: number): Context {
  return {
    chat: { id: chatId, type: 'group', title: 'Чат' },
    from: { id: 5, first_name: 'Аня' },
    message: { message_id: 11 },
    react: async () => {},
    replyWithChatAction: async () => {},
    reply: async (t: string) => {
      sent.push(t);
      return {};
    },
    api: {
      sendRichMessage: async (_id: number, p: { markdown: string }) => {
        sent.push(p.markdown);
        return {};
      },
      sendMessage: async (_id: number, t: string) => {
        sent.push(t);
        return {};
      },
    },
  } as unknown as Context;
}

async function reply(assist: Awaited<ReturnType<typeof load>>, chatId: number) {
  await assist.runAndRespond(ctx(chatId), {
    userContent: 'привет',
    addressed: true,
    source: 'text',
    historyText: 'привет',
  });
}

beforeEach(() => {
  humorizeMock.mockClear();
  slangMock.mockClear();
  runAssistantMock.mockClear();
  sent.length = 0;
});
afterEach(async () => {
  const { closeDb } = await import('../src/db/client.js');
  closeDb();
});

describe('humour gating by chat preset', () => {
  afterEach(() => {
    expect(humorizeMock).not.toHaveBeenCalled();
  });

  it('never humorizes a reply in a chat set up as the calm assistant', async () => {
    const assist = await load();
    const settings = await import('../src/db/repos/chatSettings.repo.js');
    const { applyModeDefaults, modeSpec } = await import('../src/modes.js');
    settings.setChatMode(-1, 'assistant');
    applyModeDefaults(-1, modeSpec('assistant'));

    await reply(assist, -1);

    expect(runAssistantMock.mock.calls[0]![0].chatVoice?.humor).toBe(false);
    expect(sent[0]).toBe('Готово.');
  });

  it('lets the admin turn the jokes back on inside the calm preset (/humor on)', async () => {
    const assist = await load();
    const settings = await import('../src/db/repos/chatSettings.repo.js');
    const { applyModeDefaults, modeSpec } = await import('../src/modes.js');
    settings.setChatMode(-4, 'assistant');
    applyModeDefaults(-4, modeSpec('assistant'));
    settings.setChatHumorEnabled(-4, true);

    await reply(assist, -4);

    expect(runAssistantMock.mock.calls[0]![0].chatVoice?.humor).toBe(true);
    expect(sent).toEqual(['Готово.']);
  });

  it('never humorizes a tutor chat, whatever the switch says (structural lock)', async () => {
    const assist = await load();
    const settings = await import('../src/db/repos/chatSettings.repo.js');
    settings.setChatMode(-5, 'tutor');
    settings.setChatHumorEnabled(-5, true);

    await reply(assist, -5);

    expect(runAssistantMock.mock.calls[0]![0].chatVoice).toBeUndefined();
    expect(slangMock).not.toHaveBeenCalled();
  });

  it.each(['secretary', 'dota', 'funny', 'assistant', 'custom'] as const)(
    'sends a single finished %s reply with both switches on and no preview DM',
    async (mode) => {
      const assist = await load();
      const settings = await import('../src/db/repos/chatSettings.repo.js');
      const { recordTerms } = await import('../src/db/repos/lexicon.repo.js');
      settings.setChatMode(-2, mode);
      settings.setChatHumorEnabled(-2, true);
      settings.setChatSlangEnabled(-2, true);
      if (mode === 'custom') settings.setPersonaPrompt(-2, 'ты лыжник');
      const words = [{ term: 'вельветик', gloss: 'свежая трасса' }];
      recordTerms(-2, words);
      recordTerms(-1, [{ term: 'чужое', gloss: 'другой чат' }]);

      await reply(assist, -2);

      expect(runAssistantMock).toHaveBeenCalledOnce();
      const request = runAssistantMock.mock.calls[0]![0];
      expect(request.chatVoice).toEqual({ humor: true, lexicon: words });
      if (mode === 'custom') expect(request.personaPrompt).toBe('ты лыжник');
      expect(slangMock).not.toHaveBeenCalled();
      expect(sent).toEqual(['Готово.']);
    },
  );

  it('keeps vocabulary independent of humour and respects /slang off', async () => {
    const assist = await load();
    const settings = await import('../src/db/repos/chatSettings.repo.js');
    const { recordTerms } = await import('../src/db/repos/lexicon.repo.js');
    settings.setChatMode(-7, 'custom');
    settings.setChatHumorEnabled(-7, false);
    settings.setChatSlangEnabled(-7, true);
    const words = [{ term: 'катка', gloss: 'игра' }];
    recordTerms(-7, words);
    await reply(assist, -7);
    expect(runAssistantMock.mock.calls[0]![0].chatVoice).toEqual({ humor: false, lexicon: words });

    settings.setChatHumorEnabled(-7, true);
    settings.setChatSlangEnabled(-7, false);
    await reply(assist, -7);
    expect(runAssistantMock.mock.calls[1]![0].chatVoice).toEqual({ humor: true, lexicon: [] });
    expect(slangMock).not.toHaveBeenCalled();
  });

  it('uses the guarded slang pass for tool results and money, keeping money requests clean', async () => {
    const assist = await load();
    const settings = await import('../src/db/repos/chatSettings.repo.js');
    const { recordTerms } = await import('../src/db/repos/lexicon.repo.js');
    settings.setChatMode(-8, 'secretary');
    settings.setChatSlangEnabled(-8, true);
    recordTerms(-8, [{ term: 'катка', gloss: 'игра' }]);

    runAssistantMock.mockResolvedValueOnce({ kind: 'text', text: 'Игра в 8', humorizable: false });
    await reply(assist, -8);
    await assist.runAndRespond(ctx(-8), {
      addressed: true, source: 'text', historyText: 'такси 500 на всех', userContent: 'такси 500 на всех',
    });

    expect(runAssistantMock.mock.calls[1]![0].chatVoice).toBeUndefined();
    expect(slangMock).toHaveBeenCalledTimes(2);
    expect(sent).toEqual(['сленг: Игра в 8', 'сленг: Готово.']);
  });
});

describe('expense quip gating by chat preset', () => {
  it('skips the joke next to an expense preview in a calm-preset chat', async () => {
    const assist = await load();
    void assist;
    const settings = await import('../src/db/repos/chatSettings.repo.js');
    const { prepareQuip, takeCurrentQuip } = await import('../src/bot/flows/preview.js');
    const { applyModeDefaults, modeSpec } = await import('../src/modes.js');
    settings.setChatMode(-3, 'assistant');
    applyModeDefaults(-3, modeSpec('assistant'));

    prepareQuip('pending-1', 'Такси 500', -3);
    await new Promise((r) => setTimeout(r, 10));
    expect(takeCurrentQuip('pending-1', -3)).toBeUndefined();
  });
});
