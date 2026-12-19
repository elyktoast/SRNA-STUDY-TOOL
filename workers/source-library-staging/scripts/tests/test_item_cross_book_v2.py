import unittest
from types import SimpleNamespace

import item_cross_book_v2 as xb
from run_grounded_generation_v2 import _cross_book

ITEM = {"format": "MC", "stem": "A 50-year-old is supine. When does closing capacity exceed FRC?",
        "key": ["B"], "options": [{"id": "A", "text": "Age 65"}, {"id": "B", "text": "Age 45"},
                                  {"id": "C", "text": "Age 30"}, {"id": "D", "text": "Never"}],
        "rationale": {"why_key_wins": "Supine, closing capacity exceeds FRC at about 45."}}
CITED = [{"passage_id": "p-cited", "textbook_id": "book-1"}]
MILLER = {"passage_id": "p2", "textbook_id": "book-2", "filename": "Miller.pdf", "pdf_page_start": 1266, "rank": 0.9,
          "excerpt": "causing airway closure above FRC in upright subjects (>65 years) and in supine subjects (>45 years)."}
BARASH = {"passage_id": "p3", "textbook_id": "book-3", "filename": "Barash.pdf", "pdf_page_start": 2738, "rank": 0.5,
          "excerpt": "Closing capacity typically exceeds functional residual capacity in the mid-60s."}


def searcher(*batches):
    calls = []
    def search_many(owner, requests):
        calls.append(requests)
        return [list(batches)] + [[] for _ in requests[1:]]
    return search_many, calls


class CrossBookTests(unittest.TestCase):
    def test_search_skips_cited_passages_and_prefers_other_books(self):
        same_book = {**BARASH, "passage_id": "p4", "textbook_id": "book-1", "rank": 5}
        search_many, calls = searcher({**MILLER}, same_book, {"passage_id": "p-cited", "textbook_id": "book-1", "rank": 9})
        found = xb.other_book_passages(search_many, "owner", ITEM, "Closing capacity", {"p-cited"}, {"book-1"})
        self.assertEqual([p["passage_id"] for p in found], ["p2", "p4"])
        self.assertTrue(all(len(q) <= 200 for q, _ in calls[0]))

    def test_support_with_exact_quote_is_corroborated(self):
        reviewer = lambda req: {"verdicts": [
            {"passage_id": "p2", "relation": "supports", "quote": "in supine subjects (>45 years)", "reason": "Same age supine.", "option_id": None}]}
        report = xb.review(ITEM, [MILLER], reviewer)
        self.assertEqual((report["status"], report["corroboration"]), ("pass", "corroborated"))

    def test_conflict_is_held_with_the_other_book_named(self):
        reviewer = lambda req: {"verdicts": [
            {"passage_id": "p3", "relation": "conflicts", "quote": "exceeds functional residual capacity in the mid-60s",
             "reason": "Gives mid-60s.", "option_id": None}]}
        report = xb.review(ITEM, [BARASH], reviewer)
        self.assertEqual(report["status"], "flag")
        self.assertIn("Barash.pdf, PDF p. 2738", report["issues"][0]["message"])
        self.assertEqual(report["issues"][0]["rule_id"], "R-2.9")

    def test_other_book_backing_a_distractor_is_held(self):
        reviewer = lambda req: {"verdicts": [
            {"passage_id": "p3", "relation": "supports_other", "quote": "exceeds functional residual capacity in the mid-60s",
             "reason": "Barash gives the mid-60s.", "option_id": "A"}]}
        report = xb.review(ITEM, [BARASH], reviewer)
        self.assertEqual(report["status"], "flag")
        self.assertIn("supports choice A", report["issues"][0]["message"])
        bad = lambda req: {"verdicts": [{"passage_id": "p3", "relation": "supports_other", "quote": "x" * 20,
                                         "reason": "r", "option_id": "B"}]}
        # Naming the key as "another choice" is a slip, read as unrelated rather than a conflict.
        self.assertEqual(xb.review(ITEM, [BARASH], bad)["corroboration"], "single_source")

    def test_shape_slips_are_repaired_not_fatal(self):
        slipped = lambda req: {"verdicts": [
            {"passage_id": "p2", "relation": "supports", "quote": "in supine subjects (>45 years)", "reason": "Same."}]}
        report = xb.review(ITEM, [MILLER, BARASH], slipped)
        self.assertEqual((report["status"], report["corroboration"]), ("pass", "corroborated"))
        self.assertEqual([s["relation"] for s in report["sources"]], ["supports", "unrelated"])
        self.assertEqual(xb.review(ITEM, [MILLER], lambda r: {"verdicts": "none"})["status"], "pending")

    def test_invented_quote_cannot_create_a_conflict(self):
        reviewer = lambda req: {"verdicts": [
            {"passage_id": "p3", "relation": "conflicts", "quote": "closing capacity never exceeds FRC at any age",
             "reason": "Invented.", "option_id": None}]}
        report = xb.review(ITEM, [BARASH], reviewer)
        self.assertEqual((report["status"], report["corroboration"]), ("pass", "single_source"))

    def test_missing_verdicts_or_outage_stay_pending(self):
        self.assertEqual(xb.review(ITEM, [MILLER, BARASH], lambda r: {"verdicts": []})["status"], "pending")
        def down(req): raise TimeoutError()
        self.assertEqual(xb.review(ITEM, [MILLER], down)["status"], "pending")

    def test_no_other_book_found_is_single_source(self):
        report = xb.review(ITEM, [], lambda r: self.fail("no call"))
        self.assertEqual((report["status"], report["corroboration"]), ("pass", "single_source"))

    def test_request_shape(self):
        seen = {}
        def reviewer(req):
            seen.update(req)
            return {"verdicts": [{"passage_id": "p2", "relation": "unrelated", "quote": "", "reason": "n/a", "option_id": None}]}
        xb.review(ITEM, [MILLER], reviewer)
        self.assertEqual(seen["step"], "corroboration_review")
        self.assertEqual(seen["claim"]["key_text"], "Age 45")
        self.assertEqual(set(seen["passages"][0]), {"passage_id", "source", "excerpt"})


