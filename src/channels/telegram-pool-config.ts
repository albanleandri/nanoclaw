/** Resolve send-only pool bots in stable index order. Numbered entries replace the legacy list. */
export function resolveTelegramPoolTokens(legacy: string | undefined, numbered: Record<string, string>): string[] {
  const entries = Object.entries(numbered)
    .filter(([key, value]) => /^TELEGRAM_BOT_POOL_[1-9]\d*_TOKEN$/.test(key) && value.trim())
    .sort(
      ([a], [b]) =>
        Number(a.slice('TELEGRAM_BOT_POOL_'.length, -'_TOKEN'.length)) -
        Number(b.slice('TELEGRAM_BOT_POOL_'.length, -'_TOKEN'.length)),
    );
  if (entries.length > 0) return entries.map(([, value]) => value.trim());
  return (legacy || '')
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean);
}
