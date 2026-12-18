'use strict';
// Timezone helpers (no dependencies). All instants are stored as UTC ISO strings.

function isValidTz(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

function parts(tz, ms) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  return Object.fromEntries(f.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
}

function offsetMs(tz, ms) {
  const p = parts(tz, ms);
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

function localDate(tz, ms) {
  const p = parts(tz, ms);
  return `${p.year}-${p.month}-${p.day}`;
}

// [start, end) of local calendar day as UTC ISO strings.
function localDayRange(tz, dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) throw new Error('bad date');
  const [y, m, d] = dateStr.split('-').map(Number);
  const edge = (day) => {
    const guess = Date.UTC(y, m - 1, day);
    const first = guess - offsetMs(tz, guess);
    return guess - offsetMs(tz, first);
  };
  return { start: new Date(edge(d)).toISOString(), end: new Date(edge(d + 1)).toISOString() };
}

module.exports = { isValidTz, localDate, localDayRange };
