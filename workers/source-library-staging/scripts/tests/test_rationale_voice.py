import unittest

from item_text_checks import rationale_voice_issues


class RationaleVoiceTests(unittest.TestCase):
    def test_single_book_voice_and_lazy_wrong_choice_explanations_are_flagged(self):
        item = {"key": ["A"], "rationale": {"why_key_wins": "Barash states all four can be done laparoscopically."},
                "distractor_evidence": {"B": {"explanation": "Too narrow. The correct answer is RYGB."},
                                        "A": {"explanation": "The correct answer is RYGB, banding and sleeve."}}}
        rules = {i["rule_id"]: i["field"] for i in rationale_voice_issues(item)}
        self.assertEqual(rules, {"R-9.4": "rationale.why_key_wins", "R-9.5": "distractor_evidence.B"})

    def test_lecture_and_textbook_voice_count(self):
        for text in ("the lecture adds that N2O should be avoided", "The textbook advises a gas analyzer",
                     "Miller's notes that CC rises"):
            item = {"key": ["A"], "distractor_evidence": {"B": {"explanation": text}}}
            self.assertEqual(rationale_voice_issues(item)[0]["rule_id"], "R-9.4", text)

    def test_plain_statements_with_citations_pass(self):
        item = {"key": ["A"], "rationale": {"why_key_wins": "All four procedures can be done laparoscopically."},
                "distractor_evidence": {"B": {"explanation": "Gastric bypass is one of several laparoscopic options, not the only one."}}}
        self.assertEqual(rationale_voice_issues(item), [])


if __name__ == "__main__":
    unittest.main()
