import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Config } from './config.js';

function list(names: string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** The recipients a marker records: every line after its first (the timestamp). A missing or older marker records none. */
function recorded(marker: string): string[] | undefined {
  try {
    return readFileSync(marker, 'utf8').split('\n').slice(1).map((l) => l.trim()).filter(Boolean);
  } catch {
    return undefined;
  }
}

/**
 * Says where the idea text goes, the first time the tool runs, and records the recipients in a marker so the same
 * list is not said again. A run that sends the idea somewhere new (GitHub at `--depth full`) gets the notice again,
 * naming everyone. `recipients` names every service that receives the idea or a search made from it. If the marker
 * cannot be written the notice is simply shown again next time.
 */
export function showPrivacyNoticeOnce(cfg: Pick<Config, 'firstRunMarker'>, write: (s: string) => void, recipients: string[]): void {
  const known = recorded(cfg.firstRunMarker) ?? [];
  if (recipients.every((r) => known.includes(r))) return;
  write(`Your idea text is sent to ${list(recipients)} and to nobody else.\n`);
  try {
    mkdirSync(dirname(cfg.firstRunMarker), { recursive: true });
    const all = [...known, ...recipients.filter((r) => !known.includes(r))];
    writeFileSync(cfg.firstRunMarker, `${new Date().toISOString()}\n${all.join('\n')}\n`);
  } catch {
    // Showing the notice again is better than failing a run over a marker file.
  }
}
