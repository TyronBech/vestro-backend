import assert from 'node:assert/strict';
import { getAnalyticsMonths } from '../src/services/analytics-periods';

test('returns six consecutive months from month end across a year boundary', () => {
  const asOf = new Date(2026, 0, 31, 12);
  const months = getAnalyticsMonths(asOf);

  assert.deepEqual(months.map(({ period }) => period), [
    '2025-08', '2025-09', '2025-10', '2025-11', '2025-12', '2026-01',
  ]);
  assert.deepEqual(months[1], { label: 'Sep', year: 2025, monthIdx: 8, period: '2025-09' });
  assert.equal(asOf.getDate(), 31);
});

test('does not skip February when called on the last day of March', () => {
  const months = getAnalyticsMonths(new Date(2026, 2, 31, 12));
  assert.deepEqual(months.slice(-2).map(({ period }) => period), ['2026-02', '2026-03']);
});
