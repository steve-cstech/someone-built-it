import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Config } from './config.js';

function list(names: string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * Says where the idea text goes, the first time the tool runs, and creates the marker so it is not said again.
 * `recipients` names every service that receives the idea or a search made from it. If the marker cannot be
 * written the notice is simply shown again next time.
 */
export function showPrivacyNoticeOnce(cfg: Pick<Config, 'firstRunMarker'>, write: (s: string) => void, recipients: string[]): void {
  if (existsSync(cfg.firstRunMarker)) return;
  write(`Your idea text is sent to ${list(recipients)} and to nobody else.\n`);
  try {
    mkdirSync(dirname(cfg.firstRunMarker), { recursive: true });
    writeFileSync(cfg.firstRunMarker, `${new Date().toISOString()}\n`);
  } catch {
    // Showing the notice again is better than failing a run over a marker file.
  }
}
