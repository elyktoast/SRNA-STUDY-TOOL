import unittest

from item_text_checks import stem_echo_issues


def item(stem, options, key="A"):
    return {"format": "MC", "stem": stem, "key": [key],
            "options": [{"id": k, "text": t} for k, t in zip("ABCD", options)]}


class StemEchoTests(unittest.TestCase):
    def test_key_alone_echoing_stem_words_is_flagged(self):
        issues = stem_echo_issues(item("A video laryngoscope displays the glottis on a monitor. How is it seen?",
                                       ["Indirectly, on the video monitor", "By direct line of sight",
                                        "Through an eyepiece", "By palpation of the cords"]))
        self.assertEqual(issues[0]["rule_id"], "R-4.4")
        self.assertIn("monitor", issues[0]["message"])

    def test_shared_echo_is_not_a_cue(self):
        self.assertEqual(stem_echo_issues(item("Which pressure reflects left ventricular preload?",
                                               ["Pulmonary artery occlusion pressure", "Central venous pressure",
                                                "Mean arterial pressure", "Pulmonary artery diastolic pressure"])), [])

    def test_single_echo_is_allowed(self):
        self.assertEqual(stem_echo_issues(item("Which agent preserves airway reflexes during sedation?",
                                               ["Ketamine with reflexes intact", "Propofol", "Midazolam", "Fentanyl"])), [])

    def test_plural_trim_keeps_words_ending_in_ous(self):
        from item_text_checks import _echo_words
        self.assertIn("nitrous", _echo_words("nitrous oxide"))


if __name__ == "__main__":
    unittest.main()
