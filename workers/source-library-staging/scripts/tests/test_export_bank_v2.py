import unittest

import export_bank_v2 as ex

ITEM = {"stem": "Which?", "key": ["B"], "reasoning_level": "application", "objective": "II.A.4",
        "options": [{"id": "A", "text": "6%"}, {"id": "B", "text": "7.2%"}, {"id": "C", "text": "3%"}, {"id": "D", "text": "12%"}],
        "rationale": {"core_concept": "Core.", "why_key_wins": "Why.", "trap": "Option A: Trap.",
                      "distractor_breakdown": {"A": "a.", "B": "b.", "C": "c.", "D": "d."}},
        "corroborating_sources": [{"source": "Miller_s_Anesthesia__Gropper_.pdf, PDF p. 1266"}]}
BOOKS = [{"filename": "Miller_s_Anesthesia__Gropper_.pdf", "edition": "10th", "page": 5774},
         {"filename": "Miller_s_Anesthesia__Gropper_.pdf", "edition": "10th", "page": 1266},
         {"filename": "Barash_Clin._Anes..pdf", "edition": "9th", "page": 2738}]


class ExportTests(unittest.TestCase):
    def test_question_shape_matches_study_studio_banks(self):
        q = ex.question(("d1", "Anesthetic delivery systems — Vaporizers", "claude-chat", ITEM,
                         {"stages": {"editorial_quality": {"audit": {"difficulty": 7}}}}, "t", BOOKS), 1)
        self.assertEqual((q["id"], q["answer"], q["difficulty"], q["author"]), ("AIG-001", [1], "hard", "Claude (chat)"))
        self.assertEqual(q["citation"], "Miller's Anesthesia (10th ed.), PDF pp. 1266, 5774; Clinical Anesthesia (Barash) (9th ed.), PDF p. 2738")
        self.assertIn("The Trap Identified: Trap.", q["explanation"])
        self.assertIn("- 6%: a.\n- 3%: c.\n- 12%: d.", q["explanation"])
        self.assertNotIn("7.2%: b.", q["explanation"])
        self.assertEqual(q["alsoSupportedBy"], ["Miller's Anesthesia, PDF p. 1266"])
        self.assertTrue(q["aiGenerated"])
        self.assertEqual(q["topic"], "Anesthetic delivery systems")

    def test_bank_meta(self):
        b = ex.bank([("d1", "T", "zai-org/glm-5.3", ITEM, {}, "t", BOOKS)], "Title")
        self.assertEqual((b["meta"]["count"], b["meta"]["subtopics"], b["questions"][0]["difficulty"]), (1, {"T": 1}, "medium"))

    def test_bank_sorted_by_nce_domain_and_old_single_book_voice_left_out(self):
        basic = {**ITEM, "objective": "I.C.3"}
        voiced = {**ITEM, "objective": "I.C.4", "rationale": {**ITEM["rationale"], "core_concept": "Barash states that X."}}
        rows = [("d1", "Equipment", "m", ITEM, {}, "t", BOOKS), ("d2", "Basic", "m", basic, {}, "t", BOOKS),
                ("d3", "Voiced", "m", voiced, {}, "t", BOOKS)]
        b = ex.bank(rows, "AI-Generated Board Review")
        self.assertEqual([(q["id"], q["set"], q["topic"]) for q in b["questions"]],
                         [("AIG-001", 1, "Basic"), ("AIG-002", 2, "Equipment")])
        self.assertEqual(b["meta"]["setLabels"], {"1": "NCE Domain I: Basic Sciences",
                                                  "2": "NCE Domain II: Equipment, Instrumentation, and Technology"})
        self.assertEqual((b["meta"]["sets"], b["meta"]["left_out"]), (2, 1))

    def test_single_book_repeated_answer_and_easy_items_stay_off_the_site(self):
        one_book = {**ITEM, "corroborating_sources": []}
        easy = {"stages": {"editorial_quality": {"audit": {"difficulty": 3}}}}
        rows = [("d1", "T", "m", ITEM, {}, "t", BOOKS), ("d2", "T", "m", ITEM, {}, "t", BOOKS),
                ("d3", "U", "m", one_book, {}, "t", BOOKS[:1]), ("d4", "V", "m", ITEM, easy, "t", BOOKS)]
        b = ex.bank(rows, "AI-Generated Board Review")
        self.assertEqual([q["stagingDraftId"] for q in b["questions"]], ["d1"])
        self.assertEqual(b["meta"]["left_out"], 3)


if __name__ == "__main__":
    unittest.main()
