export function escapeCsvCell(value: unknown): string {
  const raw = String(value ?? '').replace(/\r?\n|\r/g, ' ').trim();
  const safe = /^[=+\-@]/.test(raw) ? `'${raw}` : raw;
  return /[",]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
