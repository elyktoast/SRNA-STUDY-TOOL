import unittest
import fixed_test_set_v2 as fixed


class FixedTestSetTests(unittest.TestCase):
    def test_every_offline_plant_is_held_and_the_good_item_is_not(self):
        results = fixed.run(fixed.load())
        failed = [r for r in results if r["status"] == "FAILED"]
        self.assertEqual(failed, [])
        self.assertEqual(sum(r["status"] == "ok" for r in results), 6)

    def test_model_plants_run_with_reviewers(self):
        from item_board_quality_v2 import CRITERIA
        expected = {"stem-giveaway": "stem_giveaway", "two-defensible-answers": "runner_up"}
        cases = [c for c in fixed.load() if c["kind"] == "planted_model"]
        def editorial_reviewer_for(case):
            flag = expected.get(case["id"])
            def review(request):
                flags = {"counterfactual"} | ({flag} if flag else set())
                return {"checks": {k: ("flag" if k in flags else "pass") for k in CRITERIA},
                        "findings": [{"criterion": k, "reason": "Planted flaw."} for k in sorted(flags)],
                        "counterfactual_test": None}
            return review
        def corroboration(request):
            # A faithful reviewer quoting the Miller legend: supine crossover is 45, choice B.
            return {"verdicts": [
                {"passage_id": p["passage_id"], "relation": "supports_other",
                 "quote": "in supine subjects (>45 years)" if "Miller" in p["source"] else
                          "at age 45 years in the supine", "reason": "Gives 45 supine.", "option_id": "B"}
                for p in request["passages"]]}
        for case in cases:
            weak = (lambda request: {"key": list(case["item"]["key"])}) if case["id"] == "too-easy" else None
            [result] = fixed.run([case], reviewers={"editorial_reviewer": editorial_reviewer_for(case), "weak_solver": weak,
                                                    "corroboration_reviewer": corroboration})
            self.assertEqual(result["status"], "ok", case["id"])


if __name__ == "__main__":
    unittest.main()
