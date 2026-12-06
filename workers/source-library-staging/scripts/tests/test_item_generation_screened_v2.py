import sys
import unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from item_generation_screened_v2 import generate_and_screen

ARGS = dict(mode="NCE", domain="III", section="H", objective="III.H.4",
            evidence=[{"passage_id": "p1", "textbook_id": "t1",
                       "excerpt": "Trusted source", "pdf_page_start": 12}],
            item_id="new-1")

class ScreenedGenerationTests(unittest.TestCase):
    @patch("item_generation_screened_v2.generate_one")
    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.validate_complete_item",return_value=[])
    @patch("item_generation_screened_v2.reconcile",return_value=[])
    @patch("item_generation_screened_v2.answer_evidence_check",return_value=[])
    def test_one_source_rewrite_also_receives_existing_wording_defect(self, answers, reconcile_, schema, intake, generate):
        import copy
        item={"format":"MC","status":"draft","key":["A"],"options":[{"id":"A","text":"one two three four five six seven eight"},{"id":"B","text":"short option"}]}
        generate.return_value={"item":item,"schema_issues":[{"rule_id":"R-2.5","message":"Source mismatch"}]}
        intake.return_value={"draft_reviews":[{"status":"draft","screening":{"stages":{}}}]}
        calls=[]
        def rewrite(request):
            calls.append(request)
            revised=copy.deepcopy(request['item'])
            revised['options'][1]['text']='one different choice with sufficient similar length now'
            return revised
        result=generate_and_screen(lambda request:{},**ARGS,rewrite=rewrite)
        self.assertEqual(len(calls),1)
        self.assertEqual({i['rule_id'] for i in calls[0]['issues']},{'R-2.5','R-6.8'})
        self.assertEqual(result['rewrite_attempts_used'],1)
        self.assertEqual(result['item']['key'],['A'])
        self.assertEqual(result['item']['options'][0]['text'],item['options'][0]['text'])
        self.assertFalse(result['can_publish'])

    @patch("item_generation_screened_v2.intake")
    def test_real_three_step_generator_hands_off_to_screening(self, intake):
        from test_item_standard_v2 import sample
        calls = []
        def adapter(request):
            calls.append(request["step"])
            if request["step"] == "concept_card":
                return dict(objective="III.H.4", mechanism="m", relevance="r",
                            misconception="x", counterfactual="y", evidence_ids=["p1"])
            if request["step"] == "item_draft":
                draft = sample()
                draft["evidence"] = [{"textbook_id": "t1", "passage_id": "p1",
                                      "pdf_page": 12, "excerpt": "Trusted source"}]
                draft["distractor_evidence"] = {
                    option["id"]: {
                        "verdict": "supports_key" if option["id"] == "A" else "refutes_distractor",
                        "passage_ids": ["p1"],
                        "explanation": "Linked to trusted indexed passage",
                    } for option in draft["options"]
                }
                return draft
            return dict(core_concept="a", why_key_wins="b", trap="c",
                        distractor_breakdown={"A": "correct", "B": "wrong", "C": "wrong", "D": "wrong"})
        intake.return_value = {"draft_reviews": [{"status": "draft",
                                                  "screening": {"stages": {"human_review": {"status": "pending"}}}}]}
        result = generate_and_screen(adapter, **ARGS)
        self.assertEqual(calls, ["concept_card", "item_draft", "rationale"])
        self.assertEqual(result["generator_issues"], [], result["generator_issues"])
        intake.assert_called_once()
        self.assertIsNotNone(result["screening"])
        submitted = intake.call_args.args[0]["questions"][0]
        self.assertEqual(submitted["item_id"], "new-1")
        self.assertEqual(submitted["status"], "draft")
        self.assertEqual(submitted["evidence"][0]["pdf_page"], 12)
        self.assertEqual(intake.call_args.kwargs["passages"]["p1"]["text"], "Trusted source")
        self.assertTrue(result["requires_human_review"])
        self.assertFalse(result["can_publish"])
        self.assertFalse(result["database_writes"])

    @patch("item_generation_screened_v2.attempt_once")
    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.generate_one")
    def test_failed_screening_repairs_once_and_rescreens(self, generate, intake, repair):
        original = {"item_id": "new-1", "status": "draft"}
        revised = {"item_id": "new-1", "status": "draft", "stem": "repaired"}
        generate.return_value = {"item": original, "schema_issues": []}
        failure = {"rule_id": "R-12.4", "message": "Ambiguous distractor"}
        proof = {"status":"pass", "stem_change":{"from_text":"Original condition.", "to_text":"Alternate condition."},
                 "expected_key":["B"], "independent_key":["B"]}
        intake.side_effect = [
            {"draft_reviews": [{"status": "needs_editorial_review",
                                "screening": {"stages": {
                                    "evidence": {"status": "fail", "issues": [failure]},
                                    "editorial_quality": {"status":"pass", "issues":[], "counterfactual_verification":proof},
                                    "duplicates": {"status": "pending", "issues": []},
                                    "blind_model": {"status": "pending", "issues": []}}}}]},
            {"draft_reviews": [{"status": "draft", "screening": {"stages": {
                "evidence": {"status": "pass", "issues": []},
                "duplicates": {"status": "pending", "issues": []},
                "blind_model": {"status": "pending", "issues": []}}}}]},
        ]
        repair.return_value = {"item": revised, "issues": [], "rewrite_attempts": 1}
        result = generate_and_screen(None, **ARGS, review_repair=lambda request: revised)
        self.assertEqual(result["item"], revised)
        self.assertEqual(result["rewrite_attempts_used"], 1)
        self.assertEqual(result["screening"]["rewrite_attempts_allowed"], 0)
        self.assertEqual(intake.call_count, 2)
        generate.assert_called_once()
        repair.assert_called_once()
        self.assertEqual(repair.call_args.kwargs["counterfactual_proof"],proof)
        self.assertFalse(result["can_publish"])

    @patch("item_generation_screened_v2.attempt_once")
    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.generate_one")
    def test_rewrite_reembeds_revised_stem_instead_of_reusing_original_vectors(self,generate,intake,repair):
        original={'item_id':'new-1','status':'draft','stem':'Original synthetic case'}
        revised={**original,'stem':'Revised synthetic case'}
        generate.return_value={'item':original,'schema_issues':[]}
        failure={'rule_id':'R-12.4','message':'Ambiguous distractor'}
        intake.side_effect=[{'draft_reviews':[{'status':'needs_editorial_review','screening':{'stages':{
            'evidence':{'status':'fail','issues':[failure]},'duplicates':{'status':'pass','issues':[]}}}}]},
            {'draft_reviews':[{'status':'draft','screening':{'stages':{
            'evidence':{'status':'pass','issues':[]},'duplicates':{'status':'pass','issues':[]}}}}]}]
        repair.return_value={'item':revised,'issues':[],'rewrite_attempts':1}
        seen=[]
        def lookup(item):
            seen.append(item['stem'])
            return {'embedding':[1.0,0.0] if len(seen)==1 else [0.0,1.0],
                    'neighbors':[],'search_complete':True,'index_id':'trusted-index'}
        result=generate_and_screen(None,**ARGS,semantic_lookup=lookup,review_repair=lambda request:revised)
        self.assertEqual(seen,[original['stem'],revised['stem']])
        self.assertEqual(intake.call_args_list[0].kwargs['embeddings']['new-1'],[1.0,0.0])
        self.assertEqual(intake.call_args_list[1].kwargs['embeddings']['new-1'],[0.0,1.0])
        self.assertEqual(result['rewrite_attempts_used'],1)
        self.assertEqual(result['screening']['rewrite_attempts_allowed'],0)
        repair.assert_called_once();generate.assert_called_once()
        self.assertFalse(result['can_publish'])

    @patch("item_generation_screened_v2.attempt_once")
    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.generate_one")
    def test_rewrite_cannot_inherit_supplied_vectors_without_a_fresh_lookup(self,generate,intake,repair):
        original={'item_id':'new-1','status':'draft','stem':'Original synthetic case'}
        revised={**original,'stem':'Revised synthetic case'}
        generate.return_value={'item':original,'schema_issues':[]}
        failure={'rule_id':'R-12.4','message':'Ambiguous distractor'}
        intake.side_effect=[{'draft_reviews':[{'status':'needs_editorial_review','screening':{'stages':{
            'evidence':{'status':'fail','issues':[failure]},'duplicates':{'status':'pass','issues':[]}}}}]},
            {'draft_reviews':[{'status':'draft','screening':{'stages':{
            'evidence':{'status':'pass','issues':[]},'duplicates':{'status':'pass','issues':[]}}}}]}]
        repair.return_value={'item':revised,'issues':[],'rewrite_attempts':1}
        result=generate_and_screen(None,**ARGS,embedding=[1.0,0.0],neighbors=[],review_repair=lambda request:revised)
        self.assertIsNone(intake.call_args_list[1].kwargs['embeddings'])
        self.assertIsNone(intake.call_args_list[1].kwargs['neighbors'])
        self.assertEqual(result['screening']['stages']['duplicates']['status'],'pending')
        self.assertFalse(result['can_publish'])

    @patch("item_generation_screened_v2.attempt_once")
    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.generate_one")
    def test_pending_review_does_not_trigger_repair(self, generate, intake, repair):
        generate.return_value = {"item": {"item_id": "new-1"}, "schema_issues": []}
        intake.return_value = {"draft_reviews": [{"status": "draft",
            "screening": {"stages": {"evidence": {"status": "pending", "issues": []},
                                     "duplicates": {"status": "pending", "issues": []},
                                     "blind_model": {"status": "pending", "issues": []}}}}]}
        generate_and_screen(None, **ARGS, review_repair=lambda request: {})
        repair.assert_not_called()

    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.generate_one")
    def test_no_semantic_index_never_counts_as_duplicate_pass(self, generate, intake):
        generate.return_value = {"item": {"item_id": "new-1"}, "schema_issues": []}
        intake.return_value = {"draft_reviews": [{"status": "draft", "screening": {
            "stages": {"duplicates": {"status": "pass", "issues": []},
                       "blind_model": {"status": "pending", "issues": []}},
            "screening_complete": True}}]}
        result = generate_and_screen(None, **ARGS)
        self.assertEqual(result["screening"]["stages"]["duplicates"]["status"], "pending")
        self.assertIn("duplicates", result["screening"]["pending_verifications"])
        self.assertFalse(result["screening"]["screening_complete"])
        self.assertFalse(result["can_publish"])

    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.generate_one")
    def test_pending_verifications_are_explicit(self, generate, intake):
        generate.return_value = {"item": {"item_id": "new-1"}, "schema_issues": []}
        intake.return_value = {"draft_reviews": [{
            "status": "draft", "screening": {
                "stages": {
                    "evidence": {"status": "pass", "issues": []},
                    "duplicates": {"status": "pending", "issues": []},
                    "blind_model": {"status": "pending", "issues": []},
                    "human_review": {"status": "pending", "issues": []},
                }
            }
        }]}
        result = generate_and_screen(None, **ARGS)
        self.assertEqual(result["screening"]["pending_verifications"],
                         ["duplicates", "blind_model"])
        self.assertFalse(result["screening"]["screening_complete"])
        self.assertFalse(result["can_publish"])

    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.generate_one")
    def test_post_generation_semantic_lookup_passes_vectors(self, generate, intake):
        item = {"item_id": "new-1", "stem": "Test"}
        generate.return_value = {"item": item, "schema_issues": []}
        intake.return_value = {"draft_reviews": [{
            "status": "draft", "screening": {"stages": {
                "duplicates": {"status": "pass", "issues": []},
                "blind_model": {"status": "pending", "issues": []}}}}]}
        seen = []
        def lookup(candidate):
            seen.append(candidate)
            return {"embedding": [1.0, 0.0], "neighbors": [
                {"item_id": "existing-1", "embedding": [0.9, 0.1]}],
                "search_complete": True, "index_id": "staging-v1"}
        result = generate_and_screen(None, **ARGS, semantic_lookup=lookup)
        self.assertEqual(seen, [item])
        self.assertEqual(intake.call_args.kwargs["embeddings"]["new-1"], [1.0, 0.0])
        self.assertEqual(intake.call_args.kwargs["neighbors"][0]["item_id"], "existing-1")
        self.assertFalse(result["can_publish"])

    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.generate_one")
    def test_batch_duplicate_is_held_before_any_paid_review_or_repair(self, generate, intake):
        from concurrent.futures import ThreadPoolExecutor
        item = {"item_id": "new-1", "stem": "Test"}
        generate.return_value = {"item": item, "schema_issues": []}
        def stages(duplicate):
            return {"draft_reviews": [{"status": "draft", "screening": {"stages": {
                "duplicates": ({"status": "flag", "issues": [{"rule_id": "R-12.9", "message": "Potential semantic duplicate"}]}
                               if duplicate else {"status": "pass", "issues": []}),
                "blind_model": {"status": "pending", "issues": []}}}}]}
        lookup = lambda candidate: {"embedding": [1.0, 0.0], "neighbors": [], "search_complete": True, "index_id": "i"}
        called = []
        def reviewer(name):
            def run(*args, **kwargs):
                called.append(name)
                raise RuntimeError("not reached in this test")
            return run
        with ThreadPoolExecutor(max_workers=3) as pool:
            intake.return_value = stages(True)
            result = generate_and_screen(None, **ARGS, semantic_lookup=lookup,
                explanation_review=reviewer("explanation"), quality_review=reviewer("quality"),
                review_repair=reviewer("repair"), review_executor=pool, hold_duplicates_before_review=True)
        self.assertEqual(called, [])
        screening = result["screening"]
        self.assertEqual(screening["held_before_review"], "duplicate")
        for name in ("explanation_evidence", "editorial_quality", "options_only"):
            self.assertEqual(screening["stages"][name]["status"], "pending")
            self.assertEqual(screening["stages"][name]["reason"], "not_run_after_duplicate")
        self.assertEqual(screening["pending_verifications"], ["explanation_evidence", "editorial_quality", "options_only"])
        self.assertEqual(result["generator_issues"][0]["rule_id"], "R-12.9")
        self.assertFalse(result["can_publish"])
        # A distinct draft runs every review, and without the flag a
        # duplicate keeps the existing complete screening.
        for duplicate, hold in ((False, True), (True, False)):
            called.clear()
            intake.return_value = stages(duplicate)
            with ThreadPoolExecutor(max_workers=3) as pool:
                result = generate_and_screen(None, **ARGS, semantic_lookup=lookup,
                    explanation_review=reviewer("explanation"), quality_review=reviewer("quality"),
                    review_executor=pool, hold_duplicates_before_review=hold)
            self.assertEqual(sorted(called), ["explanation", "quality"])
            self.assertNotIn("held_before_review", result["screening"])

    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.generate_one")
    def test_semantic_lookup_failure_remains_pending(self, generate, intake):
        generate.return_value = {"item": {"item_id": "new-1"}, "schema_issues": []}
        intake.return_value = {"draft_reviews": [{
            "status": "draft", "screening": {"stages": {
                "duplicates": {"status": "pass", "issues": []},
                "blind_model": {"status": "pending", "issues": []}}}}]}
        def unavailable(item):
            raise RuntimeError("search unavailable")
        result = generate_and_screen(None, **ARGS, semantic_lookup=unavailable)
        self.assertEqual(result["screening"]["stages"]["duplicates"]["status"], "pending")
        self.assertIn("duplicates", result["screening"]["pending_verifications"])
        self.assertFalse(result["can_publish"])

    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.generate_one")
    def test_incomplete_semantic_search_never_passes(self, generate, intake):
        generate.return_value = {"item": {"item_id": "new-1"}, "schema_issues": []}
        intake.return_value = {"draft_reviews": [{"status": "draft",
            "screening": {"stages": {"duplicates": {"status": "pass"},
                                      "blind_model": {"status": "pending"}}}}]}
        def lookup(item):
            return {"embedding": [1.0, 0.0], "neighbors": [],
                    "search_complete": False, "index_id": "staging-v1"}
        result = generate_and_screen(None, **ARGS, semantic_lookup=lookup)
        self.assertEqual(result["screening"]["stages"]["duplicates"]["status"], "pending")
        self.assertIn("duplicates", result["screening"]["pending_verifications"])
        self.assertFalse(result["can_publish"])

    @patch("item_generation_screened_v2.generate_one")
    def test_partial_semantic_inputs_rejected_before_paid_generation(self, generate):
        with self.assertRaisesRegex(ValueError, "both candidate embedding and neighbors"):
            generate_and_screen(None, **ARGS, embedding=[0.1, 0.2])
        with self.assertRaisesRegex(ValueError, "both candidate embedding and neighbors"):
            generate_and_screen(None, **ARGS, neighbors=[])
        generate.assert_not_called()

    @patch("item_generation_screened_v2.generate_one")
    def test_reviewer_same_model_rejected_early(self, generate):
        with self.assertRaises(ValueError):
            generate_and_screen(None, **ARGS, blind_reviewer=lambda request: {},
                                generator_model_id="same", reviewer_model_id="same")
        generate.assert_not_called()

    @patch("item_generation_screened_v2.attempt_once")
    @patch("item_generation_screened_v2.generate_one")
    def test_optional_rewrite_is_bounded_and_revalidated(self, generate, attempt):
        original = {"item_id": "new-1", "status": "draft"}
        generate.return_value = {"item": original,
                                 "schema_issues": [{"rule_id": "R-2.5", "message": "citation"}]}
        attempt.return_value = {"item": original,
                                "issues": [{"rule_id": "R-2.5", "message": "still missing"}],
                                "rewrite_attempts": 1}
        result = generate_and_screen(None, **ARGS, rewrite=lambda request: original)
        attempt.assert_called_once()
        self.assertTrue(callable(attempt.call_args.args[3]))
        self.assertEqual(result["next_state"], "needs_source_review")
        self.assertFalse(result["can_publish"])

    @patch("item_generation_screened_v2.generate_one")
    def test_generator_issues_block_intake(self, generate):
        generate.return_value = {"item": {"item_id": "new-1"},
                                 "schema_issues": [{"rule_id": "R-2.5", "message": "bad citation"}]}
        result = generate_and_screen(None, **ARGS)
        self.assertIsNotNone(result["screening"])
        self.assertFalse(result["screening"]["can_publish"])
        self.assertIn("blind_model", result["screening"]["pending_verifications"])
        self.assertEqual(result["next_state"], "needs_source_review")
        self.assertFalse(result["can_publish"])
    @patch("item_generation_screened_v2.generate_one")
    def test_clang_failure_is_editorial_not_source(self, generate):
        generate.return_value = {"item": {"item_id": "new-1"},
                                 "schema_issues": [{"rule_id": "R-12.4", "message": "Clang detected"}]}
        result = generate_and_screen(None, **ARGS)
        self.assertEqual(result["next_state"], "needs_editorial_review")
        self.assertEqual(result["screening"]["stages"]["evidence"]["status"], "pending")

    @patch("item_generation_screened_v2.generate_one")
    def test_all_five_formats_reject_invalid_generator_output_before_screening(self, generate):
        for format_name in ("MC", "MS", "SA", "DD", "HS"):
            with self.subTest(format=format_name):
                generate.return_value = {
                    "item": {"item_id": "new-1", "format": format_name},
                    "schema_issues": [{"rule_id": "R-17", "message": "unsupported source"}],
                }
                result = generate_and_screen(None, **ARGS, format=format_name)
                self.assertEqual(generate.call_args.kwargs["format"], format_name)
                self.assertEqual(result["next_state"], "needs_source_review")
                self.assertIsNotNone(result["screening"])
                self.assertFalse(result["screening"]["can_publish"])
                self.assertTrue(result["requires_human_review"])
                self.assertFalse(result["can_publish"])
                self.assertFalse(result["database_writes"])

    @patch("item_generation_screened_v2.attach_blind")
    @patch("item_generation_screened_v2.blind_review")
    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.generate_one")
    def test_explicit_blind_reviewer_handoff(self, generate, intake, blind, attach):
        item = {"item_id": "new-1", "stem": "Clinical question"}
        generated_screening = {"stages": {"blind_model": {"status": "pending"},
                                          "human_review": {"status": "pending"}}}
        generate.return_value = {"item": item, "schema_issues": []}
        intake.return_value = {"draft_reviews": [{"status": "draft",
                                                 "screening": generated_screening}]}
        blind.return_value = {"status": "pass", "issues": []}
        attach.return_value = {"next_state": "draft", "stages": generated_screening["stages"],
                               "can_publish": False}
        reviewer = lambda request: {"choice": "A"}
        result = generate_and_screen(None, **ARGS, blind_reviewer=reviewer,
                                     generator_model_id="generator-v1",
                                     reviewer_model_id="reviewer-v2")
        blind.assert_called_once_with(item, reviewer, generator_model_id="generator-v1",
                                      reviewer_model_id="reviewer-v2")
        attach.assert_called_once_with(generated_screening, blind.return_value)
        self.assertEqual(result["screening"]["next_state"], "draft")
        self.assertFalse(result["screening"]["can_publish"])
        self.assertFalse(result["can_publish"])

    @patch("item_generation_screened_v2.blind_review", side_effect=RuntimeError("offline"))
    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.generate_one")
    def test_blind_outage_keeps_unpublished_draft(self, generate, intake, blind):
        generate.return_value = {"item": {"item_id": "new-1"}, "schema_issues": []}
        intake.return_value = {"draft_reviews": [{
            "status": "draft", "screening": {"stages": {
                "blind_model": {"status": "pending", "issues": []},
                "human_review": {"status": "pending", "issues": []}}}}]}
        result = generate_and_screen(None, **ARGS, blind_reviewer=lambda request: {},
                                     generator_model_id="generator-v1",
                                     reviewer_model_id="reviewer-v2")
        self.assertEqual(result["item"]["item_id"], "new-1")
        self.assertIn("blind_model", result["screening"]["pending_verifications"])
        self.assertFalse(result["screening"]["screening_complete"])
        self.assertFalse(result["can_publish"])

    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.generate_one")
    def test_clean_generator_routes_to_screening(self, generate, intake):
        generate.return_value = {"item": {"item_id": "new-1"}, "schema_issues": []}
        intake.return_value = {"draft_reviews": [{"status": "draft",
                                                 "screening": {"stages": {"human_review": {"status": "pending"}}}}]}
        result = generate_and_screen(None, **ARGS)
        self.assertEqual(result["next_state"], "draft")
        self.assertFalse(result["can_publish"])
        self.assertEqual(intake.call_args.kwargs["passages"]["p1"]["text"], "Trusted source")

