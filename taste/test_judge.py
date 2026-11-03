"""Check the regression gate's thresholds, case selection, and commit boundary."""

import hashlib
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import call, patch

import judge


class ComparisonTests(unittest.TestCase):
    def compare(self, old, new, kind="target", fresh=False):
        case = {"id": "case", "kind": kind}
        rows = [{"case": "case", "side": side, "sample": sample, "pass": passed}
                for side, values in (("old", old), ("new", new))
                for sample, passed in enumerate(values)]
        return judge.compare_cases([case], rows, {"case"} if fresh else set(), len(old))

    def test_even_tie_is_failure_and_controls_can_veto(self):
        result = self.compare([True] * 4, [True, True, False, False], kind="control")
        self.assertEqual(result["regressions"], ["case"])
        self.assertFalse(result["accepted"])

    def test_minor_variation_is_not_a_failed_case(self):
        self.assertTrue(self.compare([True] * 3, [True, True, False])["accepted"])

    def test_new_case_must_demonstrate_improvement(self):
        self.assertFalse(self.compare([True] * 3, [True] * 3, fresh=True)["accepted"])
        self.assertTrue(self.compare([False, False, True], [True, True, False], fresh=True)["accepted"])

    def test_target_regression_is_rejected(self):
        self.assertFalse(self.compare([True] * 3, [False, False, True])["accepted"])

    def test_missing_grades_cannot_pass(self):
        with self.assertRaises(ValueError):
            judge.compare_cases([{"id": "case", "kind": "target"}], [], set(), 3)


class SelectionTests(unittest.TestCase):
    def test_revision_selects_ancestor_cases_and_all_controls_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            (repo / "state").mkdir()
            (repo / "inbox/host").mkdir(parents=True)
            decisions = [
                {"action": "revise", "rule": "middle", "replaces": "ancestor", "evidence": ["old"]},
                {"action": "revise", "rule": "new", "replaces": "middle", "evidence": ["reply"]},
            ]
            (repo / "decisions.jsonl").write_text("".join(json.dumps(d) + "\n" for d in decisions))
            (repo / "inbox/host/month.jsonl").write_text(json.dumps({"id": "reply", "agent": "Bad answer"}) + "\n")
            key = hashlib.sha256(json.dumps(["new", ["reply"]]).encode()).hexdigest()[:16]
            cases = [
                {"id": "ancestor", "group": "earlier", "kind": "target", "rules": ["ancestor"],
                 "qualified": {"model": "model", "run": "earlier-run"}},
                {"id": "unproven-ancestor", "group": "unproven", "kind": "target", "rules": ["ancestor"]},
                {"id": "latest", "group": key, "kind": "target", "rules": ["new"]},
                {"id": "control", "group": "other", "kind": "control", "rules": ["unrelated"]},
                {"id": "unrelated", "group": "other", "kind": "target", "rules": ["unrelated"]},
            ]
            (repo / "state/eval-cases.jsonl").write_text("".join(json.dumps(c) + "\n" for c in cases))
            selected = judge.touched_decisions(repo, "- middle\n", "- new\n")
            with patch.object(judge, "model_reply", side_effect=AssertionError("Should reuse frozen cases")):
                actual, fresh = judge.eval_cases(repo, selected, "model", repo)
            self.assertEqual({case["id"] for case in actual}, {"ancestor", "latest", "control"})
            self.assertFalse(fresh)
            with self.assertRaises(ValueError):
                judge.touched_decisions(repo, "- middle\n", "- undocumented\n")


class ModelReplyTests(unittest.TestCase):
    def test_zero_exit_status_does_not_hide_a_provider_error(self):
        event = {"type": "message_end", "message": {"role": "assistant", "stopReason": "error", "content": []}}
        response = subprocess.CompletedProcess(["pi"], 0, stdout=json.dumps(event) + "\n", stderr="")
        with tempfile.TemporaryDirectory() as tmp, patch.object(judge.subprocess, "run", return_value=response):
            out = Path(tmp) / "response.jsonl"
            with self.assertRaises(ValueError):
                judge.model_reply("model", "system", "prompt", out)
            self.assertTrue(out.exists())