class RunnerWiringTests(unittest.TestCase):
    def run_stage(self, stages, external=False, env=None):
        result = {"item": ITEM, "screening": {"stages": stages, "next_state": "pending_review"}}
        args = SimpleNamespace(format="MC", topic="Closing capacity", owner_uid="owner")
        evidence = {"sources": CITED}
        import item_cross_book_v2
        original = item_cross_book_v2.cross_book_stage
        item_cross_book_v2.cross_book_stage = lambda item, **kw: {"status": "flag", "issues": [{"rule_id": "R-2.9"}]}
        try:
            _cross_book(None, args, {"AI_CROSS_BOOK_OPT_IN": "true"} if env is None else env, result, evidence, external,
                        lambda a: a, lambda m: (lambda p: {}))
        finally:
            item_cross_book_v2.cross_book_stage = original
        return result["screening"]

    def test_runs_when_clean_and_holds_on_conflict(self):
        screening = self.run_stage({"schema": {"status": "pass"}})
        self.assertEqual(screening["stages"]["cross_book"]["status"], "flag")
        self.assertFalse(screening["screening_complete"])

    def test_generated_question_already_held_skips_the_paid_check(self):
        screening = self.run_stage({"schema": {"status": "pass"}, "editorial_quality": {"status": "flag"}})
        self.assertEqual(screening["stages"]["cross_book"]["reason"], "not_run_after_earlier_hold")

    def test_external_question_always_runs(self):
        screening = self.run_stage({"editorial_quality": {"status": "flag"}}, external=True)
        self.assertEqual(screening["stages"]["cross_book"]["status"], "flag")

    def test_corroborating_books_travel_with_the_question(self):
        result = {"item": ITEM, "screening": {"stages": {"schema": {"status": "pass"}}}}
        import item_cross_book_v2
        original = item_cross_book_v2.cross_book_stage
        item_cross_book_v2.cross_book_stage = lambda item, **kw: {"status": "pass", "issues": [], "corroboration": "corroborated",
            "sources": [{"passage_id": "p2", "textbook_id": "b2", "source": "Miller, PDF p. 1266", "quote": "q",
                         "relation": "supports", "reason": "r", "option_id": None},
                        {"passage_id": "p3", "textbook_id": "b3", "source": "Barash", "quote": None,
                         "relation": "unrelated", "reason": "r", "option_id": None}]}
        try:
            _cross_book(None, SimpleNamespace(format="MC", topic="t", owner_uid="o"), {"AI_CROSS_BOOK_OPT_IN": "true"},
                        result, {"sources": CITED}, False, lambda a: a, lambda m: None)
        finally:
            item_cross_book_v2.cross_book_stage = original
        self.assertEqual(result["item"]["corroborating_sources"],
                         [{"passage_id": "p2", "textbook_id": "b2", "source": "Miller, PDF p. 1266", "quote": "q"}])

    def test_off_without_opt_in(self):
        screening = self.run_stage({"schema": {"status": "pass"}}, env={})
        self.assertNotIn("cross_book", screening["stages"])


