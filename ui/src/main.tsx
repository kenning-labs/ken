import "@fontsource-variable/inter/opsz.css";   // weight + optical size axes: small text drawn for its size (rule 2)
import "@fontsource/silkscreen/latin-400.css";   // the brand's pixel face, for tags only
import "./tokens.css";
import "./app.css";
import { QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode, Suspense, lazy } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router";
import { Unauthorized } from "./api";
import { State, Toasts } from "./parts";
import { Shell, applyTheme, onQueryError } from "./Shell";
import { AgentPage, Agents } from "./pages/Agents";
import { Analytics } from "./pages/Analytics";
import { Ask } from "./pages/Ask";
import { Home } from "./pages/Home";
import { Ledger } from "./pages/Ledger";
import { Login } from "./pages/Login";
import { Placeholder } from "./pages/Placeholder";
import { PlugIn } from "./pages/PlugIn";
import { Settings } from "./pages/Settings";

// the Office and three.js load only when the Office opens
const Office = lazy(() => import("./pages/Office").then((m) => ({ default: m.Office })));

const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: onQueryError }),
  defaultOptions: {
    queries: { retry: (count, error) => !(error instanceof Unauthorized) && count < 2 },
  },
});

applyTheme();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route element={<Shell />}>
            <Route index element={<Home />} />
            <Route path="ask" element={<Ask />} />
            <Route path="ledger/*" element={<Ledger />} />
            <Route path="analytics" element={<Analytics />} />
            <Route path="agents" element={<Agents />} />
            <Route path="agents/new" element={<PlugIn />} />
            <Route path="agents/:name" element={<AgentPage />} />
            <Route path="office" element={<Suspense fallback={<State>Opening the office…</State>}><Office /></Suspense>} />
            <Route path="settings" element={<Settings />} />
            <Route path="*" element={<Placeholder title="Not found" />} />
          </Route>
        </Routes>
      </BrowserRouter>
      <Toasts />
    </QueryClientProvider>
  </StrictMode>,
);
