"""The gated evals: the context suite runs for real (deterministic); the reconcile and the durable
runners are exercised with a scripted assistant and a scripted judge, so CI needs no model key."""
import asyncio
import json

from ken import evals


def test_context_eval_runs_the_repo_cases_above_threshold(capsys):
    score = asyncio.run(evals.run_context())
    out = capsys.readouterr().out
    assert "context:" in out and score >= evals.THRESHOLD, out


def test_context_eval_catches_a_wrong_expectation(tmp_path):
    cases = tmp_path / "c.jsonl"
    cases.write_text(json.dumps({"id": "x", "seed": {"tasks": ["call Robert"], "beliefs": {"people": {"robert": "PM"}}},
                                 "task": "call Robert", "expect": {"related_exclude": ["robert"]}}) + "\n")
    assert asyncio.run(evals.run_context(cases, verbose=False)) == 0.0


class _Scripted:
    """An LLM that runs a fixed tool script per case, keyed on a word in the report."""
    def __init__(self, script): self.script = script
    async def complete(self, system, messages, *, tools=None):
        specs = {t.name: t for t in (tools or [])}
        text = messages[-1]["content"]
        for key, calls in self.script.items():
            if key in text:
                for name, args in calls:
                    await specs[name].fn(**args)
                return "ok"
        return "nothing to do"


def test_reconcile_runner_scores_scripted_outcomes(tmp_path, capsys):
    cases = tmp_path / "r.jsonl"
    cases.write_text("\n".join([
        json.dumps({"id": "done", "seed": {"tasks": ["ship it"]}, "task": "ship it", "report": "Shipped it, mark done.",
                    "expect": {"must": {"complete_task": "completed"}, "cards": 0}}),
        json.dumps({"id": "must-not", "seed": {"tasks": ["ship it"]}, "task": "ship it", "report": "Started it.",
                    "expect": {"must": {"log_event": "event"}, "must_not": ["complete_task"]}}),
        json.dumps({"id": "agent-card", "source": "codex", "channel": "agent", "seed": {},
                    "report": "Add a task: review PR 12.", "expect": {"must": {"add_task": "pending"}, "cards": 1}}),
    ]) + "\n")
    script = {"mark done": [("complete_task", {"task": "ship it"})],
              "Started": [("log_event", {"text": "started it"}), ("complete_task", {"task": "ship it"})],
              "review PR": [("add_task", {"text": "review PR 12"})]}
    score = asyncio.run(evals.run_reconcile(cases, llm=_Scripted(script)))
    out = capsys.readouterr().out
    assert "ok   done" in out and "FAIL must-not" in out and "ok   agent-card" in out, out
    assert abs(score - 2 / 3) < 1e-9


def test_durable_runner_scores_a_scripted_judge(capsys):
    """The repo's cases load, and a judge that answers as each case expects scores 100%; a judge that keeps
    every note fails each volatile case, and one that gives no answer refuses nothing."""
    from ken.consent.judge import Decision, Verdict
    cases = {c["note"]: c for c in evals.load_cases(evals.CASES_DIR / "durable.jsonl")}
    assert len(cases) >= 20 and abs(sum(c["durable"] for c in cases.values()) - len(cases) / 2) <= 2

    async def right(proposal, *, message, existing):
        assert proposal.durable and proposal.intent.startswith("structured:") and not existing
        return Decision(Verdict.KEEP, durable=0.95 if cases[proposal.content]["durable"] else 0.03)

    async def keeps_all(proposal, *, message, existing):
        return Decision(Verdict.KEEP)                   # no answer: nothing is refused

    assert asyncio.run(evals.run_durable(judge=right)) == 1.0
    out = capsys.readouterr().out
    assert "durable notes refused: 0; volatile notes kept: 0" in out
    assert "lowest answer for a durable note: 0.95; highest for a volatile note: 0.03; the threshold" in out
    volatile = sum(not c["durable"] for c in cases.values())
    assert asyncio.run(evals.run_durable(judge=keeps_all)) == (len(cases) - volatile) / len(cases)
    out = capsys.readouterr().out
    assert f"durable notes refused: 0; volatile notes kept: {volatile}" in out and "a volatile note was kept (no answer)" in out
