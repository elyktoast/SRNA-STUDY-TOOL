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


if __name__ == "__main__":
    unittest.main()
