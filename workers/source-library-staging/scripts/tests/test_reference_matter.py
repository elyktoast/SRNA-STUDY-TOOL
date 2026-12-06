import os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from reference_matter import reference_entry_count, is_reference_excerpt, is_reference_passage
import item_evidence_checks
import item_answer_evidence_v2

BIB = ("103. Vanner R.G, Asai T. Safe use of cricoid pressure. Anaesthesia. 1999;54(1):1–3. "
       "104. El-Orbany M, Connolly L.A. Rapid sequence induction and intubation. Anesth Analg. 2010;110:1318. "
       "105. Smith J, Lee K. A third paper. Br J Anaesth. 2012;1:2.")
CAPTION = ("Grade I is visualization of the entire laryngeal aperture. Modified from Cormack RS, Lehane J. "
           "Difficult tracheal intubation in obstetrics. Anaesthesia. 1984;39:1105; and Williams KN, Carli F, "
           "Cormack RS. Unexpected difficult laryngoscopy. Br J Anaesth. 1991;66:38.")
BODY = "Video laryngoscopy transmits images to an external screen, so glottic visualization is indirect."


class ReferenceMatterTests(unittest.TestCase):
    def test_counts_numbered_entries(self):
        self.assertEqual(reference_entry_count(BIB), 3)
        self.assertTrue(is_reference_excerpt(BIB))
        self.assertTrue(is_reference_passage(BIB))

    def test_caption_and_body_are_not_references(self):
        for text in (CAPTION, BODY, None, ""):
            self.assertFalse(is_reference_excerpt(text))

    def test_numbered_teaching_list_is_not_a_reference(self):
        self.assertFalse(is_reference_excerpt("1. Check the battery. 2. Confirm lead contact. 3. Increase current."))


class EvidenceCheckTests(unittest.TestCase):
    def item(self, excerpt):
        return {"evidence": [{"passage_id": "p1", "textbook_id": "t1", "pdf_page": 5, "excerpt": excerpt}]}

    def test_bibliography_excerpt_is_rejected(self):
        issues = item_evidence_checks.check(self.item(BIB),
                                            {"p1": {"textbook_id": "t1", "pdf_page": 5, "text": BIB}})
        self.assertIn("Evidence excerpt is reference-list text, not teaching content", [i["message"] for i in issues])

    def test_caption_excerpt_passes(self):
        issues = item_evidence_checks.check(self.item(CAPTION), {"p1": {"textbook_id": "t1", "pdf_page": 5, "text": CAPTION}})
        self.assertEqual(issues, [])


class OptionEvidenceTests(unittest.TestCase):
    def build(self, b_text):
        passages = [{"passage_id": "good", "excerpt": BODY}, {"passage_id": "bib", "excerpt": b_text}]
        item = {"format": "MC", "options": [{"id": "A"}, {"id": "B"}], "key": ["A"],
                "evidence": [{"passage_id": "good"}, {"passage_id": "bib"}],
                "distractor_evidence": {
                    "A": {"verdict": "supports_key", "passage_ids": ["good"], "explanation": "Indirect view on a screen."},
                    "B": {"verdict": "refutes_distractor", "passage_ids": ["bib"], "explanation": "Direct line of sight is direct laryngoscopy."}}}
        return item_answer_evidence_v2.check(item, passages)

    def test_option_backed_only_by_bibliography_fails(self):
        msgs = [i["message"] for i in self.build(BIB)]
        self.assertIn("Option B is supported only by reference-list text", msgs)

    def test_option_backed_by_teaching_text_passes_this_rule(self):
        msgs = [i["message"] for i in self.build(BODY)]
        self.assertNotIn("Option B is supported only by reference-list text", msgs)


if __name__ == "__main__":
    unittest.main()
