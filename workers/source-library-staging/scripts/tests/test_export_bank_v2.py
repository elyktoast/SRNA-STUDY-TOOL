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
        q = ex.question(("d1234567-x", "Anesthetic delivery systems — Vaporizers", "claude-chat", ITEM,
                         {"stages": {"editorial_quality": {"audit": {"difficulty": 7}}}}, "t", BOOKS))
        self.assertEqual((q["id"], q["answer"], q["difficulty"], q["author"]), ("NCE-d1234567", [1], "hard", "Claude (chat)"))
        self.assertEqual(q["citation"], "Miller's Anesthesia (10th ed.), PDF pp. 1266, 5774; Clinical Anesthesia (Barash) (9th ed.), PDF p. 2738")
        self.assertIn("The Trap Identified: Trap.", q["explanation"])
        self.assertIn("- 6%: a.\n- 3%: c.\n- 12%: d.", q["explanation"])
        self.assertNotIn("7.2%: b.", q["explanation"])
        self.assertEqual(q["alsoSupportedBy"], ["Miller's Anesthesia, PDF p. 1266"])
        self.assertTrue(q["aiGenerated"])
        self.assertEqual((q["topic"], q["subtopic"], q["sourceTitle"]),
                         ("Domain II: Equipment, Instrumentation, and Technology", "Anesthetic delivery systems", "NCE Board Questions"))

    def test_bank_sorted_by_domain_repaired_and_repeats_left_out(self):
        basic = {**ITEM, "objective": "I.C.3"}
        voiced = {**ITEM, "objective": "I.C.4",
                  "rationale": {**ITEM["rationale"], "core_concept": "The source states that X causes Y."}}
        rows = [("d1", "Equipment", "m", ITEM, {}, "t", BOOKS), ("d2", "Basic", "m", basic, {}, "t", BOOKS),
                ("d3", "Voiced", "m", voiced, {}, "t", BOOKS), ("d4", "Again", "m", ITEM, {}, "t", BOOKS)]
        b = ex.bank(rows, skip={"d4": "same fact"})
        self.assertEqual([(q["stagingDraftId"], q["set"]) for q in b["questions"]], [("d2", 1), ("d3", 1), ("d1", 2)])
        self.assertIn("The Core Concept: X causes Y.", b["questions"][1]["explanation"])
        self.assertEqual(b["meta"]["left_out"], [{"draft_id": "d4", "reason": "same fact"}])
        self.assertEqual((b["meta"]["count"], b["count"], b["meta"]["sets"]), (3, 3, 2))

    def test_hand_checked_repeat_list_loads(self):
        self.assertGreaterEqual(len(ex.repeats()), 1)


if __name__ == "__main__":
    unittest.main()
