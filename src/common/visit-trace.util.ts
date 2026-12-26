import * as fs from 'fs';
import * as path from 'path';

// Dedicated, verbose, per-day trace log for the trip-recording (createVisit) flow —
// separate from the normal Nest logger — so we can see exactly what happened
// (timing of every step, real errors) the next time a sales rep hits
// "ไม่สามารถเชื่อมต่อ server ได้", instead of guessing.
const LOG_ROOT = path.join(process.cwd(), 'logs');

function todayFileName(dir: string): string {
  // Bangkok-local date, since that's the timezone the team and the daily logs use.
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date());
  return path.join(dir, `${day}.log`);
}

/** Append one JSON line to logs/<folder>/YYYY-MM-DD.log. Never throws. */
export function appendDailyLog(folder: string, event: string, data: Record<string, unknown> = {}): void {
  try {
    const dir = path.join(LOG_ROOT, folder);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      event,
      ...data,
    });
    fs.appendFileSync(todayFileName(dir), line + '\n');
  } catch {
    // Logging must never be the reason a request fails.
  }
}

export function genRequestId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function visitTrace(event: string, data: Record<string, unknown> = {}): void {
  appendDailyLog('visit', event, data);
}
