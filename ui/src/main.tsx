import "@fontsource-variable/inter/opsz.css";   // weight + optical size axes: small text drawn for its size (rule 2)
import "./tokens.css";
import "./app.css";
import { QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router";
import { Unauthorized } from "./api";
import { Toasts, toast } from "./parts";
import { Shell, applyTheme } from "./Shell";
import { AgentPage, Agents } from "./pages/Agents";
import { Analytics } from "./pages/Analytics";
import { Ask } from "./pages/Ask";
import { Home } from "./pages/Home";
import { Ledger } from "./pages/Ledger";
import { Login } from "./pages/Login";
import { Placeholder } from "./pages/Placeholder";
import { PlugIn } from "./pages/PlugIn";
import { Settings } from "./pages/Settings";

const queryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: (error) => {
      if (error instanceof Unauthorized) window.location.assign("/login");
      else toast(error.message);
    },
  }),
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
            <Route path="settings" element={<Settings />} />
            <Route path="*" element={<Placeholder title="Not found" />} />
          </Route>
        </Routes>
      </BrowserRouter>
      <Toasts />
    </QueryClientProvider>
  </StrictMode>,
);
