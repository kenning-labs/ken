import { type FormEvent, useState } from "react";
import { login } from "../api";

/** The owner's login on a self-hosted engine: the owner's token, once; the engine sets a session cookie. */
export function Login() {
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      await login(token.trim());
      window.location.assign("/");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return (
    <main className="login">
      <form className="card" onSubmit={submit}>
        <h1 style={{ margin: 0 }}>Log in to Ken</h1>
        <label htmlFor="token" className="muted">
          The owner's token (<code>http.token</code> in config.yaml)
        </label>
        <input
          id="token"
          className="field"
          type="password"
          autoComplete="current-password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          required
        />
        {error && <p role="alert" style={{ color: "var(--alarm)", margin: 0 }}>{error}</p>}
        <button className="button" type="submit" disabled={busy || !token.trim()}>
          Log in
        </button>
      </form>
    </main>
  );
}
