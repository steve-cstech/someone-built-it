/** Replaces every occurrence of each non-empty secret with [REDACTED]. Secrets are matched literally. */
export function redactSecrets(text: string, secrets: string[]): string {
  // Longest first, so a secret that contains another is removed whole.
  const live = secrets.filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
  let out = text;
  for (const secret of live) out = out.split(secret).join('[REDACTED]');
  return out;
}

/** Every form a key could take in text that reaches an output: as is, percent-encoded, and JSON-escaped. */
export function secretForms(secrets: string[]): string[] {
  const forms = new Set<string>();
  for (const secret of secrets) {
    if (!secret) continue;
    forms.add(secret);
    forms.add(encodeURIComponent(secret));
    forms.add(JSON.stringify(secret).slice(1, -1));
  }
  return [...forms];
}

/**
 * A copy of plain data (objects, arrays, strings, numbers) with every secret form removed from every string value and
 * every object key. Run this on data BEFORE it is rendered: markdown escaping changes a key that contains `_` or `*`,
 * so redacting the rendered text would miss it.
 */
export function redactDeep<T>(value: T, secrets: string[]): T {
  const forms = secretForms(secrets);
  if (forms.length === 0) return value;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return redactSecrets(v, forms);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [redactSecrets(k, forms), walk(x)]));
    return v;
  };
  return walk(value) as T;
}
