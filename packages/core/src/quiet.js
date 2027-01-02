/**
 * Quiet mode: csm reads nothing from outside by itself (Jira, GitHub, the
 * staging sheet, deploys, the team chat) and only manages sessions.
 *
 * On by itself on the days of `settings.quiet.days`; the switch (csm-state
 * `quiet`: {on, at}) overrides that for a while:
 *  - switched on: until it is switched off, or until the next quiet days end
 *    (switched on on Friday evening, quiet Saturday and Sunday → Monday 00:00);
 *  - switched off on a quiet day: until midnight (a bit of work on Saturday
 *    does not make Sunday a working day).
 */

/** Local midnight, `n` days after the day of `ms`. */
function midnight(ms, n) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime();
}

/** When the quiet days that come after `ms` (or hold it) end; null = never. */
function quietEnds(days, ms) {
  for (let n = 1; n <= 14; n++) {
    const at = midnight(ms, n);
    const before = new Date(midnight(ms, n - 1)).getDay();
    if (days.includes(before) && !days.includes(new Date(at).getDay())) return at;
  }
  return null;
}

/**
 * @param {{ quiet?: { days: number[] } }} settings  days: 0 = Sunday … 6 = Saturday
 * @param {{ on: boolean, at: number }|null|undefined} sw  the switch as last used
 * @param {number} [now]
 * @returns {{ on: boolean, by: 'switch'|'days'|null, until: number|null }}
 *   until: when it changes by itself (on: null = until switched off;
 *   off: set only when it was switched off on a quiet day)
 */
export function quietState(settings, sw, now = Date.now()) {
  const days = (settings.quiet && settings.quiet.days) || [];
  const scheduled = days.includes(new Date(now).getDay());
  if (sw && typeof sw.on === 'boolean' && Number.isFinite(sw.at)) {
    const end = sw.on ? quietEnds(days, sw.at) : midnight(sw.at, 1);
    if (end === null || now < end) {
      if (sw.on) return { on: true, by: 'switch', until: end };
      if (scheduled) return { on: false, by: 'switch', until: end };
    }
  }
  return scheduled ? { on: true, by: 'days', until: quietEnds(days, now) } : { on: false, by: null, until: null };
}

/** What the switch is kept as: nothing when the days say the same already. */
export function quietSwitch(settings, on, now = Date.now()) {
  return quietState(settings, null, now).on === on ? null : { on, at: now };
}
