// Local times, as the engine writes them: "2026-12-02T12:30", no zone (the engine's local clock).
// ponytail: the browser's zone is taken as the engine's zone. A browser in another zone shifts every
// time by the difference; send the engine's offset with each read when an owner works across zones.

export const MIN = 60_000;
export const DAY = 86_400_000;

const two = (n: number) => String(n).padStart(2, "0");
const long = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long" });
const short = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short" });
const dayMonth = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });

/** An engine time to ms. A date alone is local midnight. */
export const parseLocal = (s: string) => new Date(s.length === 10 ? `${s}T00:00` : s).getTime();

export function isoLocal(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
}

export const dayKey = (ms: number) => isoLocal(ms).slice(0, 10);
export const hm = (ms: number) => isoLocal(ms).slice(11);

export function startOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** "Wednesday 2 December" */
export const longDate = (ms: number) => long.format(ms);
/** "Today", or "Tue 1 Dec" */
export const dayLabel = (ms: number, now: number) => (dayKey(ms) === dayKey(now) ? "Today" : short.format(ms));
/** A deadline that is a date alone ("2026-12-04"): due all that day, with no time. */
export const dateOnly = (s: string) => s.length === 10;
/** "1 Dec" */
export const shortDate = (ms: number) => dayMonth.format(ms);

/** When you left: "23:40 yesterday", "09:10", or "1 Dec 23:40". */
export function sinceLabel(ms: number, now: number): string {
  const days = Math.round((startOfDay(now) - startOfDay(ms)) / DAY);
  return days === 0 ? hm(ms) : days === 1 ? `${hm(ms)} yesterday` : `${shortDate(ms)} ${hm(ms)}`;
}

/** A quiet stretch: "4½h", or "2d" from a day on. */
export function dur(ms: number): string {
  if (ms >= DAY) return `${Math.round(ms / DAY)}d`;
  const h = Math.round(ms / (30 * MIN)) / 2;
  return `${Math.floor(h)}${h % 1 ? "½" : ""}h`;
}

export const VISIT = "ken-last-visit";   // Next steps reads it too: a browser that has it is not new
let since: number | null = null;
let seen: number | null = null; // the time of the snapshot this visit showed: the next visit starts there

/** When the owner last left Ken, read once per page load; the start of today on a first visit. */
export function lastVisit(now = Date.now()): number {
  if (since === null) {
    const v = Number(localStorage.getItem(VISIT));
    since = v > 0 && v < now ? v : startOfDay(now);
    const leave = () => seen !== null && localStorage.setItem(VISIT, String(seen));
    document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && leave());
    window.addEventListener("pagehide", leave);
  }
  return since;
}

/** The page showed what changed up to `ms` (when it asked): a page hidden or closed after this saves
 *  it as the last visit, so the next visit starts there and skips no change. */
export function markSeen(ms: number) {
  seen = Math.max(seen ?? 0, ms);
}

/** Monday 00:00 of the week `ms` falls in. */
export function weekStart(ms: number): number {
  const d = new Date(startOfDay(ms));
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

/** How long ago: "just now", "4 min ago", "6 h ago", "yesterday", or "1 Dec". */
export function ago(ms: number, now: number): string {
  const m = Math.round((now - ms) / MIN);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (dayKey(ms) === dayKey(now)) return `${Math.round(m / 60)} h ago`;
  return Math.round((startOfDay(now) - startOfDay(ms)) / DAY) === 1 ? "yesterday" : shortDate(ms);
}
