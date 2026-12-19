import unittest

from rationale_voice_repair import repair_item, repair_text
from item_text_checks import rationale_voice_issues


class RepairTests(unittest.TestCase):
    def test_attribution_clause_removed_and_sentence_recapitalized(self):
        self.assertEqual(repair_text("The source states that if fade is present, block remains."),
                         "If fade is present, block remains.")
        self.assertEqual(repair_text("Recording electrodes identify EMG: the supplied passage states that EMG records CMAPs."),
                         "Recording electrodes identify EMG: EMG records CMAPs.")

    def test_second_that_and_adverbs(self):
        self.assertEqual(repair_text("The source states that pressure may worsen the view and that, in a poor view, release is recommended."),
                         "Pressure may worsen the view and, in a poor view, release is recommended.")
        self.assertEqual(repair_text("The patient bleeds, and the source affirmatively states that ketamine stimulates."),
                         "The patient bleeds, and ketamine stimulates.")

    def test_describes_as_needs_hand_edit_unless_listed(self):
        self.assertIsNone(repair_text("The source describes X as Y."))
        self.assertEqual(repair_text("The passage describes pancuronium as having direct sympathomimetic stimulation because it blocks the reuptake of norepinephrine."),
                         "Pancuronium has direct sympathomimetic stimulation because it blocks the reuptake of norepinephrine.")

    def test_item_fields_all_repaired(self):
        item = {"key": ["A"], "rationale": {"core_concept": "The passage states that A.", "distractor_breakdown": {"B": "The text notes that B fails."}},
                "distractor_evidence": {"B": {"explanation": "The text notes that B fails."}}}
        fixed, manual = repair_item(item)
        self.assertEqual(manual, [])
        self.assertEqual(rationale_voice_issues(fixed), [])
        self.assertEqual(item["rationale"]["core_concept"], "The passage states that A.")


if __name__ == "__main__":
    unittest.main()
