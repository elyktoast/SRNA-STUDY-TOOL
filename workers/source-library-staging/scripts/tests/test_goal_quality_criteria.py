import unittest
from item_board_quality_v2 import editorial, CRITERIA
from tests.test_board_quality_v2 import item


def reviewer_with(flags):
    def review(request):
        if request["step"] != "editorial_review":
            return {"key": ["B"]}
        checks = {k: ("flag" if k in flags else "pass") for k in CRITERIA}
        return {"checks": checks, "findings": [{"criterion": k, "reason": flags[k]} for k in flags],
                "counterfactual_test": None}
    return review


class GoalQualityCriteriaTests(unittest.TestCase):
    def test_new_criteria_are_required(self):
        self.assertEqual(CRITERIA["stem_giveaway"], ("R-4.4", "stem"))
        self.assertEqual(CRITERIA["runner_up"], ("R-6.2", "options"))

    def test_stem_giveaway_and_runner_up_flags_hold_the_item(self):
        result = editorial(item(), reviewer_with({
            "stem_giveaway": "Stem says video; only one choice mentions a monitor.",
            "runner_up": "Choices B and C are both defensible.",
            "counterfactual": "No stem variable changes the key."}))
        self.assertEqual(result["status"], "flag")
        self.assertTrue({"R-4.4", "R-6.2"} <= set(result["model_flagged_rules"]))

    def test_a_review_missing_the_new_criteria_is_incomplete(self):
        def old_reviewer(request):
            checks = {k: "pass" for k in CRITERIA if k not in ("stem_giveaway", "runner_up")}
            return {"checks": checks, "findings": [], "counterfactual_test": None}
        result = editorial(item(), old_reviewer)
        self.assertEqual(result["status"], "pending")
        self.assertEqual(result["review_error"], "Incomplete independent editorial review")


if __name__ == "__main__":
    unittest.main()


class RepeatedConceptTests(unittest.TestCase):
    def test_same_answer_with_moderately_similar_stem_is_held(self):
        from item_semantic_duplicates import screen
        candidate = [1.0, 0.0]
        near = [0.8, 0.6]  # cosine 0.80: under the duplicate bar, over the same-answer bar
        same = screen(candidate, [{"item_id": "a", "embedding": near, "answer_text": "Methohexital"}],
                      candidate_answer="methohexital")
        self.assertEqual(same[0]["item_id"], "a")
        self.assertTrue(same[0]["same_answer"])
        other = screen(candidate, [{"item_id": "a", "embedding": near, "answer_text": "Etomidate"}],
                       candidate_answer="Methohexital")
        self.assertEqual(other, [])

    def test_same_fact_from_a_different_angle_passes(self):
        from item_semantic_duplicates import screen
        far = [0.6, 0.8]  # cosine 0.60: a different situation for the same answer
        self.assertEqual(screen([1.0, 0.0], [{"item_id": "a", "embedding": far, "answer_text": "Methohexital"}],
                                candidate_answer="Methohexital"), [])

    def test_answer_text_reads_the_keyed_options(self):
        from item_semantic_duplicates import item_answer_text
        item = {"key": ["B"], "options": [{"id": "A", "text": "Propofol"}, {"id": "B", "text": "Methohexital"}]}
        self.assertEqual(item_answer_text(item), "Methohexital")
        self.assertIsNone(item_answer_text({}))
