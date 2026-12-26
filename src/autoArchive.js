// Lists that archive themselves on a date (lists.archive_on, YYYY-MM-DD in TZ): from the start of
// that day the guest link stops working, exactly as if an admin had ticked "Archived".
import { lists } from './db.js';
import { today, validDate } from './giving.js';

/**
 * The "archive on" field of a list form: { date } to store (null: no date; undefined: the form
 * doesn't have the field, keep the current one) or { error }. Only future days: a past one would
 * archive the list right away, and a form opened before the list archived itself would reopen it.
 */
export function archiveDate(value) {
  if (value === undefined) return { date: undefined };
  const date = String(value).trim();
  if (!date) return { date: null };
  return validDate(date) && date > today() ? { date } : { date, error: 'admin.archiveOnBad' };
}

/** Archive every list whose day has come. Returns how many. */
export function runAutoArchive(on = today()) {
  const n = lists.archiveDue(on);
  if (n) console.log(`auto-archive: ${n} list(s) archived on ${on}`);
  return n;
}

/** Once now (days that passed while Giftly was off), then every minute. */
export function startAutoArchive() {
  const tick = () => {
    try { runAutoArchive(); } catch (err) { console.warn(`auto-archive: ${err.message}`); }
  };
  tick();
  setInterval(tick, 60_000).unref();
}
