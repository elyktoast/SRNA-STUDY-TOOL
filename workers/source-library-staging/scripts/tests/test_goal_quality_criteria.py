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


class WeakSolverTests(unittest.TestCase):
    def review(self, item_, weak_key):
        return editorial(item_, reviewer_with({}), weak_solver=lambda req: {"key": [weak_key]})

    def test_application_question_a_small_model_solves_is_too_easy(self):
        result = self.review(item(), "B")
        self.assertEqual(result["status"], "flag")
        self.assertIn("R-1.4", [i["rule_id"] for i in result["issues"]])
        self.assertEqual(result["checks"]["too_easy"], "flag")

    def test_missed_by_the_small_model_passes(self):
        result = self.review(item(), "A")
        self.assertNotIn("R-1.4", [i["rule_id"] for i in result["issues"]])
        self.assertEqual(result["checks"]["too_easy"], "pass")

    def auditor(self, difficulty):
        from item_board_quality_v2 import AUDIT_CRITERIA
        return lambda req: {"checks": {k: "pass" for k in AUDIT_CRITERIA}, "findings": [],
                            "reasoning_level": "application", "difficulty": difficulty}

    def test_audit_rated_moderate_or_harder_keeps_a_quick_solved_question(self):
        result = editorial(item(), reviewer_with({}), weak_solver=lambda req: {"key": ["B"]},
                           auditor=self.auditor(6))
        self.assertNotIn("R-1.4", [i["rule_id"] for i in result["issues"]])
        self.assertEqual(result["checks"]["too_easy"], "pass")
        self.assertEqual(result["weak_solver"]["kept_by_audit_difficulty"], 6)

    def test_audit_rated_easy_still_holds_it(self):
        result = editorial(item(), reviewer_with({}), weak_solver=lambda req: {"key": ["B"]},
                           auditor=self.auditor(3))
        self.assertIn("R-1.4", [i["rule_id"] for i in result["issues"]])

    def test_recall_questions_skip_the_test(self):
        q = item(); q["reasoning_level"] = "recall"
        calls = []
        editorial(q, reviewer_with({}), weak_solver=lambda req: calls.append(req) or {"key": ["B"]})
        self.assertEqual(calls, [])

    def test_weak_solver_failure_does_not_hold_the_question(self):
        def broken(req):
            raise RuntimeError("provider down")
        result = editorial(item(), reviewer_with({}), weak_solver=broken)
        self.assertNotIn("R-1.4", [i["rule_id"] for i in result["issues"]])


class QuestionTaskPlanTests(unittest.TestCase):
    def test_recall_stays_near_a_third(self):
        from item_mc_batch_v2 import plan_question_task
        levels = []
        for attempt in range(30):
            kind, _ = plan_question_task(levels, attempt)
            levels.append(kind)
        self.assertEqual(levels.count("recall"), 10)

    def test_application_tasks_rotate(self):
        from item_mc_batch_v2 import plan_question_task, APPLICATION_TASKS
        tasks = {plan_question_task(["application"] * 0, n)[1] for n in range(len(APPLICATION_TASKS))}
        self.assertEqual(len(tasks), len(APPLICATION_TASKS))


class AuditTests(unittest.TestCase):
    def auditor(self, flags=None, level="application", difficulty=7):
        from item_board_quality_v2 import AUDIT_CRITERIA
        flags = flags or {}
        def review(request):
            assert request["step"] == "audit_review" and request["key"] == ["B"]
            return {"checks": {k: ("flag" if k in flags else "pass") for k in AUDIT_CRITERIA},
                    "findings": [{"criterion": k, "reason": v} for k, v in flags.items()],
                    "reasoning_level": level, "difficulty": difficulty}
        return review

    def test_clean_audit_records_independent_label(self):
        result = editorial(item(), reviewer_with({}), auditor=self.auditor(level="recall", difficulty=4))
        self.assertEqual(result["audit"]["status"], "pass")
        self.assertEqual((result["audit"]["reasoning_level"], result["audit"]["difficulty"]), ("recall", 4))

    def test_audit_flags_hold_the_item(self):
        result = editorial(item(), reviewer_with({}), auditor=self.auditor({"no_throwaway": "Choice D is unrelated."}))
        self.assertEqual(result["status"], "flag")
        self.assertIn("R-20.3", [i["rule_id"] for i in result["issues"]])

    def test_unfinished_audit_never_passes(self):
        def broken(request):
            raise RuntimeError("down")
        result = editorial(item(), reviewer_with({}), auditor=broken)
        self.assertNotEqual(result["status"], "pass")
        self.assertEqual(result["audit"]["status"], "pending")
