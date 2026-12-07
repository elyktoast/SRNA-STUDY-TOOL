import unittest

from item_review_confirmation_v2 import confirm_editorial, confirm_explanation

FLAG_A = {"rule_id": "R-2.1", "field": "rationale.trap", "message": "a"}
FLAG_B = {"rule_id": "R-2.1", "field": "distractor_evidence.B", "message": "b"}


class ExplanationConfirmationTests(unittest.TestCase):
    def test_only_repeated_flags_hold_and_support_is_carried(self):
        first = {"status": "flag", "issues": [FLAG_A, FLAG_B], "source_support": [{"fields": ["x"], "quotes": [1]}]}
        second = {"status": "flag", "issues": [FLAG_B], "source_support": [{"fields": ["rationale.trap"], "quotes": [2]}]}
        out = confirm_explanation(first, lambda: second)
        self.assertEqual(out["issues"], [FLAG_B])
        self.assertEqual(out["status"], "flag")
        self.assertEqual([s["fields"] for s in out["source_support"]], [["x"], ["rationale.trap"]])
        self.assertEqual(out["confirmation"]["unconfirmed"][0]["field"], "rationale.trap")

    def test_unrepeated_flags_clear(self):
        out = confirm_explanation({"status": "flag", "issues": [FLAG_A]}, lambda: {"status": "pass", "issues": []})
        self.assertEqual((out["status"], out["issues"], out["confirmation"]["status"]), ("pass", [], "cleared"))

    def test_unavailable_rereview_keeps_the_flag_and_passes_are_not_rerun(self):
        def down():
            raise TimeoutError()
        self.assertEqual(confirm_explanation({"status": "flag", "issues": [FLAG_A]}, down)["status"], "flag")
        self.assertEqual(confirm_explanation({"status": "flag", "issues": [FLAG_A]}, lambda: {"status": "pending"})["status"], "flag")
        passed = {"status": "pass", "issues": []}
        self.assertIs(confirm_explanation(passed, lambda: self.fail("no rerun")), passed)


class EditorialConfirmationTests(unittest.TestCase):
    def test_counterfactual_cleared_by_a_passing_fresh_solve(self):
        cf = {"rule_id": "R-5.3", "field": "concept_card.counterfactual", "message": "mismatch"}
        first = {"status": "flag", "issues": [cf], "checks": {"counterfactual": "flag"},
                 "counterfactual_verification": {"status": "flag", "issues": [cf]}}
        second = {"status": "pass", "issues": [], "checks": {"counterfactual": "pass"},
                  "counterfactual_verification": {"status": "pass", "issues": []}}
        out = confirm_editorial(first, lambda: second)
        self.assertEqual(out["status"], "pass")
        self.assertEqual(out["checks"]["counterfactual"], "pass")
        self.assertEqual(out["counterfactual_verification"]["status"], "pass")

    def test_repeated_criterion_still_holds(self):
        easy = {"rule_id": "R-1.4", "field": "stem", "message": "Too easy"}
        out = confirm_editorial({"status": "flag", "issues": [easy], "checks": {"too_easy": "flag"}},
                                lambda: {"status": "flag", "issues": [easy], "checks": {"too_easy": "flag"}})
        self.assertEqual((out["status"], out["issues"]), ("flag", [easy]))


class CrossBookConfirmationTests(unittest.TestCase):
    def test_conflict_must_repeat(self):
        import item_cross_book_v2 as xb
        from tests.test_item_cross_book_v2 import ITEM, BARASH
        calls = []
        def reviewer(req):
            calls.append(1)
            relation = "conflicts" if len(calls) == 1 else "unrelated"
            return {"verdicts": [{"passage_id": "p3", "relation": relation,
                                  "quote": "exceeds functional residual capacity in the mid-60s" if relation != "unrelated" else "",
                                  "reason": "r", "option_id": None}]}
        out = xb.review(ITEM, [BARASH], reviewer, confirm=True)
        self.assertEqual((out["status"], out["confirmation"]["status"]), ("pass", "cleared"))
        calls.clear()
        def always(req):
            return {"verdicts": [{"passage_id": "p3", "relation": "conflicts",
                                  "quote": "exceeds functional residual capacity in the mid-60s", "reason": "r", "option_id": None}]}
        self.assertEqual(xb.review(ITEM, [BARASH], always, confirm=True)["status"], "flag")


if __name__ == "__main__":
    unittest.main()
