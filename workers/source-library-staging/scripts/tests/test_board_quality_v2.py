import copy
import json
import unittest
from unittest.mock import patch
from item_board_quality_v2 import classification, obsolete_issues, editorial, options_only, stamp_checks, CRITERIA, teaching_specificity_issues, verify_counterfactual, classification_mismatch_issues
from item_ai_provider_v2 import make_adapter
from item_generation_screened_v2 import generate_and_screen


def item():
    return {"item_id":"quality-test", "format":"MC", "domain":"III", "section":"H", "objective":"III.H.4",
        "stem":"Which intervention resolves this finding?", "reasoning_level":"application",
        "options":[{"id":x,"text":"Choice "+x,"error_pattern":"misinterprets finding"} for x in "ABCD"],
        "key":["B"], "concept_card":{"misconception":"A possible mistaken interpretation.",
        "counterfactual":"If this finding changed to the alternate finding, the indicated intervention would change."},
        "rationale":{"trap":"Choice A reflects a reversed interpretation."}, "audit":[]}


class BoardQualityTests(unittest.TestCase):
    def test_official_labels_and_unknown_objective_rejection(self):
        self.assertEqual(classification("III","H","III.H.4")["objective_label"], "Difficult airway management")
        self.assertEqual(classification("IV","B","IV.B.4")["objective_label"], "Obesity")
        self.assertEqual(classification("I","B","I.B.4")["objective_label"], "Musculoskeletal")
        for domain, section, objective in [("I","H","III.H.4"),("III","H","III.H.99"),("III","X","III.X.1")]:
            with self.subTest(objective=objective), self.assertRaises(ValueError):
                classification(domain,section,objective)

    def test_clear_topic_conflicts_are_flagged_without_claiming_classification_approval(self):
        q=item();q["stem"]="Which agent is nontriggering for malignant hyperthermia?"
        self.assertEqual(classification_mismatch_issues(q)[0]["candidate_objective"],"I.B.4")
        q.update(domain="I",section="B",objective="I.B.4")
        self.assertEqual(classification_mismatch_issues(q),[])
        q.update(domain="III",section="H",objective="III.H.4")
        q["stem"]="How do succinylcholine and malignant hyperthermia relate?"
        self.assertEqual(classification_mismatch_issues(q),[])

    def test_worded_equation_requires_page_image_verification(self):
        from item_text_checks import check
        q=item()
        for claim in ("Compliance is calculated as pressure divided by volume.",
                      "Compliance is calculated as (plateau pressure-PEEP)/tidal volume.",
                      "Compliance is calculated from plateau pressure minus PEEP."):
            q["concept_card"]["mechanism"]=claim
            self.assertIn("R-8.5",{i["rule_id"] for i in check(q)},claim)
        q["numbers_verified_against_page_image"]=True
        self.assertNotIn("R-8.5",{i["rule_id"] for i in check(q)})

        q["numbers_verified_against_page_image"]=False;q["concept_card"]["mechanism"]="Interpret the change in the measured components."
        q["evidence"]=[{"excerpt":"Pressure divided by volume in an indexed source is not authored text."}]
        self.assertNotIn("R-8.5",{i["rule_id"] for i in check(q)})

    def test_pressure_values_are_not_certified_by_text_only_generation(self):
        from item_text_checks import check
        q=item()
        for pressure in ("30 cm H2O", "30\u202fcm\u202fH₂O", "90 mmHg"):
            # A pressure asserted in an answer choice needs a source.
            q["options"]=[dict(o) for o in q["options"]]
            q["options"][1]["text"]="Plateau above "+pressure
            self.assertIn("R-8.5",{i["rule_id"] for i in check(q)})
            # The same value given as a case finding in the stem is the scenario, not a sourced fact.
            q["stem"]="The measured pressure is "+pressure+". Which finding fits?"
            q["options"][1]["text"]="Plateau above "+pressure
            self.assertNotIn("R-8.5",{i["rule_id"] for i in check(q)})
            q["stem"]="Which finding fits?"
        q=item()
        q["stem"]="Static compliance is normal while dynamic compliance is reduced. Which finding fits?"
        q["evidence"]=[{"excerpt":"Pressure was 30 cm H2O in this source."}]
        self.assertNotIn("R-8.5",{i["rule_id"] for i in check(q)})

    def test_obsolete_authored_content_rejected_without_censoring_sources(self):
        q=item();q["evidence"]=[{"excerpt":"Halothane and ranitidine appear in an old source."}]
        self.assertEqual(obsolete_issues(q),[])
        for field in ("stem","rationale","concept_card"):
            bad=copy.deepcopy(q)
            if field=="stem": bad[field]="Is halothane acceptable?"
            else: bad[field]["extra"]="Use ranitidine."
            self.assertEqual(obsolete_issues(bad)[0]["rule_id"],"R-8.4")
        q["stem"]="In this explicitly historical case, halothane was used."
        self.assertEqual(obsolete_issues(q),[])

    def test_editorial_checks_have_complete_independent_coverage_and_no_key(self):
        seen=[]
        def reviewer(payload):
            seen.append(payload)
            return {"checks":{k:"flag" if k in ("counterfactual","trap") else "pass" for k in CRITERIA},
                    "counterfactual_test":None, "findings":[{"criterion":"counterfactual","reason":"This is a restatement."},
                                {"criterion":"trap","reason":"The stated error does not lead to the distractor."}]}
        result=editorial(item(),reviewer)
        self.assertEqual(result["status"],"flag")
        self.assertEqual({i["rule_id"] for i in result["issues"]},{"R-5.3","R-9"})
        self.assertNotIn("key",seen[0]);self.assertNotIn("error_pattern",json.dumps(seen[0]))
        self.assertFalse(result["can_publish"])

    def test_missing_or_inconsistent_editorial_judgments_stay_pending(self):
        for response in ({"checks":{},"findings":[]},
                         {"checks":{k:"flag" for k in CRITERIA},"findings":[]},
                         {"checks":{k:"pass" for k in CRITERIA},"findings":[],"can_publish":True}):
            self.assertEqual(editorial(item(),lambda p:response)["status"],"pending")

    def test_options_only_trials_hide_stem_key_rationale_and_remap_shuffle(self):
        q=item();seen=[]
        def shuffle(options): options.reverse()
        def reviewer(payload):
            seen.append(payload)
            # Original B is C after reverse and fresh relabeling.
            return {"key":["C"]}
        result=options_only(q,reviewer,shuffle=shuffle)
        self.assertEqual(result["status"],"flag");self.assertEqual(result["key_guesses"],5)
        self.assertEqual(len(seen),5)
        for payload in seen:
            self.assertNotIn("stem",payload);self.assertNotIn("key",payload)
            self.assertNotIn("rationale",payload);self.assertNotIn("error_pattern",json.dumps(payload))
        self.assertEqual(q,item())

    def test_binomial_threshold_and_incomplete_trials(self):
        for guesses, expected in ((["B","B","B","B","A"],"flag"),(["B","B","B","A","A"],"pass")):
            iterator=iter(guesses)
            result=options_only(item(),lambda p:{"key":[next(iterator)]},shuffle=lambda x:None)
            self.assertEqual(result["status"],expected)
        result=options_only(item(),lambda p:{"key":["Z"]},shuffle=lambda x:None)
        self.assertEqual(result["status"],"pending");self.assertEqual(result["completed_trials"],0)

    def test_adapter_rejects_answer_or_stem_leakage_before_transport(self):
        calls=[]
        adapter=make_adapter(endpoint="https://provider.example/v1",api_key="test",model="independent",
            owner_opt_in=True,transport=lambda **kw:calls.append(kw))
        request={"step":"options_only_review","rules_version":"2.0","auto_publish":False,
                 "independent":True,"format":"MC","select_count":1,
                 "options":[{"id":x,"text":x} for x in "ABCD"]}
        for extra in ({"key":["B"]},{"stem":"Revealing question"},{"independent":False}):
            with self.subTest(extra=extra),self.assertRaises(ValueError): adapter({**request,**extra})
        self.assertEqual(calls,[])

    def test_incomplete_options_review_records_safe_diagnostic_without_retry(self):
        calls=[]
        def reviewer(payload):
            calls.append(payload)
            return {"key":["A"]} if len(calls) <= 3 else {"key":["Z"], "private":"source text"}
        result=options_only(item(),reviewer,shuffle=lambda x:None)
        self.assertEqual(len(calls),4)
        self.assertEqual(result["status"],"pending")
        self.assertEqual(result["completed_trials"],3)
        self.assertEqual(result["review_error"],"INVALID_OPTIONS_ONLY_RESPONSE")
        self.assertNotIn("source text",json.dumps(result))

    def test_options_review_error_categories_do_not_echo_exception_messages(self):
        class Failure(RuntimeError): pass
        for rule, expected in (("PROVIDER_RATE_LIMIT","PROVIDER_RATE_LIMIT"),
                               ("private provider content","REVIEW_RESPONSE_INVALID")):
            error=Failure("secret response text");error.rule=rule
            def reviewer(payload): raise error
            result=options_only(item(),reviewer,shuffle=lambda x:None)
            self.assertEqual(result["review_error"],expected)
            self.assertEqual(result["completed_trials"],0)
            self.assertEqual(result["status"],"pending")
            self.assertNotIn("secret",json.dumps(result))
            self.assertNotIn("private provider",json.dumps(result))

    def test_restated_counterfactual_and_generic_trap_cannot_receive_a_pass(self):
        q=item();q["concept_card"]["counterfactual"]="The original correct answer remains appropriate."
        q["rationale"]["trap"]="A learner may select the wrong intervention."
        result=editorial(q,lambda p:{"checks":{k:"pass" for k in CRITERIA},"findings":[],"counterfactual_test":None})
        self.assertEqual(result["status"],"flag")
        self.assertEqual(set(result["deterministic_rules"]),{"R-5.3","R-9"})
        self.assertEqual(result["model_flagged_rules"],[])

    def test_specificity_guard_does_not_claim_semantic_verification(self):
        q=item()
        self.assertEqual(teaching_specificity_issues(q),[])
        q["rationale"]["trap"]="Option B may tempt a learner."
        self.assertIn("R-9",{i["rule_id"] for i in teaching_specificity_issues(q)})
        # A named wrong option is necessary, but the independent model must still
        # reject incoherent reasoning even when the surface form is complete.
        q["rationale"]["trap"]="Option A follows from an incoherent inference."
        response={"checks":{k:"flag" if k=="trap" else "pass" for k in CRITERIA},
                  "findings":[{"criterion":"trap","reason":"The inference leads to another choice."}], "counterfactual_test":None}
        self.assertEqual(editorial(q,lambda p:response)["status"],"flag")

    def test_editorial_adapter_satisfies_json_mode_provider_contract(self):
        calls=[]
        def transport(**kwargs):
            body=kwargs["body"]
            self.assertIn("json",json.dumps(body["messages"]).lower())
            self.assertEqual(body["max_tokens"],1800)
            calls.append(body)
            return {"choices":[{"message":{"content":json.dumps({"checks":{k:"pass" for k in CRITERIA},"findings":[],"counterfactual_test":{"from_text":"this finding","to_text":"the alternate finding","expected_key":["C"]}})}}]}
        adapter=make_adapter(endpoint="https://provider.example/v1",api_key="test",model="independent",owner_opt_in=True,transport=transport)
        result=editorial(item(),adapter,counterfactual_reviewer=lambda p:{"item_id":p["item_id"],"key":["C"]})
        self.assertEqual(result["status"],"pass")
        self.assertNotIn("key",json.loads(calls[0]["messages"][1]["content"]))

    def test_canonical_author_edit_still_requires_independent_editorial_and_blind_passes(self):
        q=item()
        q["concept_card"]["counterfactual"]='If "this finding" is replaced by "the alternate finding", the best response changes to option(s) C.'
        response={"checks":{k:"pass" for k in CRITERIA},"findings":[],"counterfactual_test":None}
        calls=[]
        def blind(payload):
            calls.append(payload)
            self.assertNotIn("key",payload)
            self.assertNotIn("concept_card",payload)
            self.assertEqual(payload["stem"],"Which intervention resolves the alternate finding?")
            return {"item_id":payload["item_id"],"key":["C"]}
        report=editorial(q,lambda p:response,counterfactual_reviewer=blind)
        self.assertEqual(report["status"],"pass")
        self.assertEqual(len(calls),1)
        self.assertEqual(report["counterfactual_verification"]["proposal_source"],"canonical_teaching_edit")
        wrong=editorial(q,lambda p:response,counterfactual_reviewer=lambda p:{"item_id":p["item_id"],"key":["B"]})
        self.assertEqual(wrong["status"],"flag")
        rejected=copy.deepcopy(response)
        rejected["checks"]["counterfactual"]="flag"
        rejected["findings"]=[{"criterion":"counterfactual","reason":"The replacement is not clinically meaningful."}]
        calls.clear()
        self.assertEqual(editorial(q,lambda p:rejected,counterfactual_reviewer=blind)["status"],"flag")
        self.assertEqual(calls,[])
        q["concept_card"]["counterfactual"]+=" Additional clinical assertion."
        self.assertEqual(editorial(q,lambda p:response,counterfactual_reviewer=blind)["status"],"flag")
        self.assertEqual(calls,[])

    def test_qwen_editorial_uses_a_bounded_budget_and_keeps_the_key_hidden(self):
        calls=[]
        def transport(**kwargs):
            calls.append(kwargs)
            response={"checks":{k:"pass" for k in CRITERIA},"findings":[],"counterfactual_test":None}
            return {"choices":[{"message":{"content":json.dumps(response)}}]}
        adapter=make_adapter(endpoint="https://provider.example/v1",api_key="test",model="qwen/qwen3.8-27b",owner_opt_in=True,transport=transport)
        editorial(item(),adapter)
        self.assertEqual(calls[0]["body"]["max_tokens"],1000)
        payload=json.loads(calls[0]["body"]["messages"][1]["content"])
        self.assertNotIn("key",payload)
        self.assertNotIn("rationale",payload)

    def test_counterfactual_requires_an_anchored_edit_and_a_different_key(self):
        proposal={"from_text":"this finding","to_text":"the alternate finding","expected_key":["C"]}
        calls=[]
        def blind(payload):
            calls.append(payload)
            return {"item_id":payload["item_id"],"key":["C"]}
        for change in ({"expected_key":["B"]},{"from_text":"not in stem"},{"to_text":"this finding"},{"expected_key":["Z"]}):
            self.assertEqual(verify_counterfactual(item(),{**proposal,**change},blind)["status"],"flag")
        self.assertEqual(calls,[])
        result=verify_counterfactual(item(),proposal,blind)
        self.assertEqual(result["status"],"pass")
        self.assertNotIn("key",calls[0]);self.assertNotIn("rationale",calls[0]);self.assertNotIn("concept_card",calls[0])
        self.assertEqual(calls[0]["stem"],"Which intervention resolves the alternate finding?")

    def test_counterfactual_same_or_ambiguous_blind_answer_fails_and_outage_stays_pending(self):
        proposal={"from_text":"this finding","to_text":"the alternate finding","expected_key":["C"]}
        for answer in (["B"],["A","C"]):
            result=verify_counterfactual(item(),proposal,lambda p:{"item_id":p["item_id"],"key":answer})
            self.assertEqual(result["status"],"flag")
            diagnostic=result["issues"][0]
            self.assertEqual(diagnostic["stem_change"],{k:proposal[k] for k in ("from_text","to_text")})
            self.assertEqual(diagnostic["expected_key"],["C"])
            self.assertEqual(diagnostic["independent_key"],answer)
            self.assertEqual(set(diagnostic),{"rule_id","field","message","stem_change","expected_key","independent_key"})
        def unavailable(p): raise TimeoutError("private")
        self.assertEqual(verify_counterfactual(item(),proposal,unavailable)["status"],"pending")
        self.assertEqual(verify_counterfactual(item(),proposal,lambda p:{"key":["C"]})["status"],"pending")

    def test_standalone_stem_and_unverified_concentration_guards(self):
        from item_text_checks import check
        q=item();q["stem"]="Which strategy addresses the cause described in the source?"
        q["options"][[o["id"] for o in q["options"]].index(q["key"][0])]["text"]="Give 40% oxygen"
        rules={i["rule_id"] for i in check(q)}
        self.assertTrue({"R-4.2","R-8.5"}.issubset(rules))
        q=item();q["stem"]="Which source of bleeding explains this finding?"
        self.assertNotIn("R-4.2",{i["rule_id"] for i in check(q)})

    def test_intervention_option_cannot_contain_its_own_rationale(self):
        from item_text_checks import check
        q=item();q["options"][0]["text"]="Applying the intervention to improve the measured outcome"
        self.assertIn("R-6.9",{i["rule_id"] for i in check(q)})
        q["options"][0]["text"]="Decreased first variable with increased second variable"
        self.assertNotIn("R-6.9",{i["rule_id"] for i in check(q)})

    def test_server_self_check_does_not_inherit_forged_passes(self):
        q=item();q["self_check"]={"rules_checked":["EVERYTHING"],"human_approved":True}
        report={"stages":{"blind_model":{"status":"pass","issues":[]},
            "editorial_quality":{"status":"flag","issues":[{"rule_id":"R-5.3"}]},
            "duplicates":{"status":"pending","issues":[]}},
            "rewrite_original_issues":[{"rule_id":"R-5.3"}]}
        result=stamp_checks(q,report)
        self.assertEqual(result["self_check"]["blind_solve"],"pass")
        self.assertEqual(result["self_check"]["rule_results"]["R-12.9"],"pending")
        self.assertEqual(result["self_check"]["failed_then_fixed"],[])
        self.assertNotIn("EVERYTHING",result["self_check"]["rules_checked"])
        self.assertFalse(result["self_check"]["human_approved"])
        self.assertTrue(q["self_check"]["human_approved"])

    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.generate_one")
    def test_live_review_overlaps_duplicate_lookup_and_keeps_all_reports(self, generate, intake):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier
        item = {"item_id": "new", "format": "MC", "status": "draft"}
        generate.return_value = {"item": item, "schema_issues": []}
        intake.return_value = {"draft_reviews": [{"status": "draft", "screening": {"stages": {}}}]}
        ready = Barrier(3, timeout=3)
        report = {"status": "pass", "issues": [], "can_publish": False,
                  "human_review_required": True, "clinical_truth_verified": False}

        def source_review(candidate):
            ready.wait()
            return dict(report)

        def editorial_review(candidate):
            ready.wait()
            return {"editorial_quality": dict(report), "options_only": dict(report)}

        def semantic_lookup(candidate):
            ready.wait()
            return {"embedding": [1.0], "neighbors": [], "search_complete": True, "index_id": "test"}

        with ThreadPoolExecutor(max_workers=3) as executor:
            result = generate_and_screen(lambda payload: {}, mode="NCE", domain="III", section="H",
                objective="III.H.4", item_id="new", evidence=[{"passage_id": "p1",
                "textbook_id": "t1", "excerpt": "Source"}], semantic_lookup=semantic_lookup,
                explanation_review=source_review, quality_review=editorial_review,
                review_executor=executor)
        stages = result["screening"]["stages"]
        self.assertTrue(all(stages[key]["status"] == "pass" for key in
                            ("explanation_evidence", "editorial_quality", "options_only")))
        self.assertFalse(result["can_publish"])

    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.attempt_once")
    @patch("item_generation_screened_v2.generate_one")
    def test_quality_failure_uses_one_repair_and_fresh_quality_recheck(self,generate,repair,intake):
        q={"item_id":"new","format":"MC","status":"draft"}
        generate.return_value={"item":q,"schema_issues":[]}
        repair.return_value={"item":{**q,"fixed":True},"issues":[],"rewrite_attempts":1}
        intake.side_effect=lambda *a,**kw:{"draft_reviews":[{"status":"draft","screening":{"stages":{}}}]}
        calls=[]
        base={"issues":[],"can_publish":False,"human_review_required":True,"clinical_truth_verified":False}
        def quality(candidate):
            calls.append(candidate)
            return {"editorial_quality":{**base,"status":"pass" if candidate.get("fixed") else "flag",
                "issues":[] if candidate.get("fixed") else [{"rule_id":"R-5.3","message":"Restatement"}]},
                "options_only":{**base,"status":"pass"}}
        result=generate_and_screen(lambda p:{},mode="NCE",domain="III",section="H",objective="III.H.4",item_id="new",
            evidence=[{"passage_id":"p1","textbook_id":"t1","excerpt":"Source","pdf_page_start":1}],
            quality_review=quality,review_repair=lambda p:{})
        self.assertEqual(len(calls),2);repair.assert_called_once()
        self.assertEqual(result["screening"]["rewrite_attempts_used"],1)
        self.assertEqual(result["screening"]["stages"]["editorial_quality"]["status"],"pass")
        self.assertFalse(result["can_publish"])


