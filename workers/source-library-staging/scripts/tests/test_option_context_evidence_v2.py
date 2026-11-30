import unittest
from unittest.mock import patch
from item_option_retrieval_audit_v2 import audit


class OptionContextEvidenceTests(unittest.TestCase):
    def test_unmatched_paired_options_retain_both_context_components(self):
        item = {'format':'MC','stem':'Which paired response follows this event?',
                'options':[{'id':oid,'text':text} for oid,text in
                           [('A','X low; Y unchanged'),('B','X unchanged; Y low')]],'key':['B']}
        calls=[]
        def search(conn, query, owner, *, limit, textbook_id):
            calls.append((query,limit))
            return [{'passage_id':'component-x'},{'passage_id':'component-y'}][:limit] if query=='paired concept' else []
        with patch('item_option_retrieval_audit_v2.search',side_effect=search):
            report=audit(None,'owner',item,textbook_id='book',limit=2,context_query='paired concept')
        for option in report['option_audits']:
            self.assertEqual(option['retrieved_passage_ids'],['component-x','component-y'])
            self.assertEqual(option['retrieved_count'],2)
            self.assertEqual(option['independent_verification'],'pending')
        # Context describes the topic, not a choice: each unmatched choice
        # still tries its own anchored, content-word and phrase fallbacks.
        self.assertEqual(len(calls),9)
        self.assertEqual(report['option_audits'][0]['search_queries'],
                         ['X low; Y unchanged','paired concept','low unchanged follows','low unchanged',
                          '"X low" OR "low Y" OR "Y unchanged"'])
        self.assertFalse(report['clinical_verification_complete'])
        self.assertFalse(report['can_publish'])

    def test_direct_option_evidence_keeps_priority_without_exceeding_budget(self):
        item={'format':'MC','stem':'Which response?', 'options':[{'id':'A','text':'specific option'}],'key':['A']}
        def search(conn, query, owner, *, limit, textbook_id):
            return ([{'passage_id':'context-1'},{'passage_id':'context-2'}] if query=='context'
                    else [{'passage_id':'direct'}])[:limit]
        with patch('item_option_retrieval_audit_v2.search',side_effect=search):
            report=audit(None,'owner',item,textbook_id='book',limit=2,context_query='context')
        self.assertEqual(report['option_audits'][0]['retrieved_passage_ids'],['direct','context-1'])

    def test_three_passage_budget_keeps_direct_match_and_both_context_components(self):
        item={'format':'MC','stem':'Which pair?', 'options':[{'id':'A','text':'specific pair'}],'key':['A']}
        calls=[]
        def search(conn,query,owner,*,limit,textbook_id):
            calls.append((query,limit))
            return ([{'passage_id':'context-x'},{'passage_id':'context-y'}] if query=='context'
                    else [{'passage_id':'direct'}])[:limit]
        with patch('item_option_retrieval_audit_v2.search',side_effect=search):
            report=audit(None,'owner',item,textbook_id='book',limit=3,context_query='context')
        self.assertEqual(calls,[('context',2),('specific pair',1)])
        self.assertEqual(report['option_audits'][0]['retrieved_passage_ids'],['direct','context-x','context-y'])
        self.assertFalse(report['clinical_verification_complete'])

    def test_mc_lecture_context_uses_same_clinical_query_as_evidence_preflight(self):
        topic='Explain the relationship between functional residual capacity and oxygen reserve during apnea.'
        clinical='functional residual capacity and oxygen reserve during apnea.'
        item={'format':'MC','stem':'Which response?', 'options':[{'id':'A','text':'decreased oxygen reserve'}],'key':['A']}
        calls=[]
        def search(conn,query,owner,*,limit,textbook_id):
            calls.append((query,owner,textbook_id,limit))
            return [{'passage_id':'independently-found'}] if query==clinical else []
        with patch('item_option_retrieval_audit_v2.search',side_effect=search):
            report=audit(None,'owner',item,textbook_id='book',limit=3,context_query=topic)
        self.assertEqual(calls,[(clinical,'owner','book',2),('decreased oxygen reserve','owner','book',2),
                                ('oxygen reserve','owner','book',2)])
        self.assertTrue(report['all_options_have_matches'])
        self.assertEqual(report['option_audits'][0]['search_queries'],
                         ['decreased oxygen reserve',clinical,'oxygen reserve'])
        self.assertFalse(report['clinical_verification_complete'])
        self.assertFalse(report['can_publish'])

    def test_normalized_mc_context_with_no_passages_stays_incomplete(self):
        item={'format':'MC','stem':'Which response?', 'options':[{'id':'A','text':'unsupported response'}],'key':['A']}
        with patch('item_option_retrieval_audit_v2.search',return_value=[]):
            report=audit(None,'owner',item,textbook_id='book',limit=3,context_query='Explain oxygen reserve')
        self.assertFalse(report['all_options_have_matches'])
        self.assertFalse(report['clinical_verification_complete'])

    def test_long_unmatched_choice_retries_with_scoped_phrases(self):
        item = {"format":"MC", "stem":"Which response?", "key":["A"],
                "options":[{"id":"A", "text":"Combined measurements with clinical signs"}]}
        def search(conn, query, owner, *, limit, textbook_id):
            self.assertEqual((owner, textbook_id, limit), ("owner", "book", 3))
            return [{"passage_id":"measurement"}] if '"clinical signs"' in query else []
        with patch("item_option_retrieval_audit_v2.search", side_effect=search):
            report = audit(None, "owner", item, textbook_id="book", limit=3)
        self.assertEqual(report["option_audits"][0]["retrieved_passage_ids"], ["measurement"])
        self.assertFalse(report["clinical_verification_complete"])

    def test_mc_context_normalization_does_not_change_ms_contract(self):
        item={'format':'MS','stem':'Which responses?', 'options':[{'id':'A','text':'response'}],'key':['A']}
        with patch('item_option_retrieval_audit_v2.search',return_value=[]) as search:
            audit(None,'owner',item,textbook_id='book',limit=3,context_query='Explain oxygen reserve')
        self.assertEqual(search.call_args_list[0].args[1],'Explain oxygen reserve')


