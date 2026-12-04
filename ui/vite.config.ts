/// <reference types="vitest/config" />
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// `npm run dev` sends the engine's paths to a local `ken-mcp --http`.
const engine = "http://127.0.0.1:8765";
const enginePaths = ["/mcp", "/logout", "/today", "/pending", "/tokens", "/secret-check", "/turns", "/threads"];

export default defineConfig({
  plugins: [react()],
  // the engine serves these files, and the Python wheel ships them (engine/pyproject.toml)
  build: { outDir: "../engine/src/ken/web", emptyOutDir: true },
  server: {
    proxy: {
      ...Object.fromEntries(enginePaths.map((path) => [path, engine])),
      // GET /login is the app's own page; only the POST goes to the engine
      "/login": { target: engine, bypass: (req) => (req.method === "GET" ? req.url : undefined) },
    },
  },
  test: { environment: "node" },
});
