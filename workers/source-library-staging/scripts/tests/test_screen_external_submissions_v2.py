import unittest

import screen_external_submissions_v2 as intake
from build_question_evidence import evidence_from_passages
from run_grounded_generation_v2 import _cited_passage_ids

OWNER = "11111111-1111-4111-8111-111111111111"
P1 = "22222222-2222-4222-8222-222222222222"
P2 = "33333333-3333-4333-8333-333333333333"
BOOK = "44444444-4444-4444-8444-444444444444"
ITEM = {"format": "MC", "mode": "NCE", "domain": "II", "section": "B", "objective": "II.B.1",
        "evidence": [{"passage_id": P1}], "distractor_evidence": {"B": {"passage_ids": [P2, P1]}}}


class Cursor:
    def __init__(self, conn):
        self.conn = conn

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def execute(self, sql, params):
        self.conn.sql.append((sql, params))

    def fetchall(self):
        return self.conn.rows

    def fetchone(self):
        return self.conn.queue.pop(0) if self.conn.queue else None


class Conn:
    def __init__(self, rows=(), queue=()):
        self.rows, self.queue, self.sql, self.commits, self.rollbacks = list(rows), list(queue), [], 0, 0

    def cursor(self):
        return Cursor(self)

    def commit(self):
        self.commits += 1

    def rollback(self):
        self.rollbacks += 1

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def passage_row(pid):
    return (pid, BOOK, "Book.pdf", 10, 10, "Teaching text " + pid, "Heading", "10th")


class EvidenceFromPassagesTests(unittest.TestCase):
    def test_cited_ids_cover_key_and_distractors(self):
        self.assertEqual(_cited_passage_ids(ITEM), [P1, P2, P1])

    def test_packet_uses_exactly_the_cited_passages_in_order(self):
        conn = Conn(rows=[passage_row(P2), passage_row(P1)])
        packet = evidence_from_passages(conn, OWNER, "Topic", [P1, P2, P1])
        self.assertEqual([s["passage_id"] for s in packet["sources"]], [P1, P2])
        self.assertTrue(packet["can_generate_grounded_questions"])
        sql, params = conn.sql[0]
        self.assertIn("t.status = 'ready'", sql)
        self.assertEqual(params, ([P1, P2], OWNER))

    def test_unknown_or_foreign_passage_fails(self):
        with self.assertRaises(ValueError):
            evidence_from_passages(Conn(rows=[passage_row(P1)]), OWNER, "Topic", [P1, P2])
        with self.assertRaises(ValueError):
            evidence_from_passages(Conn(), OWNER, "Topic", ["not-a-uuid"])
        with self.assertRaises(ValueError):
            evidence_from_passages(Conn(), OWNER, "Topic", [])


class ScreenSubmissionTests(unittest.TestCase):
    def run_one(self, accepted_status):
        calls = {}

        def execute(conn, args, environ, **kw):
            calls["args"], calls["kw"] = args, kw
            return {"item": ITEM, "screening": {"stages": {"editorial_quality": {
                        "status": "failed", "issues": [{"message": "Too easy"}]}}},
                    "save_payload": {"question": ITEM}}

        def save(conn, payload):
            calls["saved_owner"] = payload["owner_uid"]
            return {"draft_id": "d1", "status": "pending_review"}

        def accept(conn, *, owner_uid, saved, result, duplicate_check):
            return {**saved, "status": accepted_status}

        conn = Conn(rows=[(P1, BOOK), (P2, "55555555-5555-4555-8555-555555555555")])
        out = intake.screen_submission(conn, OWNER, ("s1", "claude-chat", "Topic", ITEM), {}, "x",
                                       execute=execute, save=save, accept=accept,
                                       duplicate_checker=lambda *a: (lambda *b: False),
                                       semantic_lookup_factory=lambda c, o, b: ("lookup", o, b))
        return calls, out

    def test_submission_runs_every_check_without_rewrite_and_is_stored(self):
        calls, (status, draft_id, summary) = self.run_one("approved_for_bank")
        self.assertEqual((status, draft_id), ("accepted", "d1"))
        self.assertIs(calls["kw"]["external_candidate"], ITEM)
        self.assertEqual(calls["kw"]["external_author"], "claude-chat")
        self.assertEqual(calls["args"].objective, "II.B.1")
        self.assertEqual((calls["args"].textbook_id, calls["args"].item_id), (BOOK, "s1"))
        self.assertEqual(calls["kw"]["semantic_lookup"], ("lookup", OWNER, BOOK))
        self.assertEqual(calls["args"].textbook_ids, [BOOK, "55555555-5555-4555-8555-555555555555"])
        self.assertEqual(calls["saved_owner"], OWNER)

    def test_held_submission_reports_reasons(self):
        _calls, (status, _d, summary) = self.run_one("needs_revision")
        self.assertEqual(status, "held")
        self.assertEqual(summary["stages"], {"editorial_quality": ["Too easy"]})

    def test_missing_classification_is_rejected(self):
        with self.assertRaises(ValueError):
            intake._args(OWNER, "Topic", {"format": "MC", "mode": "NCE"})


