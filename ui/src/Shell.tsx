import * as Menu from "@radix-ui/react-dropdown-menu";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { NavLink, Outlet, useMatch } from "react-router";
import { api, logout } from "./api";

const NAV = [
  { to: "/", label: "Home" },
  { to: "/ask", label: "Ask" },
  { to: "/ledger", label: "Ledger" },
  { to: "/analytics", label: "Analytics" },
  { to: "/agents", label: "Agents" },
  { to: "/settings", label: "Settings" },
];

type Theme = "system" | "light" | "dark";
const THEME_KEY = "ken-theme";

/** Pins the stored theme on <html>; "system" follows the device. */
export function applyTheme(theme = localStorage.getItem(THEME_KEY) as Theme | null) {
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
}

export function Shell() {
  // the open cards: the badge on Home. On every page, so a page with no data of its own also
  // sends an owner with no session to /login.
  const cards = useQuery({ queryKey: ["pending"], queryFn: api.pending });
  const open = cards.data?.length ?? 0;
  const home = useMatch({ path: "/", end: true });     // Home is wide: its timeline spans the window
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
        <AccountMenu />
      </aside>
      <main className={home ? "page wide" : "page"}>
        <Outlet />
      </main>
    </div>
  );
}

function AccountMenu() {
  const [theme, setTheme] = useState<Theme>((localStorage.getItem(THEME_KEY) as Theme | null) ?? "system");
  const pick = (value: string) => {
    const next = value as Theme;
    localStorage.setItem(THEME_KEY, next);
    applyTheme(next);
    setTheme(next);
  };
  return (
    <Menu.Root>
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
