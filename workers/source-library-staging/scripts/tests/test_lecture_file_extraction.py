import io
import unittest
from unittest.mock import patch
from lecture_file_extraction import extract_lecture

class LectureFileExtractionTests(unittest.TestCase):
    def test_rejects_wrong_file_signatures_and_unsupported_formats(self):
        for name, data in [('slides.pdf', b'not a pdf'), ('slides.pptx', b'not a zip'),
                           ('slides.ppt', b'legacy'), ('slides.docx', b'PKxx')]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                extract_lecture(data, name)

    def test_pdf_text_and_image_only_pages(self):
        try:
            import fitz
        except ImportError:
            self.skipTest('PyMuPDF not installed')
        doc = fitz.open()
        page = doc.new_page()
        page.insert_text((70, 70), 'Anesthesia pharmacology lecture')
        doc.new_page()
        result = extract_lecture(doc.tobytes(), 'Lecture.PDF')
        self.assertEqual(result['page_count'], 2)
        self.assertEqual(result['review_pages'], [2])
        self.assertIn('Anesthesia pharmacology', result['pages'][0]['text'])
        self.assertFalse(result['extraction_complete'])
        self.assertFalse(result['database_writes'])

    def _handout(self):
        import fitz
        def slide_png(title):
            src = fitz.open()
            pg = src.new_page(width=480, height=270)
            pg.insert_text((30, 60), title, fontsize=26)
            pg.insert_text((30, 120), "Monitors cortical activity", fontsize=18)
            return src[0].get_pixmap(dpi=150).tobytes("png")
        doc = fitz.open()
        page = doc.new_page(width=612, height=792)
        page.insert_image(fitz.Rect(100, 40, 512, 272), stream=slide_png("Bispectral Index"))
        page.insert_text((100, 300), "Greater number means more awake")
        page.insert_image(fitz.Rect(100, 420, 512, 652), stream=slide_png("Evoked Potentials"))
        page.insert_text((100, 680), "Opioids preferred for evoked potentials")
        return doc

    def test_handout_page_splits_into_one_region_per_slide_with_its_notes(self):
        try:
            import fitz
        except ImportError:
            self.skipTest('PyMuPDF not installed')
        from lecture_file_extraction import _slide_regions
        doc = self._handout()
        regions = _slide_regions(doc[0])
        self.assertEqual(len(regions), 2)
        self.assertLess(regions[0].y1, regions[1].y0 + 1)
        self.assertTrue(regions[0].contains(fitz.Point(110, 300)), 'notes under slide 1 stay with it')

    def test_handout_notes_no_longer_skip_ocr_of_slide_pictures(self):
        try:
            import fitz
        except ImportError:
            self.skipTest('PyMuPDF not installed')
        import shutil
        if not shutil.which('tesseract'):
            self.skipTest('Tesseract not installed')
        result = extract_lecture(self._handout().tobytes(), 'handout.pdf', enable_ocr=True)
        slides = [p for p in result['pages'] if p.get('slide_on_page')]
        self.assertEqual([p['slide_on_page'] for p in slides], [1, 2])
        self.assertIn('Bispectral', slides[0]['text'])
        self.assertIn('Evoked', slides[1]['text'])
        self.assertIn('Opioids preferred', slides[1]['text'])

    def test_pdf_detects_bold_annotation_and_flattened_yellow_highlight(self):
        try:
            import fitz
        except ImportError:
            self.skipTest("PyMuPDF not installed")
        from lecture_concept_extraction import extract
        with fitz.open() as doc:
            page = doc.new_page()
            page.insert_text((60, 65), "Ordinary lecture title")
            page.insert_text((60, 90), "Evoked response", fontname="hebo")
            page.draw_rect(fitz.Rect(57, 109, 230, 127), color=None, fill=(1, 1, 0))
            page.insert_text((60, 123), "Response monitoring")
            page.insert_text((60, 150), "Signal baseline")
            page.add_highlight_annot(page.search_for("Signal baseline"))
            marks = extract_lecture(doc.tobytes(), "lecture.pdf")["pages"][0]["emphasis"]
        self.assertEqual(set(marks["highlighted"]), {"Response monitoring", "Signal baseline"})
        self.assertEqual(marks["bold"], ["Evoked response"])
        self.assertEqual(marks["planning_highlights"], marks["highlighted"])

        candidates = extract("Page 1:\nOrdinary lecture title\nLecture bold: Evoked response\n"
                             "Lecture highlighted: Signal baseline", max_concepts=2)["concepts"]
        self.assertEqual([(c["title"], c["importance"], c["lecture_locator"]) for c in candidates],
                         [("Signal baseline", "highlighted", "slide/page 1"),
                          ("Evoked response", "bold", "slide/page 1")])

    def test_short_flattened_highlight_uses_its_section_subject_for_planning(self):
        try:
            import fitz
        except ImportError:
            self.skipTest("PyMuPDF not installed")
        with fitz.open() as doc:
            page = doc.new_page()
            page.insert_text((60, 65), "Quantitative monitoring: Mechanomyography", fontname="hebo", fontsize=18)
            page.draw_rect(fitz.Rect(57, 90, 180, 110), color=None, fill=(1, 1, 0))
            page.insert_text((60, 105), "Gold standard")
            marks = extract_lecture(doc.tobytes(), "lecture.pdf")["pages"][0]["emphasis"]
        self.assertEqual(marks["highlighted"], ["Gold standard"])
        self.assertEqual(marks["planning_highlights"], ["Mechanomyography"])

    def test_pptx_text_table_and_empty_slide(self):
        try:
            from pptx import Presentation
        except ImportError:
            self.skipTest('python-pptx not installed')
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[5])
        slide.shapes.title.text = 'Ventilation'
        table = slide.shapes.add_table(1, 2, 0, 1000000, 4000000, 800000).table
        table.cell(0, 0).text = 'PEEP'
        table.cell(0, 1).text = '5'
        prs.slides.add_slide(prs.slide_layouts[6])
        stream = io.BytesIO()
        prs.save(stream)
        result = extract_lecture(stream.getvalue(), 'lecture.pptx')
        self.assertEqual(result['review_pages'], [2])
        self.assertIn('PEEP | 5', result['pages'][0]['text'])

    def test_pptx_image_is_held_even_with_slide_text(self):
        try:
            from pptx import Presentation
            import fitz
        except ImportError:
            self.skipTest('Presentation or PyMuPDF dependency unavailable')
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[5])
        slide.shapes.title.text = 'Hemodynamic waveform'
        doc = fitz.open()
        page = doc.new_page(width=100, height=100)
        page.insert_text((10, 50), 'MAP')
        image = page.get_pixmap().tobytes('png')
        slide.shapes.add_picture(io.BytesIO(image), 0, 1200000, width=1000000)
        output = io.BytesIO()
        prs.save(output)
        result = extract_lecture(output.getvalue(), 'waveform.pptx')
        self.assertEqual(result['review_pages'], [1])
        self.assertEqual(result['pages'][0]['image_count'], 1)
        self.assertIn('Hemodynamic waveform', result['pages'][0]['text'])

    def test_pdf_vector_diagram_is_flagged(self):
        try:
            import fitz
        except ImportError:
            self.skipTest('PyMuPDF not installed')
        doc = fitz.open()
        page = doc.new_page()
        page.insert_text((50, 50), 'Hemodynamic physiology')
        page.draw_line((50, 100), (200, 100))
        result = extract_lecture(doc.tobytes(), 'diagram.pdf')
        self.assertGreater(result['pages'][0]['vector_count'], 0)
        self.assertEqual(result['review_pages'], [1])

    def test_pptx_chart_is_held_even_with_text(self):
        try:
            from pptx import Presentation
            from pptx.chart.data import CategoryChartData
            from pptx.enum.chart import XL_CHART_TYPE
        except ImportError:
            self.skipTest('PowerPoint parser not installed')
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[5])
        slide.shapes.title.text = 'Cardiac output'
        chart_data = CategoryChartData()
        chart_data.categories = ['Rest', 'Exercise']
        chart_data.add_series('CO', (5, 12))
        slide.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, 0, 1200000,
                               5000000, 3000000, chart_data)
        stream = io.BytesIO()
        prs.save(stream)
        result = extract_lecture(stream.getvalue(), 'chart.pptx')
        self.assertEqual(result['review_pages'], [1])
        self.assertEqual(result['pages'][0]['diagram_count'], 1)

    def test_corrupted_pdf_with_valid_header_is_rejected(self):
        try:
            import fitz
        except ImportError:
            self.skipTest('PyMuPDF not installed')
        with self.assertRaises(ValueError):
            extract_lecture(b'%PDF-1.7\\nthis is not a PDF document', 'corrupt.pdf')

if __name__ == '__main__':
    unittest.main()
