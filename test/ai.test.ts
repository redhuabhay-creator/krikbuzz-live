import { describe, expect, it } from 'vitest';
import { detectQuestionIntent, fallbackCommentary } from '../src/ai.js';

describe('grounded match AI helpers', () => {
  it('classifies supported live-data questions', () => {
    expect(detectQuestionIntent('Who is the top scorer?')).toBe('top_scorer');
    expect(detectQuestionIntent('What is the current run rate?')).toBe('run_rate');
    expect(detectQuestionIntent('How many overs have been bowled?')).toBe('overs');
  });

  it('refuses questions that require unsupported or historical data', () => {
    expect(detectQuestionIntent('How many runs did he score last season?')).toBe('unknown');
    expect(detectQuestionIntent('Who will win the next match?')).toBe('unknown');
  });

  it('creates delivery-only deterministic commentary as a fallback', () => {
    expect(fallbackCommentary({
      matchId: 'demo', cycle: 1, innings: 1, over: 1, legalBallNo: 1,
      batter: 'A Batter', bowler: 'A Bowler',
      delivery: { batterRuns: 6, extras: 0, totalRuns: 6, extraType: null, isLegal: true, wicket: false, wicketKind: null, dismissedPlayer: null },
    })).toContain('six');
  });
});