class ProviderContractTests(unittest.TestCase):
    def test_provider_accepts_only_the_bounded_request(self):
        from item_ai_provider_v2 import make_adapter
        sent = {}
        def transport(**kw):
            sent.update(kw)
            return {"choices": [{"message": {"content": '{"verdicts": []}'}}]}
        adapter = make_adapter(endpoint="https://api.groq.com/openai/v1/chat/completions", api_key="k",
                               model="openai/gpt-oss-120b", transport=transport, owner_opt_in=True, staging=True)
        good = {"step": "corroboration_review", "rules_version": "2.0", "auto_publish": False, "independent": True,
                "format": "MC", "claim": xb.claim(ITEM),
                "passages": [{"passage_id": "p2", "source": "Miller", "excerpt": "text"}]}
        self.assertEqual(adapter(good), {"verdicts": []})
        self.assertIn("Cross-textbook check", sent["body"]["messages"][0]["content"])
        with self.assertRaises(ValueError):
            adapter({**good, "passages": []})
        with self.assertRaises(ValueError):
            adapter({**good, "approve": True})


if __name__ == "__main__":
    unittest.main()


class DisagreementSheetTests(unittest.TestCase):
    def test_sheet_groups_by_topic_and_names_the_book(self):
        from report_cross_book_conflicts_v2 import sheet
        text = sheet([("Closing capacity", "When supine?", "A", "Mid-60s",
                       {"source": "Miller.pdf, PDF p. 1266", "option_id": "B", "quote": "supine subjects (>45 years)",
                        "reason": "45 supine."})])
        self.assertIn("## Closing capacity", text)
        self.assertIn("Miller.pdf, PDF p. 1266 (backs choice B)", text)
        self.assertEqual(sheet([]), "No textbook disagreements recorded yet.")


class RetryTests(unittest.TestCase):
    def test_one_retry_after_a_transient_failure(self):
        calls = []
        def flaky(req):
            calls.append(1)
            if len(calls) == 1:
                raise RuntimeError("upstream")
            return {"verdicts": [{"passage_id": "p2", "relation": "supports", "quote": "in supine subjects (>45 years)",
                                  "reason": "Same.", "option_id": None}]}
        seen = []
        def flaky2(req):
            seen.append(req.get("fallback"))
            return flaky(req)
        self.assertEqual(xb.review(ITEM, [MILLER], flaky2)["status"], "pass")
        self.assertEqual(seen, [None, True])
