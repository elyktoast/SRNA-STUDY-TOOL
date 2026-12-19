import unittest
from datetime import datetime, timedelta

from batch_report_v2 import report, task_type

T0 = datetime(2026, 12, 8, 6, 0)


def row(status, level="application", solved=False, audit="pass", rules=(), minutes=0, task=None, counted=None):
    eq = {"audit": {"status": audit, "reasoning_level": level}, "weak_solver": {"answered_correctly": solved},
          **({"counted_as": counted} if counted else {})}
    screening = {"stages": {"editorial_quality": {**eq, "issues": [{"rule_id": r} for r in rules]}},
                 **({"question_task": task} if task else {})}
    return (status, {}, screening, T0 + timedelta(minutes=minutes))


class ReportTests(unittest.TestCase):
    def test_done_when_measures(self):
        rows = [row("approved_for_bank", "recall", minutes=0, task="test one specific fact from the excerpts"),
                row("approved_for_bank", solved=True, minutes=10, task="identify the problem a brief case describes"),
                row("approved_for_bank", minutes=20, counted="recall"),
                row("needs_revision", rules=("R-2.4", "R-1.4"), minutes=30),
                row("needs_revision", rules=("R-2.4",), minutes=40)]
        r = report(rows)
        self.assertEqual((r["drafts"], r["accepted"], r["acceptance_rate"]), (5, 3, 0.6))
        self.assertEqual(r["recall_share"], 0.667)
        self.assertEqual(r["weak_solver_rate_on_application"], 1.0)
        self.assertEqual(r["auditor_pass_rate"], 1.0)
        self.assertEqual(r["holds_by_rule"], {"R-2.4": 2, "R-1.4": 1})
        self.assertEqual(r["question_types"], {"not recorded": 1, "recall": 1, "two-step": 1})
        self.assertEqual(r["minutes_per_accepted"], 13.3)

    def test_task_type_names(self):
        self.assertEqual(task_type("ask for the FIRST or BEST action among four"), "FIRST or BEST action")


if __name__ == "__main__":
    unittest.main()
