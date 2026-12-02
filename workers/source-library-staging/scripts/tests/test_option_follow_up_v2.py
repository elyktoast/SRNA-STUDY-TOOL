import unittest
from unittest.mock import MagicMock, patch

from item_generation_http_v2 import follow_up_missing_option_review


class OptionFollowUpTests(unittest.TestCase):
    saved = {"draft_id": "00000000-0000-4000-8000-000000000001", "status": "needs_revision"}

    def run_follow_up(self, *, eligible, outcome=None, error=None):
        conn = MagicMock()
        draft = {"updated_at": "t1"}
        with patch("item_draft_storage_v2.get_draft", return_value=draft), \
             patch("item_saved_option_review_v2.eligible", return_value=eligible), \
             patch("item_saved_option_review_v2.complete_option_review",
                   side_effect=error, return_value=outcome) as complete, \
             patch("item_batch_acceptance_v2.accept_recovered_draft",
                   return_value={**self.saved, "status": "approved_for_bank"}) as accept:
            result = follow_up_missing_option_review(conn, "owner", dict(self.saved), {"x": "y"}, "secret")
        return result, conn, complete, accept

    def test_ineligible_draft_is_left_alone(self):
        result, conn, complete, accept = self.run_follow_up(eligible=False)
        self.assertEqual(result, self.saved)
        complete.assert_not_called()
        accept.assert_not_called()

    def test_eligible_draft_finishes_its_missing_check_once_then_faces_the_final_gate(self):
        result, conn, complete, accept = self.run_follow_up(eligible=True, outcome={"automated_checks_passed": True})
        self.assertEqual(result["status"], "approved_for_bank")
        self.assertEqual(complete.call_count, 1)
        self.assertEqual(complete.call_args.kwargs["expected_updated_at"], "t1")
        conn.commit.assert_called_once()
        accept.assert_called_once()

    def test_failed_or_unavailable_follow_up_keeps_the_draft_held(self):
        result, conn, complete, accept = self.run_follow_up(eligible=True, outcome={"automated_checks_passed": False})
        self.assertEqual(result, self.saved)
        accept.assert_not_called()
        result, conn, complete, accept = self.run_follow_up(eligible=True, error=TimeoutError("provider"))
        self.assertEqual(result, self.saved)
        conn.rollback.assert_called_once()
        accept.assert_not_called()


if __name__ == "__main__":
    unittest.main()

