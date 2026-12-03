import "@fontsource-variable/inter";
import "./tokens.css";
import "./app.css";
import { QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router";
import { Toaster, toast } from "sonner";
import { Unauthorized } from "./api";
import { Shell, applyTheme } from "./Shell";
import { Home } from "./pages/Home";
import { Login } from "./pages/Login";
import { Placeholder } from "./pages/Placeholder";

const queryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: (error) => {
      if (error instanceof Unauthorized) window.location.assign("/login");
      else toast.error(error.message);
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
            <Route path="ask" element={<Placeholder title="Ask" />} />
            <Route path="ledger/*" element={<Placeholder title="Ledger" />} />
            <Route path="analytics" element={<Placeholder title="Analytics" />} />
            <Route path="agents/*" element={<Placeholder title="Agents" />} />
            <Route path="settings/*" element={<Placeholder title="Settings" />} />
            <Route path="*" element={<Placeholder title="Not found" />} />
          </Route>
        </Routes>
      </BrowserRouter>
      <Toaster position="bottom-right" />
    </QueryClientProvider>
  </StrictMode>,
);
