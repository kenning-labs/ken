// Questions to start Ask with, from the owner's own ledger: the open commitments and the world, two reads the
// app already makes. No model call. An empty ledger gets plain questions that fit any ledger.
import { useQuery } from "@tanstack/react-query";
import { type Commitment, api } from "../api";
import type { World } from "../ledger/data";
import { useWorld } from "../ledger/shared";

const ANY = ["What can you help me with?", "What is due this week?", "What changed today?"];

/** Up to 4 questions: what is late or due, the busiest person and project (world() puts them first), then
 *  what changed. */
export function hints(tasks: Commitment[] = [], world?: Partial<World>): string[] {
  const who = world?.people?.[0]?.name;
  const project = world?.projects?.[0]?.name;
  if (!tasks.length && !who && !project) return ANY;
  const late = tasks.some((t) => t.lane === "overdue");
  const soon = tasks.some((t) => t.lane === "today" || t.lane === "this week");
  const mine = [
    late ? "What's overdue?" : soon ? "What is due this week?" : "",
    who ? `Who is ${who}?` : "",
    project ? `Where is ${project} at?` : "",
  ];
  return [...new Set([...mine.filter(Boolean), "What changed today?", ...ANY])].slice(0, 4);
}

/** The questions for this ledger; null while its reads load. A read that fails leaves its part out. */
export function useHints(): string[] | null {
  const tasks = useQuery({ queryKey: ["tasks"], queryFn: () => api.tasks() });
  const world = useWorld();
  if (tasks.isPending || world.isPending) return null;
  return hints(tasks.data?.tasks, world.data);
}