class LevelRequirementTests(unittest.TestCase):
    def test_application_slot_rated_recall_goes_to_hardening(self):
        from item_board_quality_v2 import level_issue
        issue = level_issue("application", "recall")
        self.assertEqual(issue["rule_id"], "R-1.3")
        self.assertIn("clinical case", issue["message"])
        self.assertIsNone(level_issue("application", "application"))
        self.assertIsNone(level_issue("recall", "recall"))
        self.assertIsNone(level_issue(None, "recall"))


if __name__=="__main__": unittest.main()


class EnforcedLevelTests(unittest.TestCase):
    def test_application_enforced_only_when_recall_reaches_the_ceiling(self):
        from item_mc_batch_v2 import enforced_level
        self.assertIsNone(enforced_level([], "application"))
        self.assertIsNone(enforced_level(["recall", "application", "application"], "application"))
        # Three recall questions are free in a small batch; a fourth starts enforcement.
        self.assertIsNone(enforced_level(["recall", "recall", "recall", "application"], "application"))
        self.assertEqual(enforced_level(["recall"] * 4 + ["application"], "application"), "application")
        self.assertEqual(enforced_level(["recall"] * 4 + ["application"] * 6, "application"), "application")
        self.assertIsNone(enforced_level(["recall"] * 4 + ["application"] * 8, "application"))
        self.assertIsNone(enforced_level(["recall", "recall"], "recall"))


class RecallRoomTests(unittest.TestCase):
    def test_easy_question_counts_as_recall_while_there_is_room(self):
        import item_board_quality_v2 as q
        base = {"status": "flag", "issues": [{"rule_id": "R-1.4", "field": "stem", "message": "Too easy"}],
                "checks": {}, "weak_solver": {}}
        audit = {"status": "pass", "issues": [], "difficulty": 3, "reasoning_level": "application"}
        orig_editorial, orig_audit = q._editorial, q.audit
        q._editorial = lambda *a, **k: dict(base)
        q.audit = lambda item, auditor: audit
        try:
            kept = q.editorial({}, None, auditor=object(), recall_room=True)
            held = q.editorial({}, None, auditor=object(), recall_room=False)
        finally:
            q._editorial, q.audit = orig_editorial, orig_audit
        self.assertEqual((kept["status"], kept["counted_as"]), ("pass", "recall"))
        self.assertTrue(kept["weak_solver"]["kept_as_recall"])
        self.assertEqual(held["status"], "flag")


if __name__ == "__main__":
    unittest.main()