class CommitBoundaryTests(unittest.TestCase):
    def exercise(self, accepted, error=None, unproven=False):
        with tempfile.TemporaryDirectory() as tmp:
            repos = [Path(tmp) / name for name in ("public", "private")]
            public, private = repos
            (public / judge.AGENTS_MD).parent.mkdir(parents=True)
            (public / judge.AGENTS_MD).write_text("- Keep existing behavior.\n")
            (private / "state").mkdir(parents=True)
            (private / "state/judged.txt").touch()
            prior = json.dumps({"action": "watch", "rule": "Earlier preference", "reason": "Earlier evidence"}) + "\n"
            (private / "decisions.jsonl").write_text(prior)
            (private / "state/eval-cases.jsonl").write_text("frozen case data\n")
            batch = [{"id": "reply", "ts": "2026-01-01"}]
            following = [{"id": "following", "ts": "2026-01-02"}]
            (private / "inbox/host").mkdir(parents=True)
            (private / "inbox/host/month.jsonl").write_text("".join(json.dumps(e) + "\n" for e in batch + following))
            for repo in repos:
                judge.git(repo, "init", "--quiet")
                judge.git(repo, "config", "user.name", "Test")
                judge.git(repo, "config", "user.email", "test@example.com")
                judge.git(repo, "add", ".")
                judge.git(repo, "commit", "--quiet", "-m", "Fixture")
            original_heads = [judge.git(repo, "rev-parse", "HEAD") for repo in repos]
            run = subprocess.run
            proposals = 0

            def propose(args, **kwargs):
                nonlocal proposals
                if args[0] == "pi":
                    proposals += 1
                    if proposals == 1:
                        (public / judge.AGENTS_MD).write_text("- Preserve unrelated behavior.\n")
                    entry = {"action": "revise" if proposals == 1 else "watch",
                             "rule": "Preserve unrelated behavior.", "replaces": "Keep existing behavior.",
                             "reason": "A correction", "evidence": ["reply"]}
                    with (private / "decisions.jsonl").open("a") as file:
                        file.write(json.dumps(entry) + "\n")
                    return subprocess.CompletedProcess(args, 0)
                return run(args, **kwargs)

            summary = {"accepted": accepted, "out": tmp,
                       "regressions": ["case"] if not accepted and not unproven else [],
                       "unproven": ["case"] if unproven else []}
            with patch.object(judge.subprocess, "run", side_effect=propose), \
                    patch.object(judge, "regression_check", return_value=summary, side_effect=error) as check, \
                    patch.object(judge, "push") as push:
                if accepted:
                    judge.judge(private, public, batch, "model")
                    self.assertEqual(push.call_args_list, [call(public, rebase=False), call(private)])
                    self.assertEqual((private / "state/judged.txt").read_text(), "reply\n")
                    self.assertNotEqual(judge.git(public, "rev-parse", "HEAD"), original_heads[0])
                elif error:
                    with self.assertRaises(type(error)):
                        judge.judge(private, public, batch, "model")
                    push.assert_not_called()
                    self.assertEqual([judge.git(repo, "rev-parse", "HEAD") for repo in repos], original_heads)
                    self.assertEqual((public / judge.AGENTS_MD).read_text(), "- Keep existing behavior.\n")
                    self.assertEqual((private / "decisions.jsonl").read_text(), prior)
                    self.assertEqual((private / "state/judged.txt").read_text(), "")
                else:
                    judge.judge(private, public, batch, "model")
                    self.assertEqual(judge.git(public, "rev-parse", "HEAD"), original_heads[0])
                    self.assertNotEqual(judge.git(private, "rev-parse", "HEAD"), original_heads[1])
                    self.assertEqual((public / judge.AGENTS_MD).read_text(), "- Keep existing behavior.\n")
                    decisions = (private / "decisions.jsonl").read_text()
                    self.assertTrue(decisions.startswith(prior))
                    held = json.loads(decisions.splitlines()[-1])
                    self.assertEqual(held["action"], "watch")
                    self.assertEqual(held["evaluation"], {"outcome": "held", "proposed_action": "revise", "run": tmp})
                    self.assertIn("improvement was not demonstrated" if unproven else "behavior regressed", held["reason"])
                    self.assertEqual((private / "state/judged.txt").read_text(), "reply\n")
                    self.assertEqual(judge.pending_batches(private, 120000), [following])
                    judge.judge(private, public, following, "model")
                    self.assertEqual(push.call_args_list, [call(private), call(private)])
                    self.assertEqual(judge.pending_batches(private, 120000), [])
                    self.assertEqual((private / "state/judged.txt").read_text(), "reply\nfollowing\n")
                self.assertEqual((private / "state/eval-cases.jsonl").read_text(), "frozen case data\n")
                check.assert_called_once()

    def test_regression_is_held_without_blocking_the_following_batch(self):
        self.exercise(False)

    def test_unproven_proposal_is_held_without_blocking_the_following_batch(self):
        self.exercise(False, unproven=True)

    def test_acceptance_reaches_commits_only_after_the_check(self):
        self.exercise(True)

    def test_unexpected_eval_error_restores_edits_and_propagates(self):
        self.exercise(False, error=RuntimeError("Eval failed"))


if __name__ == "__main__":
    unittest.main()