class OptionFallbackAndCitedEvidenceTests(unittest.TestCase):
    def test_content_fallback_keeps_specific_words_and_a_stem_anchor(self):
        from item_option_retrieval_audit_v2 import _content_fallback, _stem_anchor
        stem='Evoked electromyography is used for quantification of neuromuscular blockade. What signal does it record?'
        option='Ambient electrical interference from devices such as diathermy'
        self.assertEqual(_content_fallback(option),'electrical interference diathermy')
        self.assertEqual(_content_fallback(option,_stem_anchor(stem,option)),'electrical interference electromyography')
        self.assertEqual(_content_fallback('Greater sensitivity of the eye muscles compared with other muscle groups'),
                         'sensitivity eye muscles')
        self.assertIsNone(_content_fallback('Mechanomyography'))

    def test_unmatched_choice_uses_another_indexed_book_only_when_enabled(self):
        item={'format':'MC','stem':'Which monitor records this signal?',
              'options':[{'id':'A','text':'Isometric force transducer'},{'id':'B','text':'Piezoelectric film'}],'key':['A']}
        def search(conn,query,owner,*,limit,textbook_id=None):
            if textbook_id is None:
                return [{'passage_id':'same-book','textbook_id':'book'},
                        {'passage_id':'other-book','textbook_id':'second'}][:limit]
            return [{'passage_id':'direct-a','textbook_id':'book'}] if query=='Isometric force transducer' else []
        with patch('item_option_retrieval_audit_v2.search',side_effect=search):
            off=audit(None,'owner',item,textbook_id='book',limit=3)
            on=audit(None,'owner',item,textbook_id='book',limit=3,cross_book=True)
            book='00000000-0000-4000-8000-000000000001'
            scoped=audit(None,'owner',item,textbook_id=book,limit=3,cross_book=True,textbook_ids=[book])
        self.assertEqual(off['option_audits'][1]['retrieved_passage_ids'],[])
        self.assertEqual(on['option_audits'][0]['retrieved_passage_ids'],['direct-a'])
        self.assertEqual(on['option_audits'][1]['retrieved_passage_ids'],['other-book'])
        self.assertTrue(on['option_audits'][1]['search_queries'][-1].endswith('[other indexed textbooks]'))
        # An explicit multi-book scope is never widened.
        self.assertEqual(scoped['option_audits'][1]['retrieved_passage_ids'],[])

    def test_author_cited_passages_join_every_choice_pool_without_revealing_the_key(self):
        item={'format':'MC','stem':'Which response?',
              'options':[{'id':o,'text':'Choice '+o} for o in 'ABCD'],'key':['C']}
        cited={o:[{'passage_id':'cited-'+o,'excerpt':'Indexed text '+o}] for o in 'ABCD'}
        matched={}
        with patch('item_option_retrieval_audit_v2.search',return_value=[]):
            report=audit(None,'owner',item,textbook_id='book',limit=3,context_query='topic',
                         cited_passages=cited,matched_passages=matched)
        for option in report['option_audits']:
            oid=option['option_id']
            self.assertEqual(option['retrieved_passage_ids'],['cited-'+oid])
            self.assertEqual(option['author_cited_passage_ids'],['cited-'+oid])
        self.assertTrue(report['all_options_have_matches'])
        self.assertEqual(set(matched),{'cited-'+o for o in 'ABCD'})
        with self.assertRaises(ValueError):
            audit(None,'owner',item,textbook_id='book',cited_passages={'A':[{'passage_id':'x'}]})
