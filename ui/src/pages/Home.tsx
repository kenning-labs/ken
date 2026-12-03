import { useQuery } from "@tanstack/react-query";
import { api } from "../api";

export function Home() {
  const cards = useQuery({ queryKey: ["pending"], queryFn: api.pending });
  const today = useQuery({ queryKey: ["tasks", "today"], queryFn: () => api.tasks("today") });
  const due = today.data?.tasks.filter((t) => t.lane === "today") ?? [];

  return (
    <>
      <h1>Home</h1>
      <section className="card stat" aria-busy={cards.isPending}>
        <b>{cards.data?.length ?? "–"}</b>
        <span className="muted">{cards.data?.length === 1 ? "open card" : "open cards"}</span>
      </section>

      <h2>Today</h2>
      <section className="card" style={{ padding: 0 }} aria-busy={today.isPending}>
        {today.isPending ? (
          <p className="muted" style={{ padding: "10px 20px", margin: 0 }}>Loading…</p>
        ) : due.length === 0 ? (
          <p className="muted" style={{ padding: "10px 20px", margin: 0 }}>Nothing is due today.</p>
        ) : (
          <ul className="rows">
            {due.map((t) => (
              <li key={t.id}>
                {t.text}
                {t.project && <span className="muted"> · {t.project}</span>}
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