if __name__ == "__main__":
    unittest.main()


class MalformedTextTests(unittest.TestCase):
    def test_foreign_script_and_truncated_choices_are_flagged(self):
        from item_text_checks import malformed_text_issues
        base = {"format": "MC", "stem": "A case. Which finding?", "key": ["A"],
                "options": [{"id": k, "text": "Complete parallel phrase " + k} for k in "ABCD"]}
        self.assertEqual(malformed_text_issues(base), [])
        greek = {**base, "options": [{"id": "A", "text": "Alpha-1 (α1) receptor blockade"}] + base["options"][1:]}
        self.assertEqual(malformed_text_issues(greek), [])
        mixed = {**base, "options": [{"id": "A", "text": "Presynaptic 受体 blockade"}] + base["options"][1:]}
        self.assertEqual([i["rule_id"] for i in malformed_text_issues(mixed)], ["R-15.2"])
        for ending in ("Blockade of the", "Increased release of", "Fade during tetanus,"):
            cut = {**base, "options": [{"id": "A", "text": ending}] + base["options"][1:]}
            with self.subTest(ending=ending):
                self.assertIn("mid-phrase", malformed_text_issues(cut)[0]["message"])

    @patch("item_generation_screened_v2.attempt_once")
    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.generate_one")
    def test_text_flags_alone_keep_the_rewrite_for_after_review(self, generate, intake, attempt):
        item = {"format": "MC", "stem": "A case. Which?", "key": ["A"],
                "options": [{"id": "A", "text": "Blockade of the"}] + [{"id": k, "text": "Option " + k} for k in "BCD"]}
        generate.return_value = {"item": item, "schema_issues": []}
        intake.return_value = {"draft_reviews": [{"status": "draft", "screening": {"stages": {
            "deterministic_text": {"status": "flag", "issues": [{"rule_id": "R-15.2", "message": "x"}]}}}}]}
        attempt.return_value = {"issues": [{"rule_id": "R-15.2"}], "rewrite_attempts": 1, "item": item}
        generate_and_screen(None, **ARGS, rewrite=lambda request: item, review_repair=lambda request: item)
        # Exactly one rewrite, spent after screening with the text flag included.
        self.assertEqual(attempt.call_count, 1)
        self.assertIn("R-15.2", [i["rule_id"] for i in attempt.call_args.args[1]])


