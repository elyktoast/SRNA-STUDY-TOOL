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
    def test_later_repeat_leaves_the_bank_and_the_first_stays(self):
        from item_repeat_check_v2 import sweep
        first = item("Which finding predicts difficult mask ventilation? Cannot prognath.", "Inability to prognath")
        again = item("A patient cannot prognath the lower jaw. Which prediction follows?", "Inability to prognath")
        other = item("Which agent preserves SVR in a neonate?", "Ketamine")
        calls = []

        class Cur:
            def __enter__(s): return s
            def __exit__(s, *a): return False
            def execute(s, sql, params): calls.append((sql, params))
            def fetchall(s): return [("d1", first), ("d2", again), ("d3", other)]

        class Conn:
            def cursor(s): return Cur()
            def commit(s): pass

        found = sweep(Conn(), "owner", embed)
        self.assertEqual([f["draft_id"] for f in found], ["d2"])
        updates = [c for c in calls if "update" in c[0]]
        self.assertEqual([u[1][1] for u in updates], ["d2"])


if __name__ == "__main__":
    unittest.main()
