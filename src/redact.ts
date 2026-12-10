/** Replaces every occurrence of each non-empty secret with [REDACTED]. Secrets are matched literally. */
export function redactSecrets(text: string, secrets: string[]): string {
  // Longest first, so a secret that contains another is removed whole.
  const live = secrets.filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
  let out = text;
  for (const secret of live) out = out.split(secret).join('[REDACTED]');
  return out;
}
