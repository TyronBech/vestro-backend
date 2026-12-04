const manilaMonth = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Manila',
  year: 'numeric',
  month: '2-digit',
});
const monthLabel = new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' });

export function getAnalyticsPeriod(date: Date) {
  const parts = manilaMonth.formatToParts(date);
  const year = parts.find(({ type }) => type === 'year')!.value;
  const month = parts.find(({ type }) => type === 'month')!.value;
  return `${year}-${month}`;
}

export function getAnalyticsMonths(asOf: Date) {
  const currentMonth = new Date(`${getAnalyticsPeriod(asOf)}-01T00:00:00Z`);
  return Array.from({ length: 6 }, (_, index) => {
    const date = new Date(Date.UTC(currentMonth.getUTCFullYear(), currentMonth.getUTCMonth() - 5 + index, 1));

    return {
      label: monthLabel.format(date),
      period: date.toISOString().slice(0, 7),
    };
  });
}