class RepairReuseTests(unittest.TestCase):
    @patch("item_generation_screened_v2.attempt_once")
    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.generate_one")
    def test_repair_rerun_sends_the_first_explanation_report_as_prior(self, generate, intake, attempt):
        item = {"format": "MC", "stem": "Case?", "key": ["A"], "options": []}
        revised = {**item, "stem": "Case?", "rationale": {"trap": "edited"}}
        generate.return_value = {"item": item, "schema_issues": []}
        intake.return_value = {"draft_reviews": [{"status": "draft", "screening": {"stages": {}}}]}
        attempt.return_value = {"issues": [], "rewrite_attempts": 1, "item": revised}
        flagged = {"status": "flag", "issues": [{"rule_id": "R-2.4", "field": "rationale.trap", "message": "x"}],
                   "can_publish": False, "clinical_truth_verified": False, "human_review_required": True}
        calls = []
        def explanation(candidate, prior=None):
            calls.append((candidate, prior))
            return flagged
        explanation.accepts_prior = True
        generate_and_screen(None, **ARGS, explanation_review=explanation, review_repair=lambda r: revised)
        self.assertEqual(len(calls), 2)
        self.assertIsNone(calls[0][1])
        self.assertEqual(calls[1], (revised, (item, flagged)))
        # Callables without the marker keep the single-argument contract.
        calls.clear()
        plain = lambda candidate: (calls.append(candidate), flagged)[1]
        generate_and_screen(None, **ARGS, explanation_review=plain, review_repair=lambda r: revised)
        self.assertEqual(calls, [item, revised])

    @patch("item_generation_screened_v2.attach_blind")
    @patch("item_generation_screened_v2.blind_review")
    @patch("item_generation_screened_v2.attempt_once")
    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.generate_one")
    def test_repair_keeps_passing_blind_and_cue_judgments_on_unchanged_choices(
            self, generate, intake, attempt, blind, attach):
        options = [{"id": k, "text": "Choice " + k} for k in "ABCD"]
        item = {"format": "MC", "stem": "Case?", "key": ["A"], "options": options}
        explained = {**item, "rationale": {"trap": "edited"}}
        recast = {**item, "options": [{"id": "A", "text": "Choice A"}] + [
            {"id": k, "text": "New " + k} for k in "BCD"]}
        flag = {"status": "flag", "issues": [{"rule_id": "R-2.4", "field": "rationale.trap", "message": "x"}],
                "can_publish": False, "clinical_truth_verified": False, "human_review_required": True}
        ok = {"status": "pass", "issues": [], "can_publish": False,
              "clinical_truth_verified": False, "human_review_required": True}
        cue = {"status": "flag", "issues": [{"rule_id": "R-12.2", "message": "cue"}],
               "can_publish": False, "clinical_truth_verified": False, "human_review_required": True}

        def screening(*args, **kwargs):
            return {"draft_reviews": [{"status": "draft", "screening": {"stages": {
                "blind_model": {"status": "pending", "issues": []}}}}]}
        def attached(screen, blind_result):
            stages = {**screen["stages"], "blind_model": blind_result}
            return {**screen, "stages": stages, "next_state": "draft"}
        intake.side_effect = screening
        attach.side_effect = attached
        blind.side_effect = [ok, flag]
        for revised, expect_blind_calls, expect_cue in ((explained, 1, "pass"), (recast, 2, "flag")):
            with self.subTest(changed_choices=revised is recast):
                blind.reset_mock()
                blind.side_effect = [ok, {**flag, "issues": [{"rule_id": "R-12.1", "message": "x"}]}]
                generate.return_value = {"item": item, "schema_issues": []}
                attempt.return_value = {"issues": [], "rewrite_attempts": 1, "item": revised}
                quality = iter([{"editorial_quality": flag, "options_only": ok},
                                {"editorial_quality": ok, "options_only": cue}])
                result = generate_and_screen(
                    None, **ARGS, blind_reviewer=lambda request: {}, generator_model_id="g",
                    reviewer_model_id="r", quality_review=lambda candidate: next(quality),
                    review_repair=lambda request: revised)
                self.assertEqual(blind.call_count, expect_blind_calls)
                stages = result["screening"]["stages"]
                self.assertEqual(stages["options_only"]["status"], expect_cue)
                self.assertEqual(stages["blind_model"]["status"], "pass" if revised is explained else "flag")

    @patch("item_generation_screened_v2.answer_evidence_check", return_value=[])
    @patch("item_generation_screened_v2.reconcile", return_value=[])
    @patch("item_generation_screened_v2.validate_complete_item", return_value=[])
    @patch("item_generation_screened_v2.attempt_once")
    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.generate_one")
    def test_repair_check_includes_deterministic_text_rules(self, generate, intake, attempt, *_):
        item = {"format": "MC", "stem": "A case. Which?", "key": ["A"],
                "options": [{"id": k, "text": "Plausible choice " + k} for k in "ABCD"]}
        generate.return_value = {"item": item, "schema_issues": []}
        intake.return_value = {"draft_reviews": [{"status": "draft", "screening": {"stages": {
            "editorial_quality": {"status": "flag", "issues": [{"rule_id": "R-5.3", "message": "x"}]}}}}]}
        attempt.return_value = {"issues": [{"rule_id": "R-6.10"}], "rewrite_attempts": 1, "item": item}
        generate_and_screen(None, **ARGS, review_repair=lambda request: item)
        verify = attempt.call_args.args[3]
        self.assertEqual(verify(item), [])
        absolute = {**item, "options": item["options"][:3] + [{"id": "D", "text": "Used only when absent"}]}
        self.assertIn("R-6.10", [issue["rule_id"] for issue in verify(absolute)])

    @patch("item_generation_screened_v2.attach_blind")
    @patch("item_generation_screened_v2.blind_review")
    @patch("item_generation_screened_v2.attempt_once")
    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.generate_one")
    def test_explanation_only_follow_up_keeps_locked_judgments(self, generate, intake, attempt, blind, attach):
        options = [{"id": k, "text": "Choice " + k} for k in "ABCD"]
        card = {"misconception": "m", "counterfactual": "c"}
        item = {"format": "MC", "stem": "Case?", "key": ["A"], "options": options,
                "concept_card": card, "rationale": {"trap": "Option B", "why_key_wins": "w0"}}
        repaired = {**item, "rationale": {**item["rationale"], "why_key_wins": "w1"}}
        explained = {**item, "rationale": {**item["rationale"], "why_key_wins": "w2"}}
        moved = {**explained, "options": options[:3] + [{"id": "D", "text": "New D"}]}
        def report(status, field=None):
            issues = [{"rule_id": "R-2.4", "field": field, "message": "x"}] if status == "flag" else []
            return {"status": status, "issues": issues, "can_publish": False,
                    "clinical_truth_verified": False, "human_review_required": True}
        ok = report("pass")
        intake.side_effect = lambda *a, **k: {"draft_reviews": [{"status": "draft", "screening": {"stages": {
            "blind_model": {"status": "pending", "issues": []}}}}]}
        attach.side_effect = lambda screen, b: {**screen, "stages": {**screen["stages"], "blind_model": b},
                                                "next_state": "draft"}
        from concurrent.futures import ThreadPoolExecutor
        for executor, follow_up, accepted in ((None, explained, True), (None, moved, False),
                                              (ThreadPoolExecutor(4), explained, True)):
            with self.subTest(locked_fields_kept=accepted, executor=executor is not None):
                blind.reset_mock(); blind.side_effect = [ok, ok, ok]
                generate.return_value = {"item": item, "schema_issues": []}
                attempt.side_effect = [{"issues": [], "rewrite_attempts": 1, "item": repaired},
                                       {"issues": [], "rewrite_attempts": 1, "item": follow_up}]
                quality_calls = []
                def quality(candidate):
                    quality_calls.append(candidate)
                    return {"editorial_quality": report("flag", "objective") if len(quality_calls) == 1 else ok,
                            "options_only": ok}
                seen = []
                def explanation(candidate, prior=None):
                    seen.append(candidate)
                    return report("flag", "rationale.why_key_wins") if len(seen) < 3 else ok
                explanation.accepts_prior = True
                result = generate_and_screen(None, **ARGS, blind_reviewer=lambda r: {}, generator_model_id="g",
                                             reviewer_model_id="r", quality_review=quality,
                                             explanation_review=explanation, review_repair=lambda r: follow_up,
                                             review_executor=executor)
                self.assertEqual(attempt.call_count if accepted else 2, 2)
                self.assertTrue(attempt.call_args.kwargs.get("explanation_only"))
                attempt.reset_mock()
                if accepted:
                    stages = result["screening"]["stages"]
                    self.assertEqual(result["item"], explained)
                    self.assertEqual(stages["explanation_evidence"]["status"], "pass")
                    self.assertEqual(stages["editorial_quality"].get("reused_from_prior"), True)
                    self.assertEqual(blind.call_count, 1)          # one solve; both repairs kept the question
                    self.assertEqual(len(quality_calls), 2)        # no third editorial sample
                    self.assertEqual(result["screening"]["explanation_repair"]["used"], 1)
                    self.assertEqual(result["screening"]["rewrite_attempts_used"], 1)
                else:
                    self.assertEqual(result["item"], repaired)
                    self.assertEqual(result["screening"]["stages"]["explanation_evidence"]["status"], "flag")
