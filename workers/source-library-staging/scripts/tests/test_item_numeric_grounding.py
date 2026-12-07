import unittest

from item_numeric_grounding import issues, mentions


def item(stem, key_text, other="About 5%", **extra):
    return {"format": "MC", "stem": stem, "key": ["A"],
            "options": [{"id": "A", "text": key_text}, {"id": "B", "text": other}],
            "concept_card": {}, "rationale": {}, **extra}


TEC6 = {"steps": {"operation": "divide", "operands": [
    {"operation": "multiply", "operands": [6, 760]}, 630]}, "unit": "%", "tolerance": 0.05}
SOURCE = "calibration pressure (normally 760 mm Hg). Hyperbaric output rises, so the dial is turned down to about 5%."


class NumericGroundingTests(unittest.TestCase):
    def test_units_are_normalized(self):
        self.assertEqual(mentions("30 cm H₂O, 90 mmHg, 4 mg/kg, 12%"),
                         {(30.0, "cmh2o"), (90.0, "mmhg"), (4.0, "mg/kg"), (12.0, "%")})

    def test_value_found_in_a_cited_passage_passes(self):
        q = item("Deep block remains. Which dose?", "Sugammadex 4 mg/kg", "Sugammadex 2 mg/kg")
        self.assertEqual(issues(q, ["Give 4 mg/kg for deep block and 2 mg/kg once twitches return."]), [])
        held = issues(q, ["Give 2 mg/kg once twitches return."])
        self.assertIn("4 mg/kg", held[0]["ungrounded"])

    def test_stem_case_values_pass_but_stem_doses_do_not(self):
        self.assertEqual(issues(item("BP is 72/40 mm Hg and PPV is 18%.", "Give fluid", "Start a pressor"), []), [])
        held = issues(item("After sugammadex 2 mg/kg, which finding fits?", "Fade", "No fade"), [])
        self.assertEqual(held[0]["ungrounded"], "2 mg/kg")

    def test_declared_calculation_is_recomputed_from_stem_and_sources(self):
        stem = "At 630 mm Hg a Tec 6 is used. To match a 6% setting at sea level, set the dial to?"
        self.assertEqual(issues(item(stem, "About 7.2%", calculation=TEC6), [SOURCE]), [])
        wrong = issues(item(stem, "About 8.1%", calculation=TEC6), [SOURCE])
        self.assertIn("Keyed answer does not show", wrong[0]["message"])

    def test_calculation_operands_must_be_grounded(self):
        stem = "At 630 mm Hg a Tec 6 is used. To match a 6% setting at sea level, set the dial to?"
        held = issues(item(stem, "About 7.2%", calculation=TEC6), ["No calibration pressure here."])
        self.assertIn("Operand 760", held[0]["message"])

    def test_wrong_answer_numbers_and_counterfactual_case_values_pass(self):
        q = item("SSEP amplitude falls 55%. First action?", "Alert the surgeon", "Wait for a 20% drop",
                 concept_card={"counterfactual": 'If "falls 55%" is replaced by "falls 20%", the best response changes to option(s) B.'})
        self.assertEqual(issues(q, []), [])
        q["options"][0]["text"] = "Give 0.5 mg atropine"
        self.assertEqual(issues(q, [])[0]["ungrounded"], "0.5 mg")

    def test_equation_without_calculation_is_held(self):
        q = item("Which setting?", "Higher", rationale={"why_key_wins": "Setting is calculated as 6 x 760/630."})
        self.assertEqual(issues(q, [])[0]["rule_id"], "R-8.5")

    def test_page_image_verification_still_clears_everything(self):
        q = item("After 2 mg/kg, which?", "About 9%", numbers_verified_against_page_image=True)
        self.assertEqual(issues(q, []), [])


if __name__ == "__main__":
    unittest.main()


class ArithmeticNoteTests(unittest.TestCase):
    def test_note_only_for_a_recomputed_calculation(self):
        from item_explanation_review_v2 import verified_arithmetic_note
        stem = "At 630 mm Hg a Tec 6 is used. To match a 6% setting at sea level, set the dial to?"
        q = item(stem, "About 7.2%", calculation=TEC6)
        note = verified_arithmetic_note(q, [{"excerpt": SOURCE}])
        self.assertIn("((6 x 760) / 630) = about 7.2", note)
        self.assertIsNone(verified_arithmetic_note(q, [{"excerpt": "no numbers"}]))
        self.assertIsNone(verified_arithmetic_note(item(stem, "About 7.2%"), [{"excerpt": SOURCE}]))
