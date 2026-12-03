import * as Menu from "@radix-ui/react-dropdown-menu";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { NavLink, Outlet, useLocation, useMatch } from "react-router";
import { api, logout } from "./api";
import { Boundary, Icon, type IconName } from "./parts";

// tab: on a phone, the page sits in the bottom tab bar; the others are icons in the top bar
const NAV: { to: string; label: string; icon: IconName; tab: boolean }[] = [
  { to: "/", label: "Home", icon: "home", tab: true },
  { to: "/ask", label: "Ask", icon: "chat", tab: true },
  { to: "/ledger", label: "Ledger", icon: "ledger", tab: true },
  { to: "/analytics", label: "Analytics", icon: "chart", tab: false },
  { to: "/agents", label: "Agents", icon: "agents", tab: true },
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

/** Saves a theme in this browser and pins it (the account menu and Settings). */
export function saveTheme(theme: Theme) {
  localStorage.setItem(THEME_KEY, theme);
  applyTheme(theme);
}

export function Shell() {
  // the open cards: the badge on Home. On every page, so a page with no data of its own also
  // sends an owner with no session to /login.
  const cards = useQuery({ queryKey: ["pending"], queryFn: api.pending });
  const open = cards.data?.length ?? 0;
  const home = useMatch({ path: "/", end: true });     // Home is wide: its timeline spans the window
  const location = useLocation();   // a page that broke shows its message; another page draws again
  return (
    <div className="app">
      <aside className="side">
        <div className="brand">
          <span className="logo" aria-hidden="true">K</span>
          Ken
        </div>
        <nav className="nav" aria-label="Main">
          {NAV.map(({ to, label }) => (
            <NavLink key={to} to={to} end={to === "/"}>
              {label}
              {to === "/" && open > 0 && (
                <span className="badge" aria-label={`${open} open cards`}>
                  {open}
                </span>
              )}
            </NavLink>
          ))}
        </nav>
        <nav className="tops" aria-label="More">
          {NAV.filter((n) => !n.tab).map(({ to, label, icon }) => (
            <NavLink key={to} to={to} aria-label={label}><Icon name={icon} /></NavLink>
          ))}
        </nav>
        <AccountMenu />
      </aside>
      <nav className="tabs" aria-label="Pages">
        {NAV.filter((n) => n.tab).map(({ to, label, icon }) => (
          <NavLink key={to} to={to} end={to === "/"}>
            <Icon name={icon} />
            <span>{label}</span>
            {to === "/" && open > 0 && <span className="badge" aria-label={`${open} open cards`}>{open}</span>}
          </NavLink>
        ))}
      </nav>
      <main className={home ? "page wide" : "page"}>
        <Boundary key={location.pathname}><Outlet /></Boundary>
      </main>
    </div>
  );
}

function AccountMenu() {
  const [theme, setTheme] = useState<Theme>(storedTheme);
  const pick = (value: string) => {
    saveTheme(value as Theme);
    setTheme(value as Theme);
  };
  return (
    <Menu.Root onOpenChange={(o) => o && setTheme(storedTheme())}>
      <Menu.Trigger className="ghost">Account</Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className="menu" side="top" align="start" sideOffset={6}>
          <Menu.Label className="menu-label">Theme</Menu.Label>
          <Menu.RadioGroup value={theme} onValueChange={pick}>
            {(["system", "light", "dark"] as const).map((t) => (
              <Menu.RadioItem key={t} value={t} className="menu-item">
                {t[0]!.toUpperCase() + t.slice(1)}
              </Menu.RadioItem>
            ))}
          </Menu.RadioGroup>
          <Menu.Separator className="menu-sep" />
          <Menu.Item className="menu-item" onSelect={() => void logout().then(() => window.location.assign("/login"))}>
            Log out
          </Menu.Item>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}
