/**
 * ==========================================================================
 * UNIPROMET - STANJE AUTOMATSKIH UPOZORENJA (jutro + novi u toku dana)
 *
 * Pravilo po kategoriji (kamere, snimači, WiFi, štampači):
 *  - Prvi uspešan prolaz u danu je JUTARNJI: javlja sve trenutno aktivne probleme.
 *  - Ostali prolazi u danu javljaju samo probleme koji nisu bili aktivni u prethodnom prolazu.
 *  - Problem koji u nekom prolazu nestane briše se iz stanja. Ako se vrati, smatra se novim.
 *
 * Upotreba:
 *   const plan = planAlertRun('cameras');
 *   const toReport = items.filter(i => plan.shouldReport(keyOf(i)));
 *   ... pošalji mejl ...
 *   plan.commit(items.map(keyOf));   // tek posle uspešnog slanja (ili kad nema šta da se šalje)
 * ==========================================================================
 */
import { getDb } from './sqlite';

export type AlertMode = 'morning' | 'intraday';

export interface AlertPlan {
  mode: AlertMode;
  /** Lokalni dan (YYYY-MM-DD) za koji važi plan */
  day: string;
  /** Da li problem sa ovim ključem treba javiti u ovom prolazu */
  shouldReport(key: string): boolean;
  /** Upisuje trenutno aktivne ključeve kao novo stanje (briše oporavljene, označava jutro odrađenim) */
  commit(currentKeys: Iterable<string>): void;
  /** Dodatak naslovu mejla */
  subjectSuffix: string;
}

/** Lokalni datum kao YYYY-MM-DD */
export function localDayKey(d: Date = new Date()): string {
  return d.toLocaleDateString('sv-SE');
}

export function planAlertRun(category: string, now: Date = new Date()): AlertPlan {
  const db = getDb();
  const day = localDayKey(now);

  const morningDone = !!db.prepare('SELECT 1 FROM alert_day WHERE category = ? AND day = ?').get(category, day);
  const mode: AlertMode = morningDone ? 'intraday' : 'morning';

  const previous = new Set(
    (db.prepare('SELECT key FROM alert_state WHERE category = ?').all(category) as { key: string }[]).map(r => r.key)
  );

  const deleteKey = db.prepare('DELETE FROM alert_state WHERE category = ? AND key = ?');
  const upsertKey = db.prepare(`
    INSERT INTO alert_state (category, key, first_seen, last_seen) VALUES (?, ?, ?, ?)
    ON CONFLICT(category, key) DO UPDATE SET last_seen = excluded.last_seen
  `);
  const markMorning = db.prepare('INSERT OR IGNORE INTO alert_day (category, day, morning_at) VALUES (?, ?, ?)');

  return {
    mode,
    day,
    subjectSuffix: mode === 'morning' ? ' · svi aktivni problemi' : ' · novi problemi',
    shouldReport: (key: string) => mode === 'morning' || !previous.has(key),
    commit: (currentKeys: Iterable<string>) => {
      const keys = new Set(currentKeys);
      const ts = new Date().toISOString();
      db.transaction(() => {
        for (const k of previous) {
          if (!keys.has(k)) deleteKey.run(category, k);
        }
        for (const k of keys) {
          upsertKey.run(category, k, ts, ts);
        }
        markMorning.run(category, day, ts);
      })();
    }
  };
}
