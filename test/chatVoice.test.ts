import { describe, expect, it } from 'vitest';
import { buildChatVoice } from '../src/llm/chatVoice.js';

describe('buildChatVoice', () => {
  it('keeps the request unchanged when no style is requested', () => {
    expect(buildChatVoice()).toEqual({ suffix: '', vocabulary: '' });
    expect(buildChatVoice({ humor: false, lexicon: [] })).toEqual(buildChatVoice());
  });

  it('adds humour independently of the glossary', () => {
    const voice = buildChatVoice({ humor: true, lexicon: [] });
    expect(voice.suffix).toContain('dry wit');
    expect(voice.vocabulary).toBe('');
  });

  it('bounds untrusted words, escapes line breaks and keeps the prefix stable', () => {
    const voice = buildChatVoice({
      humor: false,
      lexicon: [
        { term: 'катка', gloss: 'игра\n' + 'x'.repeat(500) },
        { term: 'a'.repeat(81), gloss: 'слишком длинно' },
      ],
    });
    const other = buildChatVoice({ humor: false, lexicon: [{ term: 'го', gloss: 'пойдём' }] });
    expect(voice.suffix).toEqual(other.suffix);
    expect(voice.suffix).not.toContain('Extra humour is on');
    expect(voice.vocabulary).not.toContain('\n');
    expect(voice.vocabulary).toContain('катка');
    expect(voice.vocabulary).not.toContain('слишком длинно');
    expect(voice.vocabulary).not.toContain('x'.repeat(161));
  });
});
