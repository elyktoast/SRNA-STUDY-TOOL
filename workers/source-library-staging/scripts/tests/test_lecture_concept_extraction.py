import sys
import unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lecture_concept_extraction import extract
from lecture_to_question_plan import prepare

class LectureExtractionTests(unittest.TestCase):
    def test_exported_pdf_date_and_page_counter_do_not_replace_the_full_topic(self):
        text = "Page 14:\n9/19/25\n14\nQuantitative Monitoring: Electromyography\n• Measures the evoked response"
        result = extract(text)
        self.assertEqual([c["title"] for c in result["concepts"]],
                         ["Quantitative Monitoring: Electromyography"])
        self.assertEqual(result["concepts"][0]["lecture_locator"],"slide/page 14")
        ratio = extract("Page 2:\n1/4 Train-of-four response")
        self.assertEqual(ratio["concepts"][0]["title"],"1/4 Train-of-four response")

    def test_headings_and_objectives(self):
        text = "Slide 2\n# Airway management\nObjectives:\n- Describe airway assessment\n- Identify aspiration risks\n\n# Airway management"
        result = extract(text)
        self.assertEqual([x["title"] for x in result["concepts"]],
                         ["Airway management", "Describe airway assessment", "Identify aspiration risks"])
        self.assertEqual(result["concepts"][0]["lecture_locator"], "slide/page 2")
        self.assertTrue(result["requires_review"])
    def test_file_planner_page_prefix_with_colon(self):
        result = extract("Page 1:\nBREATHING CIRCUITS, HUMIDIFICATION/FILTRATION AND CLOSED CIRCUIT\nAdditional notes")
        self.assertEqual(len(result["concepts"]), 1)
        self.assertEqual(result["concepts"][0]["lecture_locator"], "slide/page 1")
        self.assertIn("BREATHING CIRCUITS", result["concepts"][0]["title"])

    def test_plain_text_does_not_invent_concepts(self):
        self.assertEqual(extract("This is a narrative lecture with no explicit headings.")["concepts"], [])
    def test_private_retrieval_plans_only_grounded_concepts(self):
        with patch("lecture_to_question_plan.build_evidence") as lookup:
            lookup.side_effect = lambda conn, owner, topic, **kw: {
                "sources": ([{"passage_id": "p", "textbook_id": "t", "excerpt": "text"}]
                            if topic == "Airway management" else [])}
            result = prepare(None, "owner", "# Airway management\n# Novel concept", count=4)
        self.assertEqual(result["planned"], 4)
        self.assertEqual(result["coverage"]["uncovered_concepts"], 1)
        self.assertFalse(result["database_writes"])
    def test_invalid_input_rejected(self):
        with self.assertRaises(ValueError):
            extract("")

    def test_markdown_and_plain_objective_headers_never_become_clinical_topics(self):
        title='Compare intrapulmonary shunt and alveolar dead space in terms of alveolar ventilation and pulmonary perfusion.'
        for heading in ('# Learning objectives','## Learning Objectives:','Learning objectives','Objectives:'):
            for gap in ('\n','\n\n'):
                with self.subTest(heading=heading,gap=gap):
                    result=extract(heading+gap+'- '+title)
                    self.assertEqual([c['title'] for c in result['concepts']],[title])
                    self.assertEqual(result['concepts'][0]['importance'],'learning_objective')
        result=extract('# Learning objectives\n- Identify aspiration risks\n\nNarrative explanation.\n- Unrelated later bullet\n# Respiratory mechanics')
        self.assertEqual([c['title'] for c in result['concepts']],['Identify aspiration risks','Respiratory mechanics'])

    def test_generic_objective_heading_is_not_retrieved_or_allocated(self):
        title='Compare shunt and dead space'
        with patch('lecture_to_question_plan.build_evidence') as lookup:
            lookup.return_value={'sources':[{'passage_id':'p','textbook_id':'t','excerpt':'Respiratory source'}]}
            result=prepare(None,'owner','# Learning objectives\n\n- '+title,count=1,prefer_learning_objectives=True)
        self.assertEqual([c.args[2] for c in lookup.call_args_list],[title])
        self.assertEqual(result['topics'][0]['title'],title)
        self.assertEqual(result['topics'][0]['question_count'],1)

if __name__ == "__main__":
    unittest.main()


class SlideExportTests(unittest.TestCase):
    """From the first real-lecture pilot (an 83-slide EKG handout)."""

    def test_symbol_bullets_and_wrapped_objectives(self):
        text = "Page 1:\nObjectives\n Describe basic electrophysiology of the heart and concepts of\nelectrocardiography.\n Interpret Q waves on\n12-lead EKG.\n2\n"
        titles = [c["title"] for c in extract(text)["concepts"]]
        self.assertEqual(titles, ["Describe basic electrophysiology of the heart and concepts of electrocardiography.",
                                  "Interpret Q waves on 12-lead EKG."])

    def test_diagram_labels_and_quiz_titles_are_not_concepts(self):
        text = ("Page 5:\nWhat is the rhythm?\nstrip\n\nLecture bold: Step 1\nLecture bold: 1 2 3 4 5 6\n"
                "Lecture bold: Time (seconds) )Vm( egatloV\nLecture bold: Sick sinus syndrome\n")
        titles = [c["title"] for c in extract(text)["concepts"]]
        self.assertEqual(titles, ["Sick sinus syndrome"])

    def test_cut_titles_housekeeping_and_repeated_lecture_title_are_not_concepts(self):
        text = ("Page 1:\nEKG Interpretation\nbody\nPage 2:\nSystematic Approach to\nbody\n"
                "Page 3:\nPearls and Requests\nbody\nPage 4:\nSinus Rhythm with Wolff-Parkinson-White\nbody\n"
                "Lecture bold: EKG Interpretation\n")
        titles = [c["title"] for c in extract(text)["concepts"]]
        self.assertEqual(titles, ["Sinus Rhythm with Wolff-Parkinson-White"])

    def test_first_title_said_once_stays_a_concept(self):
        text = "Page 1:\nVolatile Anesthetic Uptake\nbody\nPage 2:\nSecond Gas Effect\nbody\n"
        titles = [c["title"] for c in extract(text)["concepts"]]
        self.assertEqual(titles, ["Volatile Anesthetic Uptake", "Second Gas Effect"])

    def test_slots_spread_across_a_long_lecture(self):
        text = "\n".join(f"Page {n}:\nSlide topic number {n}\nbody" for n in range(1, 41))
        titles = [c["title"] for c in extract(text, max_concepts=4)["concepts"]]
        self.assertEqual(titles, ["Slide topic number 1", "Slide topic number 11",
                                  "Slide topic number 21", "Slide topic number 31"])
