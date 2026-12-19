import unittest

from corroborate_approved_v2 import corroborate_approved

ENV = {"AI_CROSS_BOOK_OPT_IN": "true", "AI_CONFIRM_FLAGS_OPT_IN": "true"}
ROW = ("d1", "Topic", {"stem": "S", "key": ["A"]}, {"stages": {"schema": {"status": "pass"}}},
       [{"passage_id": "p1", "textbook_id": "t1"}])


class Cursor:
    def __init__(self, conn): self.conn = conn
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def execute(self, sql, params): self.conn.calls.append((sql, params))
    def fetchall(self): return self.conn.rows


class Conn:
    def __init__(self, rows): self.rows, self.calls, self.commits = rows, [], 0
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def cursor(self): return Cursor(self)
    def commit(self): self.commits += 1


def run(report):
    conn = Conn([ROW])
    out = corroborate_approved(lambda: conn, "owner", ENV, limit=5, reviewer=object(),
                               stage=lambda *a, **k: report, search=lambda *a: [])
    updates = [c for c in conn.calls if "update" in c[0]]
    return out, updates


class CorroborateTests(unittest.TestCase):
    def test_agreeing_book_is_saved_and_question_stays_in_bank(self):
        out, updates = run({"status": "pass", "corroboration": "corroborated", "sources": [
            {"passage_id": "p9", "textbook_id": "t9", "source": "Miller, PDF p. 5", "quote": "q", "relation": "supports"},
            {"passage_id": "p8", "textbook_id": "t8", "source": "Barash, PDF p. 1", "quote": None, "relation": "unrelated"}]})
        self.assertEqual(out, [{"draft_id": "d1", "status": "corroborated", "books": 1}])
        import json
        question, status = json.loads(updates[0][1][1]), updates[0][1][2]
        self.assertEqual((status, question["corroborating_sources"][0]["source"]), ("approved_for_bank", "Miller, PDF p. 5"))

    def test_confirmed_conflict_leaves_the_bank(self):
        out, updates = run({"status": "flag", "corroboration": "conflict", "issues": [{"rule_id": "R-2.9"}], "sources": []})
        self.assertEqual(out[0]["status"], "conflict")
        self.assertEqual(updates[0][1][2], "needs_revision")
        self.assertIn("cross_book_conflict_after_approval", updates[0][1][0])

    def test_provider_outage_writes_nothing(self):
        out, updates = run({"status": "pending", "provider_rule": "PROVIDER_RATE_LIMITED"})
        self.assertEqual((out[0]["status"], updates), ("still_pending", []))

    def test_requires_cross_book_opt_in_and_bounded_limit(self):
        with self.assertRaises(ValueError):
            corroborate_approved(lambda: None, "o", {}, limit=5)
        with self.assertRaises(ValueError):
            corroborate_approved(lambda: None, "o", ENV, limit=50)


if __name__ == "__main__":
    unittest.main()
