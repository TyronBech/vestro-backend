import assert from 'node:assert/strict';
import { getAnalyticsMonths, getAnalyticsPeriod } from '../src/services/analytics-periods';

test('returns six consecutive months from month end across a year boundary', () => {
  const asOf = new Date('2026-01-31T04:00:00.000Z');
  const months = getAnalyticsMonths(asOf);

  assert.deepEqual(months.map(({ period }) => period), [
    '2025-08', '2025-09', '2025-10', '2025-11', '2025-12', '2026-01',
  ]);
  assert.deepEqual(months[1], { label: 'Sep', period: '2025-09' });
  assert.equal(asOf.toISOString(), '2026-01-31T04:00:00.000Z');
});

test('does not skip February when called on the last day of March', () => {
  const months = getAnalyticsMonths(new Date('2026-03-31T04:00:00.000Z'));
  assert.deepEqual(months.slice(-2).map(({ period }) => period), ['2026-02', '2026-03']);
});

test('advances the displayed range at midnight in Manila', () => {
  const beforeMidnight = new Date('2025-12-31T15:59:59.999Z');
  const atMidnight = new Date('2025-12-31T16:00:00.000Z');

  assert.equal(getAnalyticsMonths(beforeMidnight).at(-1)?.period, '2025-12');
  assert.equal(getAnalyticsMonths(atMidnight).at(-1)?.period, '2026-01');
});

test('groups a timestamp into the month in Manila', () => {
  assert.equal(getAnalyticsPeriod(new Date('2025-12-31T15:59:59.999Z')), '2025-12');
  assert.equal(getAnalyticsPeriod(new Date('2025-12-31T16:00:00.000Z')), '2026-01');
  assert.equal(getAnalyticsPeriod(new Date('2026-05-31T16:30:00.000Z')), '2026-06');
});
