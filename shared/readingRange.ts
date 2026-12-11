export function selectIncrementalReadingRange(readingDates: string[], periodStart: string, periodEnd: string) {
  const dates = [...new Set(readingDates)].sort();
  const endDate = dates.filter((date) => date >= periodStart && date <= periodEnd).at(-1) ?? null;
  const startDate = endDate ? dates.filter((date) => date <= periodStart && date < endDate).at(-1) ?? null : null;
  return { startDate, endDate };
}
