// Local times, as the engine writes them: "2026-12-02T12:30", no zone (the engine's local clock).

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

const VISIT = "ken-last-visit";
let since: number | null = null;

/** When the owner last left Ken, read once per page load; the start of today on a first visit.
 *  The page writes the time each time it is hidden or closed. */
export function lastVisit(now = Date.now()): number {
  if (since === null) {
    const v = Number(localStorage.getItem(VISIT));
    since = v > 0 && v < now ? v : startOfDay(now);
    const leave = () => {
      if (document.visibilityState === "hidden") localStorage.setItem(VISIT, String(Date.now()));
    };
    document.addEventListener("visibilitychange", leave);
    window.addEventListener("pagehide", () => localStorage.setItem(VISIT, String(Date.now())));
  }
  return since;
}
