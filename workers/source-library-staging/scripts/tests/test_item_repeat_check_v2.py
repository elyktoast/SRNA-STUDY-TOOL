import unittest

from item_repeat_check_v2 import compare, fact_text


def item(stem, answer, other="Other"):
    return {"stem": stem, "key": ["A"], "options": [{"id": "A", "text": answer}, {"id": "B", "text": other}]}


VECTORS = {}


def embed(texts):
    # Texts sharing a tag word get near-identical vectors; others are orthogonal.
    out = {}
    for text in texts:
        tag = "prognath" if "prognath" in text.lower() else "jaw" if "jaw" in text.lower() else text
        base = VECTORS.setdefault(tag, [0.0] * 8)
        if not any(base):
            base[len(VECTORS) % 8] = 1.0
        bump = 0.05 if "Answer:" in text else 0.0
        out[text] = [v + bump for v in base]
    return out


class RepeatTests(unittest.TestCase):
    def test_same_fact_same_answer_is_a_repeat(self):
        a = item("Which finding predicts difficult mask ventilation? Cannot prognath.", "Inability to prognath")
        b = item("A patient cannot prognath the lower jaw. Which prediction follows?", "Inability to prognath")
        matches = compare(a, [("d2", b)], embed)
        self.assertEqual(len(matches), 1)
        self.assertTrue(matches[0]["same_answer"])

    def test_different_fact_is_not_a_repeat(self):
        a = item("Which finding predicts difficult mask ventilation? Cannot prognath.", "Inability to prognath")
        c = item("Which agent preserves SVR in a neonate?", "Ketamine")
        self.assertEqual(compare(a, [("d3", c)], embed), [])

    def test_fact_text_carries_the_answer(self):
        self.assertIn("Answer: Ketamine", fact_text(item("Stem?", "Ketamine")))


class TwoTierTests(unittest.TestCase):
    def setUp(self):
        import item_repeat_check_v2 as m
        self.m = m
        self.a = item("Cataleptic trance with nystagmus. Which agent?", "Ketamine")
        self.b = item("Hemorrhagic shock needs induction. Which agent?", "Ketamine")

    def fixed(self, stem, fact):
        def embed(texts):
            out = {}
            for t in texts:
                is_a = "Cataleptic" in t
                fact_text = "Answer:" in t
                sim = fact if fact_text else stem
                import math
                angle = 0.0 if is_a else math.acos(sim)
                out[t] = [math.cos(angle), math.sin(angle)]
            return out
        return embed

    def test_middle_band_goes_to_the_reviewer_and_needs_two_votes(self):
        calls = []
        def reviewer(request):
            calls.append(request)
            self.assertEqual(request["step"], "repeat_review")
            return {"verdicts": [{"id": "b", "repeat": len(calls) == 1, "reason": "r"}]}
        matches = self.m.compare(self.a, [("b", self.b)], self.fixed(0.66, 0.83), reviewer)
        self.assertEqual((matches, len(calls)), ([], 2))

    def test_reviewer_confirmed_repeat_holds(self):
        reviewer = lambda request: {"verdicts": [{"id": "b", "repeat": True, "reason": "same"}]}
        matches = self.m.compare(self.a, [("b", self.b)], self.fixed(0.66, 0.83), reviewer)
        self.assertEqual(matches[0]["decided_by"], "reviewer")

    def test_high_same_answer_similarity_holds_without_a_reviewer_call(self):
        def reviewer(request):
            raise AssertionError("not called")
        matches = self.m.compare(self.a, [("b", self.b)], self.fixed(0.8, 0.9), reviewer)
        self.assertEqual(matches[0]["decided_by"], "embedding")

    def test_unusable_reviewer_answer_is_an_error(self):
        reviewer = lambda request: {"verdicts": []}
        with self.assertRaises(ValueError):
            self.m.compare(self.a, [("b", self.b)], self.fixed(0.66, 0.83), reviewer)


class SweepTests(unittest.TestCase):
    def run_sweep(self, rows):
        from item_repeat_check_v2 import sweep
        calls = []

        class Cur:
            def __enter__(s): return s
            def __exit__(s, *a): return False
            def execute(s, sql, params): calls.append((sql, params))
            def fetchall(s): return rows

        class Conn:
            def cursor(s): return Cur()
            def commit(s): pass

        def near(texts):
            # Same fact, different wording: stems about 0.8 alike, stem+answer about 0.9.
            import math, re
            out = {}
            for t in texts:
                n = int(re.search(r"Case (\d+)", t).group(1)) if "Case" in t else 0
                # stems 0.45 rad apart (cos 0.90, below the copy line); answers 0.12 apart
                angle = n * (0.12 if "Answer:" in t else 0.45)
                out[t] = [math.cos(angle), math.sin(angle), 0.0]
            return out
        return sweep(Conn(), "owner", near), calls

    def prognath(self, n):
        return item(f"Case {n}: the patient cannot prognath. Which prediction follows?", "Inability to prognath")

    def test_three_on_one_fact_stay_and_the_fourth_leaves(self):
        rows = [(f"d{n}", self.prognath(n), "approved_for_bank") for n in range(1, 5)]
        changes, _ = self.run_sweep(rows)
        self.assertEqual([(c["draft_id"], c["action"]) for c in changes], [("d4", "removed")])

    def test_a_question_removed_under_the_old_rule_comes_back(self):
        rows = [("d1", self.prognath(1), "approved_for_bank"), ("d2", self.prognath(2), "needs_revision")]
        changes, calls = self.run_sweep(rows)
        self.assertEqual([(c["draft_id"], c["action"]) for c in changes], [("d2", "restored")])
        self.assertTrue(any("approved_for_bank" in sql and "set status" in sql for sql, _ in calls))

    def test_allowance_tightens_for_a_large_bank(self):
        from item_repeat_check_v2 import allowance
        self.assertEqual((allowance(171), allowance(5000)), (3, 1))


if __name__ == "__main__":
    unittest.main()
