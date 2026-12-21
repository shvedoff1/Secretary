import { describe, it, expect, beforeEach } from 'vitest';
import { beginQuip, takeQuip, clearQuip } from '../src/bot/quipCache.js';

describe('quipCache', () => {
  beforeEach(() => {
    // Clear any keys a prior test left behind (module state is process-global).
    for (let i = 0; i < 600; i++) clearQuip(`k${i}`);
    clearQuip('p1');
    clearQuip('p2');
  });

  it('stores and takes a quip once (take removes it)', () => {
    beginQuip('p1', 'style')('ну ты и шопоголик 🤙');
    expect(takeQuip('p1', 'style')).toBe('ну ты и шопоголик 🤙');
    // Second take finds nothing — a quip is used exactly once.
    expect(takeQuip('p1', 'style')).toBeUndefined();
  });

  it('returns undefined for an unknown / cleared pending', () => {
    expect(takeQuip('missing', 'style')).toBeUndefined();
    beginQuip('p2', 'style')('joke');
    clearQuip('p2');
    expect(takeQuip('p2', 'style')).toBeUndefined();
  });

  it('ignores late responses after edits, cancellation and early confirmation', () => {
    const old = beginQuip('p1', 'style');
    beginQuip('p1', 'style')('corrected');
    old('old');
    expect(takeQuip('p1', 'style')).toBe('corrected');
    const cancelled = beginQuip('p1', 'style');
    clearQuip('p1');
    cancelled('too late');
    expect(takeQuip('p1', 'style')).toBeUndefined();
    const late = beginQuip('p1', 'style');
    expect(takeQuip('p1', 'style')).toBeUndefined();
    late('too late');
    expect(takeQuip('p1', 'style')).toBeUndefined();
  });

  it('caps the cache, evicting oldest-first', () => {
    // Fill past the cap; the earliest keys should be evicted.
    for (let i = 0; i < 520; i++) beginQuip(`k${i}`, 'style')(`j${i}`);
    expect(takeQuip('k0', 'style')).toBeUndefined(); // evicted
    expect(takeQuip('k519', 'style')).toBe('j519'); // newest retained
  });
});