class ScreenPendingTests(unittest.TestCase):
    def test_bad_submission_fails_and_queue_continues(self):
        conn = Conn(queue=[("s1", "claude-chat", "T", ITEM), ("s2", "claude-chat", "T", ITEM), None])

        def screen(c, owner, row, env, secret):
            if row[0] == "s1":
                raise ValueError("Every cited passage must be indexed")
            return "accepted", "d2", {"draft_status": "approved_for_bank", "stages": {}}

        out = intake.screen_pending(lambda: conn, OWNER, {}, "x", limit=3, screen=screen)
        self.assertEqual([o["status"] for o in out], ["failed", "accepted"])

    def test_outage_requeues_and_stops(self):
        conn = Conn(queue=[("s1", "claude-chat", "T", ITEM)])

        def screen(*a):
            raise RuntimeError("reviewer down")

        out = intake.screen_pending(lambda: conn, OWNER, {}, "x", limit=2, screen=screen)
        self.assertEqual(out[0]["status"], "requeued")
        self.assertIn("status='submitted'", conn.sql[-1][0])

    def test_limit_is_bounded(self):
        with self.assertRaises(ValueError):
            intake.screen_pending(lambda: Conn(), OWNER, {}, "x", limit=6)


if __name__ == "__main__":
    unittest.main()


class LoadSubmissionFileTests(unittest.TestCase):
    def test_file_rows_are_labelled_and_reloads_skip_queued_labels(self):
        import json, os, tempfile
        import load_external_submissions_v2 as loader
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "batch-a.json")
            with open(path, "w") as h:
                json.dump([{"topic": "T", "item": ITEM}], h)
            records = loader.rows(path, "claude-chat")
        self.assertEqual(records[0][2], "batch-a Q1")
        conn = Conn()
        conn.cursor = lambda: type("C", (Cursor,), {"rowcount": 0})(conn)
        self.assertEqual(loader.load(conn, records), 0)
        self.assertIn("where not exists", conn.sql[0][0])

    def test_non_mc_entries_are_rejected(self):
        import json, os, tempfile
        import load_external_submissions_v2 as loader
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "bad.json")
            with open(path, "w") as h:
                json.dump([{"topic": "T", "item": {"format": "SA"}}], h)
            with self.assertRaises(ValueError):
                loader.rows(path, "claude-chat")


class RoutingTests(unittest.TestCase):
    def test_container_dispatcher_routes_the_new_generation_paths(self):
        import os
        here = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        with open(os.path.join(here, "source_review_wsgi_v2.py"), encoding="utf-8") as h:
            source = h.read()
        for path in ("/generation/screen-external", "/generation/blueprint-plan"):
            self.assertIn('"' + path + '"', source)


class ExternalItemIdTests(unittest.TestCase):
    def test_external_question_takes_the_run_item_id(self):
        from run_grounded_generation_v2 import _external_ready
        ready = _external_ready({**ITEM, "item_id": None, "evidence": []}, [], "s1")
        self.assertEqual(ready["item_id"], "s1")


class CrossBookRecheckTests(unittest.TestCase):
    def setUp(self):
        self.screening = {"stages": {"schema": {"status": "pass"}, "cross_book": {"status": "pending"},
                                     "human_review": {"status": "pending"}},
                          "pending_verifications": ["cross_book"], "screening_complete": False}
        self.row = ("d1", "Topic", ITEM, self.screening, [{"passage_id": P1, "textbook_id": BOOK}])

    def run_recheck(self, report, accepted=True):
        conn = Conn(rows=[self.row])
        seen = {}
        def accept(c, *, owner_uid, saved, result, duplicate_check):
            seen["screening"] = result["screening"]
            return {**saved, "status": "approved_for_bank" if accepted else "pending_review",
                    **({} if accepted else {"acceptance_hold": "repeats a question already in the bank"})}
        out = intake.recheck_cross_book(lambda: conn, OWNER, {"AI_CROSS_BOOK_OPT_IN": "true"}, "x",
                                        reviewer=lambda p: None, stage=lambda *a, **k: report,
                                        accept=accept, duplicate_checker=lambda *a: None)
        return out, conn, seen

    def test_passing_recheck_completes_screening_and_accepts(self):
        out, conn, seen = self.run_recheck({"status": "pass", "issues": [], "corroboration": "single_source"})
        self.assertEqual(out[0]["status"], "approved_for_bank")
        self.assertTrue(seen["screening"]["screening_complete"])
        self.assertNotIn("pending_verifications", seen["screening"])
        self.assertIn("status = %s", conn.sql[1][0])
        self.assertEqual(conn.sql[1][1][2], "pending_review")

    def test_still_pending_changes_nothing(self):
        out, conn, _ = self.run_recheck({"status": "pending", "issues": [], "provider_rule": "PROVIDER_RATE_LIMIT"})
        self.assertEqual(out, [{"draft_id": "d1", "status": "still_pending", "provider_rule": "PROVIDER_RATE_LIMIT"}])
        self.assertEqual(len(conn.sql), 1)

    def test_conflict_stays_held_and_hold_reasons_are_reported(self):
        out, conn, _ = self.run_recheck({"status": "flag", "issues": [{"rule_id": "R-2.9"}]})
        self.assertEqual(out[0]["status"], "needs_revision")
        out, _, _ = self.run_recheck({"status": "pass", "issues": []}, accepted=False)
        self.assertEqual(out[0]["acceptance_hold"], "repeats a question already in the bank")

    def test_waiting_query_only_takes_drafts_clean_except_cross_book(self):
        self.assertIn("k not in ('cross_book', 'human_review')", intake.WAITING_SQL)
        with self.assertRaises(ValueError):
            intake.recheck_cross_book(lambda: Conn(), OWNER, {}, "x")
