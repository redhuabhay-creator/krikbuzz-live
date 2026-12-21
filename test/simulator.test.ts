import { describe, expect, it } from 'vitest';
import { buildDelivery, bucketForRuns, scorePrediction } from '../src/simulator.js';
import { mergeBallMessages } from '../src/feed.js';

describe('delivery generation', () => {
  it('generates a legal dot ball with internally consistent totals', () => {
    const values = [0.2, 0];
    const ball = buildDelivery(() => values.shift() ?? 0);
    expect(ball).toMatchObject({ batterRuns: 0, extras: 0, totalRuns: 0, extraType: null, isLegal: true, wicket: false });
    expect(ball.totalRuns).toBe(ball.batterRuns + ball.extras);
  });

  it('generates a wide as an illegal delivery with an extra run', () => {
    const ball = buildDelivery(() => 0.01);
    expect(ball).toMatchObject({ batterRuns: 0, extras: 1, totalRuns: 1, extraType: 'WD', isLegal: false });
  });

  it('generates a no-ball as an illegal delivery with an extra run', () => {
    const ball = buildDelivery(() => 0.03);
    expect(ball).toMatchObject({ batterRuns: 0, extras: 1, totalRuns: 1, extraType: 'NB', isLegal: false });
  });

  it('generates a wicket with explicit dismissal metadata', () => {
    const ball = buildDelivery(() => 0.1);
    expect(ball.wicket).toBe(true);
    expect(ball.wicketKind).toBe('bowled');
    expect(ball.dismissedPlayer).toBe('Batter');
  });
});

describe('prediction bucket scoring', () => {
  it.each([
    [0, '0-5'], [5, '0-5'], [6, '6-10'], [10, '6-10'], [11, '11+'], [30, '11+'],
  ] as const)('maps %i runs to bucket %s', (runs, expected) => {
    expect(bucketForRuns(runs)).toBe(expected);
  });

  it('awards 10 for the right bucket, 3 for adjacent, and 0 otherwise', () => {
    expect(scorePrediction('6-10', 8)).toBe(10);
    expect(scorePrediction('0-5', 8)).toBe(3);
    expect(scorePrediction('0-5', 16)).toBe(0);
  });
});

describe('replay/live event merge', () => {
  it('orders replay and events buffered during replay, dropping duplicate sequences', () => {
    const merged = mergeBallMessages(
      [{ type: 'ball', seq: 8 }, { type: 'ball', seq: 9 }],
      [{ type: 'ball', seq: 9 }, { type: 'ball', seq: 11 }, { type: 'ball', seq: 10 }],
      7,
    );
    expect(merged.map((ball) => ball.seq)).toEqual([8, 9, 10, 11]);
  });

  it('does not resend events at or before the reconnect cursor', () => {
    const merged = mergeBallMessages(
      [{ type: 'ball', seq: 4 }, { type: 'ball', seq: 5 }],
      [{ type: 'ball', seq: 6 }],
      5,
    );
    expect(merged.map((ball) => ball.seq)).toEqual([6]);
  });
});
