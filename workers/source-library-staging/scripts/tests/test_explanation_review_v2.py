import copy
import unittest
from unittest.mock import patch
from item_explanation_review_v2 import review, fields_for
from item_generation_screened_v2 import generate_and_screen


class ExplanationReviewTests(unittest.TestCase):
    def test_failure_diagnostics_are_bounded_and_never_grant_a_pass(self):
        for message, expected in (("Unknown explanatory source alias", "Unknown explanatory source alias"),
                                  ("private token=secret clinical passage", None)):
            def failed(_):
                raise ValueError(message)
            report=review(self.item,self.sources,failed)
            self.assertEqual(report['status'],'pending')
            self.assertFalse(report['can_publish'])
            self.assertEqual(report['review_error'],expected)
            self.assertEqual(report['exception_type'],'ValueError')
            self.assertNotIn('secret',str(report))

    def test_counterfactual_source_review_checks_clinical_premises_not_answer_letters(self):
        self.item["concept_card"]["counterfactual"]='If "condition X" is replaced by "condition Y", the best response changes to option(s) A.'
        text=next(f["text"] for f in fields_for(self.item) if f["label"]=="concept_card.counterfactual")
        self.assertIn("condition X",text);self.assertIn("condition Y",text)
        self.assertNotIn("option",text)
        self.item["concept_card"]["counterfactual"] += " Additional unsupported clinical assertion."
        text=next(f["text"] for f in fields_for(self.item) if f["label"]=="concept_card.counterfactual")
        self.assertIn("Additional unsupported clinical assertion",text)
        self.assertIn("option(s) A",text)

    def test_reviewer_pass_cannot_turn_source_silence_into_disproof(self):
        self.item["rationale"]["distractor_breakdown"]["A"]="Incorrect because the source does not mention this effect."
        report=review(self.item,self.sources,lambda p:self.response)
        self.assertEqual(report["status"],"flag")
        self.assertIn("rationale.distractor_breakdown.A",[x["field"] for x in report["issues"]])
        self.assertNotIn("rationale.distractor_breakdown.A",[f for g in report["source_support"] for f in g["fields"]])
        self.item["rationale"]["distractor_breakdown"]["A"]="The patient has no evidence of obstruction; the source states the relevant classification."
        self.assertEqual(review(self.item,self.sources,lambda p:self.response)["status"],"pass")

    def test_mixed_citation_scopes_are_separated_before_model_grouping(self):
        self.item["evidence"].append({"passage_id":"p2"})
        self.sources.append({"passage_id":"p2","excerpt":"Second source.\nSeparate evidence statement."})
        self.item["concept_card"]["evidence_ids"]=["p1","p2"]
        self.item["distractor_evidence"]={"A":{"explanation":"Option claim", "passage_ids":["p2"]}}
        calls=[]
        def reviewer(payload):
            calls.append(payload)
            scopes={tuple(f["passage_ids"]) for f in payload["fields"]}
            self.assertEqual(len(scopes),1)
            pid=payload["fields"][0]["passage_ids"][0]
            return {"supported_groups":[{"field_ids":[f["id"] for f in payload["fields"]],
                "quote_refs":[{"passage_id":pid,"span_id":"q1"}]}],"unsupported":[]}
        report=review(self.item,self.sources,reviewer,batch_size=6)
        self.assertEqual(report["status"],"pass")
        self.assertEqual(len(report["checked_fields"]),len(fields_for(self.item)))
        self.assertGreater(len(calls),1)
        self.assertFalse(report["can_publish"])

    def test_compact_scopes_reduce_calls_and_preserve_citation_boundaries(self):
        self.item["evidence"].append({"passage_id": "p2"})
        self.sources.append({"passage_id": "p2", "excerpt": "Another source."})
        self.item["concept_card"]["evidence_ids"] = ["p1"]
        self.item["distractor_evidence"] = {"A": {"explanation": "Option claim", "passage_ids": ["p2"]}}
        calls = []

        def reviewer(payload):
            calls.append(payload)
            return {"supported_groups": [
                {"field_ids": [field["id"]], "quote_refs": [
                    {"passage_id": field["passage_ids"][0], "span_id": "q0"}]}
                for field in payload["fields"]], "unsupported": []}

        sequential = review(self.item, self.sources, reviewer, batch_size=6)
        calls.clear()
        compact = review(self.item, self.sources, reviewer, batch_size=6, compact_scopes=True)
        self.assertEqual((sequential["batch_count"], compact["batch_count"]), (3, 2))
        self.assertEqual(compact["status"], "pass")
        self.assertEqual(compact["source_support"], sequential["source_support"])
        self.assertTrue(any(len({tuple(f["passage_ids"]) for f in p["fields"]}) > 1 for p in calls))

        def wrong_source(payload):
            answer = reviewer(payload)
            for group in answer["supported_groups"]:
                group["quote_refs"][0]["passage_id"] = "p1"
            return answer
        self.assertEqual(review(self.item, self.sources, wrong_source, batch_size=6,
                                compact_scopes=True)["status"], "pending")

    def test_explicit_size_rejection_splits_without_repeating_accepted_fields(self):
        from item_ai_https_transport_v2 import TransportError
        accepted = []
        def reviewer(payload):
            fields = [field["id"] for field in payload["fields"]]
            if len(fields) > 3:
                raise TransportError("PROVIDER_REQUEST_SIZE")
            accepted.extend(fields)
            return {"supported_groups": [{"field_ids": fields, "quote_refs": [
                {"passage_id": "p1", "span_id": "q0"}]}], "unsupported": []}
        report = review(self.item, self.sources, reviewer, batch_size=6, compact_scopes=True)
        self.assertEqual(report["status"], "pass")
        self.assertCountEqual(accepted, self.ids)
        self.assertEqual(report["batch_count"], 3)

    def test_truncated_review_is_split_and_invalid_single_field_is_held(self):
        from item_ai_https_transport_v2 import TransportError
        sizes = []
        def reviewer(payload):
            ids = [field["id"] for field in payload["fields"]]
            sizes.append(len(ids))
            if len(sizes) == 1:
                raise TransportError("PROVIDER_OUTPUT_TRUNCATED")
            return {"supported_groups": [{"field_ids": ids, "quote_refs": [
                {"passage_id": "p1", "span_id": "q0"}]}], "unsupported": []}
        report = review(self.item, self.sources, reviewer, batch_size=6, compact_scopes=True)
        self.assertEqual(report["status"], "pass")
        self.assertEqual(sizes[:3], [6, 3, 3])
        def truncated(payload):
            raise TransportError("PROVIDER_OUTPUT_TRUNCATED")
        report = review(self.item, self.sources, truncated, batch_size=1, compact_scopes=True)
        self.assertEqual(report["status"], "pending")
        self.assertEqual(report["provider_rule"], "PROVIDER_OUTPUT_TRUNCATED")

    def test_missing_quote_rechecks_only_failed_group_and_keeps_citations(self):
        accepted = []
        failed = []
        def reviewer(payload):
            ids = [field["id"] for field in payload["fields"]]
            if len(ids) > 3 and not failed:
                failed.extend(ids)
                raise ValueError("Missing source support")
            accepted.extend(ids)
            return {"supported_groups": [{"field_ids": ids, "quote_refs": [
                {"passage_id": "p1", "span_id": "q0"}]}], "unsupported": []}
        report = review(self.item, self.sources, reviewer, batch_size=6, compact_scopes=True)
        self.assertEqual(report["status"], "pass")
        self.assertCountEqual(accepted, self.ids)
        self.assertTrue(failed)

    def setUp(self):
        self.item = {"evidence":[{"passage_id":"p1"}],
                     "concept_card":{k:"Classification statement" for k in ("mechanism","relevance","misconception","counterfactual")},
                     "rationale":{**{k:"Classification statement" for k in ("core_concept","why_key_wins","trap")},
                                  "distractor_breakdown":{"A":"Classification statement"}}}
        self.sources = [{"passage_id":"p1","excerpt":"Triggering agents.\nVolatile anesthetics."}]
        self.ids = [f["id"] for f in fields_for(self.item)]
        self.response = {"supported_groups":[{"field_ids":self.ids,
                         "quote_refs":[{"passage_id":"p1","span_id":"q1"}]}],"unsupported":[]}

    def test_matching_mc_option_explanations_share_one_source_verdict(self):
        self.item["format"] = "MC"
        text = self.item["rationale"]["distractor_breakdown"]["A"]
        self.item["distractor_evidence"] = {"A": {"passage_ids": ["p1"], "explanation": text}}
        def reviewer(payload):
            fields = payload["fields"]
            self.assertNotIn("distractor_evidence.A", [f["label"] for f in fields])
            flagged = [f["id"] for f in fields if f["label"] == "rationale.distractor_breakdown.A"]
            supported = [f["id"] for f in fields if f["id"] not in flagged]
            return {"supported_groups": [{"field_ids": supported, "quote_refs": [
                {"passage_id": "p1", "span_id": "q1"}]}] if supported else [],
                "unsupported": [{"field_id": fid, "reason": "Unsupported claim"} for fid in flagged]}
        report = review(self.item, self.sources, reviewer, batch_size=4)
        self.assertEqual(report["status"], "flag")
        self.assertEqual(report["batch_count"], 2)
        self.assertEqual(len(report["checked_fields"]), 9)
        self.assertEqual({issue["field"] for issue in report["issues"]},
                         {"rationale.distractor_breakdown.A", "distractor_evidence.A"})

    def test_assertion_and_false_belief_polarities_are_explicit(self):
        fields={f["label"]:f for f in fields_for(self.item)}
        self.assertEqual(fields["concept_card.mechanism"]["assessment"],"clinical_fact")
        self.assertEqual(fields["concept_card.misconception"]["assessment"],"misconception_to_refute")
        self.assertEqual(fields["concept_card.relevance"]["assessment"],"teaching_application")
        self.assertEqual(fields["rationale.distractor_breakdown.A"]["assessment"],"clinical_fact")

    def test_complete_field_coverage_restores_exact_cited_source_without_approval(self):
        calls = []
        def reviewer(payload):
            calls.append(payload)
            return self.response
        report = review(self.item, self.sources, reviewer)
        self.assertEqual(report["status"], "pass")
        self.assertEqual(len(report["checked_fields"]), 8)
        self.assertEqual(report["source_support"][0]["quotes"][0]["quote"], "Volatile anesthetics.")
        self.assertFalse(report["can_publish"])
        self.assertFalse(report["clinical_truth_verified"])
        self.assertTrue(report["human_review_required"])
        self.assertNotIn("key", calls[0])
        self.assertNotIn("blind", calls[0])

    def test_bounded_batches_cover_each_field_and_cannot_swap_or_omit_fields(self):
        calls=[]
        def reviewer(payload):
            calls.append(payload)
            return {"supported_groups":[{"field_ids":[f["id"] for f in payload["fields"]],
                "quote_refs":[{"passage_id":"p1","span_id":"q1"}]}],"unsupported":[]}
        result=review(self.item,self.sources,reviewer,batch_size=3)
        self.assertEqual(result["status"],"pass")
        self.assertEqual(result["batch_count"],3)
        self.assertEqual([len(p["fields"]) for p in calls],[3,3,2])
        self.assertEqual(len(result["checked_fields"]),8)
        self.assertEqual(review(self.item,self.sources,lambda p:self.response,batch_size=3)["status"],"pending")

    def test_unsupported_mechanism_targets_existing_rewrite_field(self):
        response = copy.deepcopy(self.response)
        response["supported_groups"][0]["field_ids"] = self.ids[1:]
        response["unsupported"] = [{"field_id":"e0","reason":"The classification does not establish receptor physiology."}]
        result = review(self.item, self.sources, lambda p:response)
        self.assertEqual(result["status"], "flag")
        self.assertEqual(result["issues"][0]["field"], "concept_card.mechanism")
        self.assertEqual(result["issues"][0]["rule_id"], "R-2.4")

    def test_model_cannot_approve_an_exclusive_clinical_claim_from_a_plain_list(self):
        self.item["rationale"]["core_concept"]="Volatile anesthetics are the only triggering agents."
        report=review(self.item,self.sources,lambda p:self.response)
        self.assertEqual(report["status"],"flag")
        self.assertIn("rationale.core_concept",[i["field"] for i in report["issues"]])
        self.assertNotIn("rationale.core_concept",report["source_support"][0]["fields"])

    def test_explicit_exclusive_source_support_can_pass_and_teaching_only_is_not_global(self):
        self.item["rationale"]["core_concept"]="Volatile anesthetics are the only triggering agents."
        self.item["concept_card"]["counterfactual"]="If only the nontriggering choice replaces the trigger, that exposure is removed."
        self.sources[0]["excerpt"]="Classification.\nOnly volatile anesthetics are triggering agents."
        report=review(self.item,self.sources,lambda p:self.response)
        self.assertEqual(report["status"],"pass")

    def test_causal_only_claims_cannot_pass_from_nonexclusive_source_examples(self):
        claims=("Static compliance is increased only by emphysema.",
                "The source lists static compliance decreases only for these conditions.",
                "The response occurs exclusively with this mechanism.")
        for text in claims:
            for label in ("core_concept","why_key_wins"):
                with self.subTest(text=text,label=label):
                    self.item["rationale"][label]=text
                    report=review(self.item,self.sources,lambda p:self.response)
                    self.assertEqual(report["status"],"flag")
                    self.assertIn("rationale."+label,[i["field"] for i in report["issues"]])
                    self.item["rationale"][label]="Classification statement"
        self.item["rationale"]["core_concept"]="Static compliance is increased by emphysema."
        self.assertEqual(review(self.item,self.sources,lambda p:self.response)["status"],"pass")

    def test_missing_repeated_unknown_or_uncited_support_never_passes(self):
        for change in ("missing", "duplicate", "unknown_field", "unknown_span", "uncited"):
            response = copy.deepcopy(self.response)
            group = response["supported_groups"][0]
            if change == "missing": group["field_ids"].pop()
            if change == "duplicate": group["field_ids"].append("e0")
            if change == "unknown_field": group["field_ids"].append("invented")
            if change == "unknown_span": group["quote_refs"][0]["span_id"] = "missing"
            if change == "uncited": group["quote_refs"][0]["passage_id"] = "p2"
            with self.subTest(change=change):
                result = review(self.item, self.sources + [{"passage_id":"p2","excerpt":"Other evidence."}], lambda p:response)
                self.assertEqual(result["status"], "pending")

    def test_adapter_bounds_output_and_rejects_answer_or_approval_envelopes(self):
        import json
        from item_ai_provider_v2 import make_adapter
        from item_source_quote_spans_v2 import prepare
        calls=[]
        def transport(**kwargs):
            calls.append(kwargs)
            response = copy.deepcopy(self.response)
            response["supported_groups"][0]["quote_refs"][0]["passage_id"] = "s0"
            return {"choices":[{"message":{"content":json.dumps(response)}}]}
        adapter=make_adapter(endpoint="https://provider.example/v1",api_key="test",model="reviewer",
                             transport=transport,owner_opt_in=True)
        packet,_=prepare({"source_passages":self.sources})
        request={"step":"explanation_review","rules_version":"2.0","auto_publish":False,
                 "independent":True,"fields":[{**f,"passage_ids":["p1"]} for f in fields_for(self.item)],"source_passages":packet["source_passages"]}
        for extra in ({"key":["A"]},{"can_publish":True},{"independent":False}):
            with self.subTest(extra=extra),self.assertRaises(ValueError):
                adapter({**request,**extra})
        self.assertEqual(calls,[])
        result = adapter(request)
        self.assertEqual(result["supported_groups"][0]["quote_refs"][0]["passage_id"], "p1")
        sent = json.loads(calls[0]["body"]["messages"][1]["content"])
        self.assertEqual(sent["source_passages"][0]["passage_id"], "s0")
        self.assertTrue(all(f["passage_ids"] == ["s0"] for f in sent["fields"]))
        self.assertEqual(request["source_passages"][0]["passage_id"], "p1")
        self.assertEqual(calls[0]["body"]["max_tokens"],1600)
        self.assertNotIn("key",json.loads(calls[0]["body"]["messages"][1]["content"]))

    def test_reviewer_receives_case_facts_without_key_or_rationale(self):
        self.item.update({"format":"MC","stem":"A monitor shows two twitches with fade. Which interpretation is best?",
                          "options":[{"id":k,"text":"Choice "+k} for k in "ABCD"],"key":["B"]})
        sent=[]
        review(self.item,self.sources,lambda p:(sent.append(p),self.response)[1])
        self.assertEqual(sent[0]["case_context"],{"stem":self.item["stem"],"options":self.item["options"]})
        self.assertNotIn("key",sent[0]["case_context"])
        self.assertNotIn("rationale",sent[0]["case_context"])
        # Items without a usable stem keep the previous request shape.
        del self.item["stem"]
        sent.clear()
        review(self.item,self.sources,lambda p:(sent.append(p),self.response)[1])
        self.assertNotIn("case_context",sent[0])

    def test_choice_explanations_use_choice_modes_only_with_case_context(self):
        self.item["rationale"]["distractor_breakdown"]["B"]="Classification statement"
        labels=lambda: {f["label"]:f["assessment"] for f in fields_for(self.item)}
        self.assertEqual(labels()["rationale.distractor_breakdown.A"],"clinical_fact")
        self.item.update({"format":"MC","stem":"Case with a stated finding?","key":["B"],
                          "options":[{"id":k,"text":"Choice "+k} for k in "ABCD"]})
        modes=labels()
        self.assertEqual(modes["rationale.distractor_breakdown.A"],"option_refutation")
        self.assertEqual(modes["rationale.distractor_breakdown.B"],"key_support")
        self.assertEqual(modes["concept_card.mechanism"],"clinical_fact")
        self.assertEqual(modes["rationale.trap"],"teaching_application")

    def test_uncited_support_is_reasked_once_then_held_without_resampling_others(self):
        from item_ai_provider_v2 import UNCITED_SUPPORT
        calls=[]
        def reviewer(payload, persist):
            ids=[f["id"] for f in payload["fields"]]
            calls.append(ids)
            first, rest = ids[0], ids[1:]
            groups=[{"field_ids":rest,"quote_refs":[{"passage_id":"p1","span_id":"q1"}]}] if rest else []
            return {"supported_groups":groups,"unsupported":[{"field_id":first,"reason":UNCITED_SUPPORT}]} if persist or len(calls)==1 \
                else {"supported_groups":[{"field_ids":ids,"quote_refs":[{"passage_id":"p1","span_id":"q1"}]}],"unsupported":[]}
        report=review(self.item,self.sources,lambda p:reviewer(p,False))
        self.assertEqual(report["status"],"pass")
        self.assertEqual(calls[1],[calls[0][0]])
        self.assertEqual(len(calls),2)
        calls.clear()
        report=review(self.item,self.sources,lambda p:reviewer(p,True))
        self.assertEqual(len(calls),2)
        self.assertEqual(report["status"],"flag")
        self.assertIn("without citing a source span",report["issues"][0]["message"])

    def test_adapter_marks_support_without_citation_for_a_single_reask(self):
        import json
        from item_ai_provider_v2 import make_adapter, UNCITED_SUPPORT
        from item_source_quote_spans_v2 import prepare
        packet,_=prepare({"source_passages":self.sources})
        fields=[{**f,"passage_ids":["p1"]} for f in fields_for(self.item)][:2]
        response={"judgments":{fields[0]["id"]:{"supported":True,"quote_refs":None,"reason":"ok"},
                               fields[1]["id"]:{"supported":True,"quote_refs":["s0:q1"],"reason":"ok"}}}
        adapter=make_adapter(endpoint="https://provider.example/v1",api_key="test",model="reviewer",
            transport=lambda **kw:{"choices":[{"message":{"content":json.dumps(response)}}]},owner_opt_in=True)
        result=adapter({"step":"explanation_review","rules_version":"2.0","auto_publish":False,"independent":True,
                        "fields":fields,"source_passages":packet["source_passages"]})
        self.assertEqual(result["unsupported"],[{"field_id":fields[0]["id"],"reason":UNCITED_SUPPORT}])
        self.assertEqual(result["supported_groups"][0]["field_ids"],[fields[1]["id"]])

    def test_uncited_retry_is_per_field_not_once_per_review(self):
        from item_ai_provider_v2 import UNCITED_SUPPORT
        calls=[]
        def reviewer(payload):
            ids=[f["id"] for f in payload["fields"]]
            calls.append(ids)
            if len(ids)>1:  # first pass on each batch: first field comes back uncited
                return {"supported_groups":[{"field_ids":ids[1:],"quote_refs":[{"passage_id":"p1","span_id":"q1"}]}],
                        "unsupported":[{"field_id":ids[0],"reason":UNCITED_SUPPORT}]}
            return {"supported_groups":[{"field_ids":ids,"quote_refs":[{"passage_id":"p1","span_id":"q1"}]}],"unsupported":[]}
        report=review(self.item,self.sources,reviewer,batch_size=2)
        self.assertEqual(report["status"],"pass")
        self.assertGreater(sum(len(c)==1 for c in calls),1)

    def test_counterfactual_no_claim_verdict_is_reasked(self):
        import json
        from item_ai_provider_v2 import make_adapter, UNCITED_SUPPORT
        from item_source_quote_spans_v2 import prepare
        packet,_=prepare({"source_passages":self.sources})
        fields=[{**f,"passage_ids":["p1"]} for f in fields_for(self.item)][:2]
        fields[0]={**fields[0],"label":"concept_card.counterfactual"}
        response={"judgments":{fields[0]["id"]:{"supported":False,"quote_refs":None,"reason":"no clinical premise asserted"},
                               fields[1]["id"]:{"supported":False,"quote_refs":None,"reason":"no clinical premise asserted"}}}
        adapter=make_adapter(endpoint="https://provider.example/v1",api_key="test",model="reviewer",
            transport=lambda **kw:{"choices":[{"message":{"content":json.dumps(response)}}]},owner_opt_in=True)
        result=adapter({"step":"explanation_review","rules_version":"2.0","auto_publish":False,"independent":True,
                        "fields":fields,"source_passages":packet["source_passages"]})
        self.assertIn({"field_id":fields[0]["id"],"reason":UNCITED_SUPPORT},result["unsupported"])
        self.assertIn({"field_id":fields[1]["id"],"reason":"no clinical premise asserted"},result["unsupported"])

    def test_adapter_treats_a_malformed_citation_like_missing_support(self):
        import json
        from item_ai_provider_v2 import make_adapter, UNCITED_SUPPORT
        from item_source_quote_spans_v2 import prepare
        packet,_=prepare({"source_passages":self.sources})
        fields=[{**f,"passage_ids":["p1"]} for f in fields_for(self.item)][:3]
        response={"judgments":{fields[0]["id"]:{"supported":True,"quote_refs":["s0-q1"],"reason":"ok"},
                               fields[1]["id"]:{"supported":True,"quote_refs":["s9:q1"],"reason":"ok"},
                               fields[2]["id"]:{"supported":True,"quote_refs":["s0:q1"],"reason":"ok"}}}
        adapter=make_adapter(endpoint="https://provider.example/v1",api_key="test",model="reviewer",
            transport=lambda **kw:{"choices":[{"message":{"content":json.dumps(response)}}]},owner_opt_in=True)
        result=adapter({"step":"explanation_review","rules_version":"2.0","auto_publish":False,"independent":True,
                        "fields":fields,"source_passages":packet["source_passages"]})
        # Only the two fields with unusable citations are asked again.
        self.assertEqual(result["unsupported"],[{"field_id":fields[0]["id"],"reason":UNCITED_SUPPORT},
                                                {"field_id":fields[1]["id"],"reason":UNCITED_SUPPORT}])
        self.assertEqual(result["supported_groups"][0]["field_ids"],[fields[2]["id"]])

    def test_fragment_span_is_ignored_and_a_field_with_only_fragments_is_flagged(self):
        from item_source_quote_spans_v2 import prepare
        _, lookup = prepare({"source_passages": self.sources})
        spans = {sid: q for sid, q in lookup["p1"].items()}
        good = next(sid for sid, q in spans.items() if 6 <= len(q) <= 300)
        with patch("item_source_quote_spans_v2.prepare", wraps=prepare) as wrapped:
            def fake_prepare(packet):
                result, table = prepare(packet)
                table["p1"]["tiny"] = "TOF"
                return result, table
            wrapped.side_effect = fake_prepare
            mixed = {"supported_groups":[{"field_ids":self.ids,"quote_refs":[
                {"passage_id":"p1","span_id":"tiny"},{"passage_id":"p1","span_id":good}]}],"unsupported":[]}
            self.assertEqual(review(self.item,self.sources,lambda p:mixed)["status"],"pass")
            only = {"supported_groups":[{"field_ids":self.ids,"quote_refs":[{"passage_id":"p1","span_id":"tiny"}]}],"unsupported":[]}
            report = review(self.item,self.sources,lambda p:only)
        self.assertEqual(report["status"],"flag")
        self.assertIn("too short or too long", report["issues"][0]["message"])

    def _case_item(self):
        self.item.update({"format":"MC","stem":"Case with a stated finding?","key":["B"],
                          "options":[{"id":k,"text":"Choice "+k} for k in "ABCD"]})
        self.item["rationale"]["distractor_breakdown"]["B"]="Classification statement"
        return self.item

    def test_repair_rerun_reuses_completed_verdicts_for_unchanged_fields(self):
        item=self._case_item()
        first_calls=[]
        def first(payload):
            first_calls.append([f["label"] for f in payload["fields"]])
            ids=[f["id"] for f in payload["fields"]]
            flagged=[f["id"] for f in payload["fields"] if f["label"]=="rationale.trap"]
            return {"supported_groups":[{"field_ids":[i for i in ids if i not in flagged],
                    "quote_refs":[{"passage_id":"p1","span_id":"q1"}]}],
                    "unsupported":[{"field_id":i,"reason":"Premise absent"} for i in flagged]}
        report=review(item,self.sources,first)
        self.assertEqual(report["status"],"flag")
        repaired=copy.deepcopy(item)
        repaired["rationale"]["trap"]="Revised classification statement"
        second=[]
        def again(payload):
            second.append([f["label"] for f in payload["fields"]])
            return {"supported_groups":[{"field_ids":[f["id"] for f in payload["fields"]],
                    "quote_refs":[{"passage_id":"p1","span_id":"q1"}]}],"unsupported":[]}
        rerun=review(repaired,self.sources,again,prior=(item,report))
        self.assertEqual(second,[["rationale.trap"]])
        self.assertEqual(rerun["status"],"pass")
        self.assertIn("rationale.core_concept",rerun["reused_fields"])
        self.assertNotIn("rationale.trap",rerun["reused_fields"])
        # A previously flagged field is reviewed again with the repaired item,
        # even when unchanged; only supported verdicts are inherited.
        unchanged=review(copy.deepcopy(item),self.sources,again,prior=(item,report))
        self.assertEqual(second[-1],["rationale.trap"])
        self.assertEqual(unchanged["status"],"pass")
        self.assertEqual(len(second),2)

    def test_changed_case_or_unfinished_prior_reviews_every_field(self):
        item=self._case_item()
        ok=lambda payload:{"supported_groups":[{"field_ids":[f["id"] for f in payload["fields"]],
                           "quote_refs":[{"passage_id":"p1","span_id":"q1"}]}],"unsupported":[]}
        report=review(item,self.sources,ok)
        changed=copy.deepcopy(item); changed["stem"]="A different case?"
        sent=[]
        review(changed,self.sources,lambda p:(sent.append(len(p["fields"])),ok(p))[1],prior=(item,report))
        self.assertGreater(sum(sent),1)
        sent.clear()
        review(copy.deepcopy(item),self.sources,lambda p:(sent.append(len(p["fields"])),ok(p))[1],
               prior=(item,{**report,"status":"pending"}))
        self.assertGreater(sum(sent),1)

    def test_adapter_rejects_choice_modes_without_case_context(self):
        import json
        from item_ai_provider_v2 import make_adapter
        from item_source_quote_spans_v2 import prepare
        calls=[]
        adapter=make_adapter(endpoint="https://provider.example/v1",api_key="test",model="reviewer",
                             transport=lambda **kw:calls.append(kw),owner_opt_in=True)
        packet,_=prepare({"source_passages":self.sources})
        field={**fields_for(self.item)[0],"passage_ids":["p1"],"assessment":"option_refutation"}
        with self.assertRaises(ValueError):
            adapter({"step":"explanation_review","rules_version":"2.0","auto_publish":False,"independent":True,
                     "fields":[field],"source_passages":packet["source_passages"]})
        self.assertEqual(calls,[])

    def test_adapter_validates_case_context_and_states_its_limits(self):
        import json
        from item_ai_provider_v2 import make_adapter
        from item_source_quote_spans_v2 import prepare
        calls=[]
        def transport(**kwargs):
            calls.append(kwargs)
            response = copy.deepcopy(self.response)
            response["supported_groups"][0]["quote_refs"][0]["passage_id"] = "s0"
            return {"choices":[{"message":{"content":json.dumps(response)}}]}
        adapter=make_adapter(endpoint="https://provider.example/v1",api_key="test",model="reviewer",
                             transport=transport,owner_opt_in=True)
        packet,_=prepare({"source_passages":self.sources})
        context={"stem":"Case stem.","options":[{"id":"A","text":"One"},{"id":"B","text":"Two"}]}
        request={"step":"explanation_review","rules_version":"2.0","auto_publish":False,"independent":True,
                 "fields":[{**f,"passage_ids":["p1"]} for f in fields_for(self.item)],
                 "source_passages":packet["source_passages"],"case_context":context}
        for bad in ({**context,"key":["A"]},{"stem":"","options":context["options"]},
                    {"stem":"x","options":[{"id":"A","text":"One","correct":True},{"id":"B","text":"Two"}]},
                    "Case stem."):
            with self.subTest(bad=bad),self.assertRaises(ValueError):
                adapter({**request,"case_context":bad})
        self.assertEqual(calls,[])
        adapter(request)
        system=calls[0]["body"]["messages"][0]["content"]
        self.assertIn("restates a finding given in case_context",system)
        self.assertIn("Absence of a property from the source is never incompatibility",system)
        self.assertIn("option_refutation fields explain why one answer choice",system)
        self.assertEqual(json.loads(calls[0]["body"]["messages"][1]["content"])["case_context"],context)

    def test_foreign_or_original_passage_ids_cannot_bypass_request_aliases(self):
        import json
        from item_ai_provider_v2 import make_adapter
        from item_source_quote_spans_v2 import prepare
        packet, _ = prepare({"source_passages": self.sources})
        request = {"step":"explanation_review", "rules_version":"2.0", "auto_publish":False,
                   "independent":True, "fields":[{**f,"passage_ids":["p1"]} for f in fields_for(self.item)],
                   "source_passages":packet["source_passages"]}
        for foreign in ("s1", "p1"):
            response = copy.deepcopy(self.response)
            response["supported_groups"][0]["quote_refs"][0]["passage_id"] = foreign
            adapter = make_adapter(endpoint="https://provider.example/v1", api_key="test", model="reviewer",
                transport=lambda **kw:{"choices":[{"message":{"content":json.dumps(response)}}]}, owner_opt_in=True)
            with self.subTest(foreign=foreign), self.assertRaises(ValueError):
                adapter(request)

    def test_provider_outage_preserves_pending_without_clinical_approval(self):
        def broken(payload): raise TimeoutError("private provider text")
        result = review(self.item, self.sources, broken)
        self.assertEqual(result["status"], "pending")
        self.assertNotIn("private", str(result))
        self.assertFalse(result["can_publish"])


