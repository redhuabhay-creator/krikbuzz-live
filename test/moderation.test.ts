import { describe, expect, it } from 'vitest';
import { fallbackModeration } from '../src/moderation.js';

describe('local chat moderation fallback', () => {
  it('allows normal cricket discussion and criticism', () => {
    expect(fallbackModeration('That was a poor shot, the bowler deserved the wicket.')).toBe(true);
    expect(fallbackModeration('What a brilliant yorker!')).toBe(true);
  });

  it('blocks common profanity and direct threats', () => {
    expect(fallbackModeration('What a fucking idiot')).toBe(false);
    expect(fallbackModeration('I will kill you')).toBe(false);
  });
});
