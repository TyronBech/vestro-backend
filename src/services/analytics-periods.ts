const monthLabel = new Intl.DateTimeFormat('en-US', { month: 'short' });

export function getAnalyticsMonths(asOf: Date) {
  return Array.from({ length: 6 }, (_, index) => {
    const date = new Date(asOf.getFullYear(), asOf.getMonth() - 5 + index, 1);
    const year = date.getFullYear();
    const monthIdx = date.getMonth();

    return {
      label: monthLabel.format(date),
      year,
      monthIdx,
      period: `${year}-${String(monthIdx + 1).padStart(2, '0')}`,
    };
  });
}
