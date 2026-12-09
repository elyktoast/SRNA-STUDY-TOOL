import os, sys, unittest
sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from class_signals_v2 import classify, pulls


class ClassSignalTests(unittest.TestCase):
    def test_classifies_by_p_value_and_learner_count(self):
        rows = [("nce1-NCE-aaaaaaaa", 10, 0.1), ("nce1-NCE-bbbbbbbb", 12, 0.97),
                ("nce1-NCE-cccccccc", 10, 0.6), ("nce1-NCE-dddddddd", 3, 0.0),
                ("bp1-basic-airway-AIR-348", 20, 0.1)]
        got = classify(rows)
        self.assertEqual(got["aaaaaaaa"]["signal"], "below_chance")
        self.assertEqual(got["bbbbbbbb"]["signal"], "near_universal")
        self.assertEqual(set(got), {"aaaaaaaa", "bbbbbbbb"})

    def test_only_below_chance_is_pulled(self):
        signals = classify([("nce1-NCE-aaaaaaaa", 10, 0.1), ("nce1-NCE-bbbbbbbb", 12, 0.97)])
        skip = pulls(signals, ["aaaaaaaa-1111", "bbbbbbbb-2222", "eeeeeeee-3333"])
        self.assertEqual(list(skip), ["aaaaaaaa-1111"])
        self.assertIn("below chance", skip["aaaaaaaa-1111"])


if __name__ == "__main__":
    unittest.main()
