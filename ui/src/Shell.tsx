import * as Menu from "@radix-ui/react-dropdown-menu";
import { useQuery } from "@tanstack/react-query";
import { Fragment, useMemo, useState } from "react";
import { NavLink, Outlet, useLocation, useMatch } from "react-router";
import { Unauthorized, api, bar, hosted, logout, tokens } from "./api";
import { NextSteps, firstOpen } from "./NextSteps";
import { Boundary, Icon, type IconName, KenMark, Platforms, toast } from "./parts";
import { longDate } from "./time";

// tab: on a phone, the page sits in the bottom tab bar; the others are icons in the top bar.
// In the sidebar, Settings sits apart, at the foot.
const NAV: { to: string; label: string; icon: IconName; tab: boolean }[] = [
  { to: "/", label: "Home", icon: "home", tab: true },
  { to: "/ask", label: "Ask", icon: "chat", tab: true },
  { to: "/ledger", label: "Ledger", icon: "ledger", tab: true },
  { to: "/analytics", label: "Analytics", icon: "chart", tab: false },
  { to: "/agents", label: "Agents", icon: "agents", tab: true },
  { to: "/office", label: "Office", icon: "office", tab: false },
  { to: "/settings", label: "Settings", icon: "settings", tab: false },
];

export type Theme = "system" | "light" | "dark";
const THEME_KEY = "ken-theme";
/** The theme saved in this browser. */
export const storedTheme = () => (localStorage.getItem(THEME_KEY) as Theme | null) ?? "system";

/** Pins the stored theme on <html>; "system" follows the device. */
export function applyTheme(theme = localStorage.getItem(THEME_KEY) as Theme | null) {
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
}

/** Saves a theme in this browser and pins it (Settings). */
export function saveTheme(theme: Theme) {
  localStorage.setItem(THEME_KEY, theme);
  applyTheme(theme);
}

/** A full page load: no owner data stays in memory. An object, so a test can watch it. */
export const nav = { assign: (url: string) => window.location.assign(url) };

/** Every failed query: no session goes to /login, else a toast. The tokens list is quiet: on most pages it
 * only adds the faces' badges, and Agents shows its own error. */
export function onQueryError(error: Error, query: { queryKey: readonly unknown[] }) {
  if (error instanceof Unauthorized) nav.assign("/login");
  else if (query.queryKey[0] !== "tokens") toast(error.message);
}

export function Shell() {
  // the open cards: the badge on Home. On every page, so a page with no data of its own also
  // sends an owner with no session to /login.
  const cards = useQuery({ queryKey: ["pending"], queryFn: api.pending });
  const open = cards.data?.length ?? 0;
  const badge = open > 0 && (
    <>
      <span className="badge" aria-hidden="true">{open}</span>
      <span className="sr-only">{open} open cards</span>
    </>
  );
  // the agents' platforms: the badge on each agent's face, on every page. One query, shared with Agents.
  const agents = useQuery({ queryKey: ["tokens"], queryFn: tokens.list, staleTime: 60_000 });
  const platforms = useMemo(() => new Map((agents.data ?? []).map((p) => [p.id, p.platform])), [agents.data]);
  // a host's line on top (Ken Cloud: the free trial's days left): one GET on load. Its slot has a fixed height
  // from the first draw, so the page never moves when the line arrives.
  const barUrl = hosted("ken-bar-url");
  const line = useQuery({ queryKey: ["bar"], queryFn: () => bar(barUrl!), enabled: !!barUrl, staleTime: Infinity }).data;
  // wide pages: Home (its timeline spans the window) and the Ledger (its board, its tables, an entry and its facts)
  const home = useMatch({ path: "/", end: true });
  const kind = useMatch("/ledger/*");
  const location = useLocation();   // a page that broke shows its message; another page draws again
  const [steps, setSteps] = useState(firstOpen);
  const [loaded] = useState(Date.now);   // the head's date: the day this page was loaded
  return (
    <div className="app">
      <aside className="side">
        <AccountMenu onSteps={() => setSteps(true)} />
        <nav className="tops" aria-label="More">
          {NAV.filter((n) => !n.tab).map(({ to, label, icon }) => (
            <NavLink key={to} to={to} aria-label={label}><Icon name={icon} /></NavLink>
          ))}
        </nav>
        <nav className="nav" aria-label="Main">
          {NAV.map(({ to, label, icon }) => (
            <Fragment key={to}>
              {to === "/settings" && <span className="sp" />}
              <NavLink to={to} end={to === "/"}>
                <Icon name={icon} />
                {label}
                {to === "/" && badge}
              </NavLink>
            </Fragment>
          ))}
        </nav>
      </aside>
      <nav className="tabs" aria-label="Pages">
        {NAV.filter((n) => n.tab).map(({ to, label, icon }) => (
          <NavLink key={to} to={to} end={to === "/"}>
            <Icon name={icon} />
            <span>{label}</span>
            {to === "/" && badge}
          </NavLink>
        ))}
      </nav>
      <main className={home || kind ? "page wide" : "page"}>
        {barUrl && (
          <p className="bar">
            {line?.text}
            {line?.text && line.url && line.link && <> · <a href={line.url}>{line.link}</a></>}
          </p>
        )}
        <header className="head"><p className="date">{longDate(loaded)}</p></header>
        <Platforms value={platforms}>
          <Boundary key={location.pathname}><Outlet /></Boundary>
        </Platforms>
      </main>
      <NextSteps open={steps} onOpenChange={setSteps} />
    </div>
  );
}

/** The account: the Ken mark and the ledger, as v10 draws it. Its menu holds Next steps, Log out, and on a host
 * that gives one (Ken Cloud), a link to its account and billing page. The theme is in Settings. */
function AccountMenu({ onSteps }: { onSteps: () => void }) {
  const account = hosted("ken-account-url");
  return (
    <Menu.Root>
      <Menu.Trigger className="ws">
        <span className="logo"><KenMark /></span>
        <span className="x"><b>Ken</b><small>Your ledger</small></span>
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className="menu" side="bottom" align="start" sideOffset={6}>
          <Menu.Label className="menu-label">Signed in with the owner's token</Menu.Label>
          <Menu.Item className="menu-item" onSelect={onSteps}>Next steps</Menu.Item>
          {account && (
            <Menu.Item className="menu-item" asChild>
              <a href={account}>Account and billing</a>
            </Menu.Item>
          )}
          <Menu.Item className="menu-item" onSelect={() => void logout().then(
            () => nav.assign("/login"),
            () => toast("Log out did not work. Try again."),
          )}>
            Log out
          </Menu.Item>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