class ExplanationRepairTests(unittest.TestCase):
    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.attempt_once")
    @patch("item_generation_screened_v2.generate_one")
    def test_unsupported_text_rewrites_once_then_rechecks(self, generate, repair, intake):
        original = {"item_id":"new-1", "status":"draft", "format":"MC"}
        revised = {**original, "fixed":True}
        generate.return_value = {"item":original,"schema_issues":[]}
        repair.return_value = {"item":revised,"issues":[],"rewrite_attempts":1}
        intake.return_value = {"draft_reviews":[{"status":"draft","screening":{"stages":{}}}]}
        issue = {"rule_id":"R-2.4","field":"concept_card.mechanism","message":"Unsupported physiology"}
        base = {"can_publish":False,"clinical_truth_verified":False,"human_review_required":True}
        blind_issue={"rule_id":"R-12.4","message":"Two defensible answers"}
        intake.side_effect=[{"draft_reviews":[{"status":"draft","screening":{"stages":{"blind_model":{"status":"flag","issues":[blind_issue]}}}}]},
                            {"draft_reviews":[{"status":"draft","screening":{"stages":{}}}]}]
        calls = []
        def explanation(item):
            calls.append(item)
            return {**base,"status":"pass" if item.get("fixed") else "flag",
                    "issues":[] if item.get("fixed") else [issue]}
        result = generate_and_screen(lambda r:{}, mode="NCE",domain="III",section="H",objective="III.H.4",
            item_id="new-1", evidence=[{"passage_id":"p1","textbook_id":"t1","excerpt":"Source","pdf_page_start":1}],
            review_repair=lambda r:{}, explanation_review=explanation)
        self.assertEqual(len(calls), 2)
        repair.assert_called_once()
        self.assertEqual(repair.call_args.args[1], [blind_issue,issue])
        self.assertEqual(result["screening"]["stages"]["explanation_evidence"]["status"], "pass")
        self.assertEqual(result["screening"]["rewrite_attempts_used"], 1)
        self.assertEqual(result["screening"]["rewrite_attempts_allowed"], 0)
        self.assertFalse(result["can_publish"])

    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.attempt_once")
    @patch("item_generation_screened_v2.generate_one")
    def test_unavailable_review_does_not_spend_rewrite(self, generate, repair, intake):
        generate.return_value = {"item":{"item_id":"new-1"},"schema_issues":[]}
        intake.return_value = {"draft_reviews":[{"status":"draft","screening":{"stages":{}}}]}
        def unavailable(item): raise TimeoutError()
        result = generate_and_screen(lambda r:{},mode="NCE",domain="III",section="H",objective="III.H.4",
            item_id="new-1", evidence=[{"passage_id":"p1","textbook_id":"t1","excerpt":"Source","pdf_page_start":1}],
            review_repair=lambda r:{}, explanation_review=unavailable)
        repair.assert_not_called()
        self.assertIn("explanation_evidence",result["screening"]["pending_verifications"])
        self.assertFalse(result["can_publish"])

    @patch("item_generation_screened_v2.intake")
    @patch("item_generation_screened_v2.attempt_once")
    @patch("item_generation_screened_v2.generate_one")
    def test_second_unsupported_result_stays_flagged_after_one_attempt(self, generate, repair, intake):
        intake.return_value={"draft_reviews":[{"status":"draft","screening":{"stages":{}}}]}
        generate.return_value={"item":{"item_id":"new-1"},"schema_issues":[]}
        repair.return_value={"item":{"item_id":"new-1"},"issues":[],"rewrite_attempts":1}
        issue={"rule_id":"R-2.4","message":"Unsupported claim"}
        result=generate_and_screen(lambda r:{},mode="NCE",domain="III",section="H",objective="III.H.4",
            item_id="new-1",evidence=[{"passage_id":"p1","textbook_id":"t1","excerpt":"Source","pdf_page_start":1}],
            review_repair=lambda r:{},explanation_review=lambda i:{"status":"flag","issues":[issue],"can_publish":False,
                "clinical_truth_verified":False,"human_review_required":True})
        repair.assert_called_once()
        self.assertEqual(result["screening"]["stages"]["explanation_evidence"]["status"],"flag")
        self.assertEqual(result["rewrite_attempts_used"],1)
        self.assertFalse(result["can_publish"])
