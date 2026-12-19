import collections
import unittest
from blueprint_plan import blueprint_jobs
from item_board_quality_v2 import classification


class BlueprintPlanTests(unittest.TestCase):
    def test_nce_batch_follows_official_domain_weights(self):
        jobs = blueprint_jobs("NCE", 100)
        self.assertEqual(len(jobs), 100)
        counts = collections.Counter(job["domain"] for job in jobs)
        self.assertEqual(counts, {"I": 20, "II": 20, "III": 35, "IV": 25})

    def test_see_batch_is_even_across_domains(self):
        counts = collections.Counter(job["domain"] for job in blueprint_jobs("SEE", 50))
        self.assertEqual(sorted(counts.values()), [12, 12, 13, 13])

    def test_every_job_has_a_valid_classification(self):
        for job in blueprint_jobs("NCE", 100):
            classification(job["domain"], job["section"], job["objective"])

    def test_domain_and_section_filters(self):
        jobs = blueprint_jobs("NCE", 25, domain="II", section="C")
        self.assertEqual({(j["domain"], j["section"]) for j in jobs}, {("II", "C")})
        self.assertEqual(len({j["objective"] for j in jobs}), 4)

    def test_rejects_unclassifiable_requests(self):
        with self.assertRaises(ValueError):
            blueprint_jobs("NCE", 25, domain="III", section="A")
        with self.assertRaises(ValueError):
            blueprint_jobs("ABC", 25)


if __name__ == "__main__":
    unittest.main()


class BankCoverageOrderTests(unittest.TestCase):
    def test_least_covered_objectives_come_first(self):
        from blueprint_plan import blueprint_jobs
        plain = [j["objective"] for j in blueprint_jobs("NCE", 4, domain="II", section="C")]
        counts = {code: 10 for code in plain[:2]}
        ordered = [j["objective"] for j in blueprint_jobs("NCE", 4, domain="II", section="C", bank_counts=counts)]
        self.assertFalse(set(plain[:2]) & set(ordered[:2]))
        self.assertEqual(len(ordered), 4)


class FillTargetTests(unittest.TestCase):
    def test_fill_skips_full_domains_and_favors_the_furthest_behind(self):
        import random, collections
        from blueprint_plan import fill_jobs
        jobs = fill_jobs("NCE", 20, {"I": 300, "II": 290, "III": 100, "IV": 0}, {}, 300, rng=random.Random(3))
        by = collections.Counter(j["domain"] for j in jobs)
        self.assertEqual(len(jobs), 20)
        self.assertNotIn("I", by)
        self.assertLessEqual(by.get("II", 0), 10)
        self.assertGreater(by["IV"], by.get("II", 0))

    def test_fill_returns_nothing_at_target(self):
        from blueprint_plan import fill_jobs
        self.assertEqual(fill_jobs("NCE", 20, {d: 300 for d in ("I", "II", "III", "IV")}, {}, 300), [])
