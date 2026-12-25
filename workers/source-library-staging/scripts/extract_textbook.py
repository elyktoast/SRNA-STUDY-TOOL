#!/usr/bin/env python3
"""Staging-only offline PDF extraction. No network or database writes.
Requires pymupdf. Usage: python extract_textbook.py book.pdf --out ./output --owner-uid UUID --r2-key UUID/book.pdf
"""
import argparse, hashlib, json, os, re
from pathlib import Path
import fitz

class EncryptedPdfError(ValueError):
    """PDF is password protected; extraction cannot proceed. Carries no file text."""

    def __init__(self, message, diagnostics=None):
        super().__init__(message)
        self.diagnostics = diagnostics or {}


class NoSearchablePassagesError(ValueError):
    """Extraction produced no passages. Diagnostics report how far it got."""

    def __init__(self, message, diagnostics=None):
        super().__init__(message)
        self.diagnostics = diagnostics or {}


MAX_BYTES=300*1024*1024
UUID=re.compile(r'^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',re.I)

def chunks(text,limit=1600,overlap=180):
    pos=0
    while pos<len(text):
        end=min(len(text),pos+limit)
        if end<len(text):
            cut=max(text.rfind('\n',pos+limit//2,end),text.rfind('. ',pos+limit//2,end))
            if cut>pos:end=cut+1
        part=text[pos:end].strip()
        if part:yield part
        if end==len(text):break
        pos=max(pos+1,end-overlap)

def rectangle_union_area(rectangles):
    """Calculate the area covered by axis-aligned rectangles without overlaps."""
    edges = sorted({float(x) for rect in rectangles for x in (rect.x0, rect.x1)})
    area = 0.0
    for left, right in zip(edges, edges[1:]):
        spans = sorted((float(rect.y0), float(rect.y1)) for rect in rectangles
                       if rect.x0 < right and rect.x1 > left and rect.y1 > rect.y0)
        if not spans:
            continue
        start, end = spans[0]
        height = 0.0
        for y0, y1 in spans[1:]:
            if y0 > end:
                height += end - start
                start, end = y0, y1
            else:
                end = max(end, y1)
        area += (height + end - start) * (right - left)
    return area

def visual_blank_candidate(pdf_page):
    """Conservative low-resolution pixel test; never substitutes for review.

    Evaluate visible grayscale pixels, not PDF image metadata or an OCR layer.
    Uniform light pages with only scan noise are candidates, not verified blanks.
    """
    pix = pdf_page.get_pixmap(matrix=fitz.Matrix(0.75, 0.75),
                             colorspace=fitz.csGRAY, alpha=False)
    samples = pix.samples
    if not samples:
        return False, 0.0
    # Dark-ink fraction is resilient to slight paper discoloration.
    dark_fraction = sum(value < 190 for value in samples) / len(samples)
    return dark_fraction < 0.0005, round(dark_fraction, 6)


def page_text(pdf_page, *, reading_order='legacy', textpage=None):
    """Keep an opt-in block candidate separate from established index text.

    PyMuPDF's sorted plain text can combine side-by-side lines into one row.
    Blocks preserve paragraph boundaries; they do not certify complete column,
    table, equation, or figure reading order. Original-page review is required
    before using changed extraction to replace an existing index.
    """
    if reading_order not in ('legacy', 'blocks'):
        raise ValueError('Unsupported PDF reading order')
    options = {'sort': True}
    if textpage is not None:
        options['textpage'] = textpage
    if reading_order == 'blocks':
        blocks = pdf_page.get_text('blocks', **options)
        value = '\n\n'.join(block[4].strip() for block in blocks
                            if block[6] == 0 and block[4].strip())
    else:
        value = pdf_page.get_text('text', **options)
    return re.sub(r'[ \t]+', ' ', value.replace('\x00', '')).strip()


def extract(pdf,out,owner_uid,r2_key,ocr=False,review_images=False,reading_order='legacy'):
    if reading_order not in ('legacy', 'blocks'):
        raise ValueError('Unsupported PDF reading order')
    if not UUID.fullmatch(owner_uid):raise ValueError('Invalid owner UUID')
    if not r2_key.startswith(owner_uid+'/') or '..' in r2_key or not r2_key.endswith('.pdf'):
        raise ValueError('R2 key outside owner PDF prefix')
    # Reject filenames that the downstream importer cannot accept.
    # A failed import must not be the first indication of invalid metadata.
    if not re.fullmatch(r'[A-Za-z0-9._-]{1,150}\.pdf', pdf.name, re.I) or pdf.name in ('.pdf', '..pdf'):
        raise ValueError('Invalid source PDF filename')
    if not pdf.is_file() or not 5<=pdf.stat().st_size<=MAX_BYTES:raise ValueError('Invalid PDF size')
    with pdf.open('rb') as f:
        if f.read(5)!=b'%PDF-':raise ValueError('Invalid PDF signature')
    if out.resolve()==pdf.parent.resolve():
        raise ValueError('Output must be a separate directory')
    out.mkdir(parents=True,exist_ok=True)
    with pdf.open('rb') as source:
        digest=hashlib.file_digest(source,'sha256').hexdigest()
    total=0;low_text=[];image_pages=[];ocr_pages=[];ocr_failures=[];ocr_error_types=[];ocr_review_pages=[];blank_candidates=[]
    sections=[];low_text_details=[];review_pages=[];image_inventory=[];image_assets=[];passage_image_links=[]
    with fitz.open(pdf) as doc,(out/'pages.jsonl').open('w',encoding='utf-8') as pages,(out/'passages.jsonl').open('w',encoding='utf-8') as passages:
        # A purchased PDF often carries an owner password with restricted
        # permissions. PyMuPDF opens such a file without raising, but reports zero
        # pages until it is authenticated, so the only previous symptom was the
        # generic "No searchable passages" far downstream. Try the empty user
        # password, then fail with a reason that names the cause and no file text.
        # is_encrypted flips to False once PyMuPDF opens the file with an empty
        # password, so it only ever reports the still-locked case. The metadata
        # algorithm survives authentication, so record that as the honest signal.
        encrypted = bool(getattr(doc, 'is_encrypted', False))
        try:
            scheme = (doc.metadata or {}).get('encryption')
        except (AttributeError, RuntimeError):
            scheme = None
        encryption_scheme = scheme if (isinstance(scheme, str)
            and re.fullmatch(r'[A-Za-z0-9 .\-]{1,64}', scheme)) else None
        if encrypted and bool(getattr(doc, 'needs_pass', False)):
            try:
                opened = bool(doc.authenticate(''))
            except (ValueError, RuntimeError):
                opened = False
            if not opened:
                raise EncryptedPdfError(
                    'PDF is password protected and cannot be extracted',
                    {'encrypted': True, 'authenticated': False, 'pdf_pages': 0})
        page_count=len(doc)
        if encrypted and page_count < 1:
            raise EncryptedPdfError(
                'Encrypted PDF exposed no pages after authentication',
                {'encrypted': True, 'authenticated': True, 'pdf_pages': 0})
        # Use explicit PDF bookmarks where available; never infer chapter titles
        # from arbitrary text and present them as verified metadata.
        sections_out_of_order = 0
        previous_section_page = 0
        for level, heading, page in doc.get_toc(simple=True):
            # PDF bookmark titles can contain NUL characters. PostgreSQL text
            # rejects them (psycopg.DataError), even if passage text is clean.
            clean_heading = str(heading).replace('\x00', '').strip()
            if (type(level) is int and 1 <= level <= 32 and type(page) is int
                    and 1 <= page <= page_count and clean_heading):
                # A real textbook's bookmarks are not always in page order. A
                # two-volume work, or front matter and appendices bookmarked out
                # of sequence, is enough to break the ordering the importer
                # requires, and the importer rejected the whole book for it.
                # Drop the bookmarks that go backwards and record how many, so a
                # book still indexes and the loss is visible rather than silent.
                # The sections that survive stay in order, so the importer's
                # ordering guard keeps its meaning instead of being relaxed.
                if page < previous_section_page:
                    sections_out_of_order += 1
                    continue
                previous_section_page = page
                sections.append({'level':level,'heading':clean_heading,
                                 'start_page':page,'source':'pdf_bookmark'})
        for i in range(page_count):
            page=i+1
            pdf_page=doc.load_page(i)
            text=page_text(pdf_page, reading_order=reading_order)
            # A scanned page may also contain a small selectable header or watermark.
            # Detect image-dominant pages before deciding whether OCR is needed.
            page_area = max(0.0, float(pdf_page.rect.get_area()))
            image_rects_for_ocr = []
            for xref in {info[0] for info in pdf_page.get_images(full=True)}:
                try:
                    image_rects_for_ocr.extend(pdf_page.get_image_rects(xref))
                except (ValueError, RuntimeError):
                    pass
            clipped_for_ocr = [rect & pdf_page.rect for rect in image_rects_for_ocr]
            image_fraction = rectangle_union_area(clipped_for_ocr) / page_area if page_area else 0.0
            visually_blank, dark_fraction = visual_blank_candidate(pdf_page) if len(text) < 500 else (False, None)
            if visually_blank:
                blank_candidates.append(page)
            # A blank candidate must not become a searchable passage merely
            # because an OCR layer contains noise. Preserve it in pages.jsonl
            # for visual review and original-page citation accountability.
            indexed_text = '' if visually_blank else text
            needs_ocr = not visually_blank and (len(text) < 30 or (len(text) < 500 and image_fraction >= 0.6))
            if needs_ocr and ocr:
                try:
                    ocr_page = pdf_page.get_textpage_ocr(language="eng", dpi=200, full=True)
                    recovered = page_text(pdf_page, reading_order=reading_order, textpage=ocr_page)
                    if len(recovered)>len(text):
                        text=recovered
                        ocr_pages.append(page)
                except Exception as exc:
                    ocr_failures.append(page)
                    ocr_error_types.append(type(exc).__name__)
            if page in ocr_pages:
                indexed_text = text
            if needs_ocr and image_fraction >= 0.6 and page not in ocr_pages:
                ocr_review_pages.append(page)
            if len(text)<30 or page in ocr_review_pages or visually_blank:
                low_text.append(page)
                has_images = bool(pdf_page.get_images(full=False))
                # Conservative triage: an embedded image is not proof of a scan,
                # and a zero-character page is not necessarily visually blank.
                if visually_blank:
                    review_category = 'visual_blank_candidate_review'
                elif page in ocr_failures:
                    review_category = 'ocr_error'
                elif has_images:
                    review_category = 'image_content_review'
                elif text:
                    review_category = 'short_text_review'
                else:
                    review_category = 'blank_candidate_review'
                # Use actual page placements rather than intrinsic image dimensions.
                # A small logo should not be mistaken for a full-page scan.
                page_area = max(0.0, float(pdf_page.rect.get_area()))
                image_rects = []
                seen_xrefs = set()
                for image_info in pdf_page.get_images(full=True):
                    xref = image_info[0]
                    if xref in seen_xrefs:
                        continue
                    seen_xrefs.add(xref)
                    try:
                        image_rects.extend(pdf_page.get_image_rects(xref))
                    except (ValueError, RuntimeError):
                        pass
                # Sum of visible placements is an upper bound (overlaps may
                # double count); never interpret it as exact union coverage.
                visible_area = sum(max(0.0, float((rect & pdf_page.rect).get_area()))
                                   for rect in image_rects)
                clipped_rects = [rect & pdf_page.rect for rect in image_rects]
                image_coverage_fraction = (round(min(1.0, rectangle_union_area(clipped_rects) / page_area), 3)
                                           if page_area else 0.0)
                image_coverage_upper_bound = (round(min(1.0, visible_area / page_area), 3)
                                              if page_area else 0.0)
                if review_images:
                    # Local-only preview; never print, upload or index copyrighted pixels.
                    preview_dir = out / 'review_previews'
                    preview_dir.mkdir(parents=True, exist_ok=True)
                    preview_name = f'page-{page:04d}.png'
                    pdf_page.get_pixmap(matrix=fitz.Matrix(1, 1), alpha=False).save(
                        str(preview_dir / preview_name))
                    review_pages.append({'pdf_page':page,
                                         'local_preview':f'review_previews/{preview_name}',
                                         'review_category':review_category})
                low_text_details.append({'pdf_page':page,'characters':len(text),
                                         'has_images':has_images,
                                         'ocr_improved':page in ocr_pages,
                                         'ocr_failed':page in ocr_failures,
                                         'visual_blank_candidate':visually_blank,
                                         'dark_pixel_fraction':dark_fraction,
                                         'review_category':review_category,
                                         'image_placement_count':len(image_rects),
                                         'image_coverage_upper_bound':image_coverage_upper_bound,
                                         'image_coverage_fraction':image_coverage_fraction})
            # Image presence is a review signal, not proof that OCR is needed.
            if pdf_page.get_images(full=False):
                image_pages.append(page)
                # Inventory all image-bearing pages, not only OCR exceptions.
                # No image bytes or source text enter the inventory.
                image_inventory.append({'pdf_page':page,
                                        'embedded_image_count':len({
                                            info[0] for info in pdf_page.get_images(full=True)
                                        }),
                                        'low_text_review':page in low_text})
                # Record reusable image references without writing or publishing
                # copyrighted pixels. The original owner-scoped PDF remains
                # the source of truth for later authorized asset rendering.
                for xref in sorted({info[0] for info in pdf_page.get_images(full=True)}):
                    try:
                        placements = pdf_page.get_image_rects(xref)
                    except (ValueError, RuntimeError):
                        continue
                    for ordinal, rect in enumerate(placements, 1):
                        clipped = rect & pdf_page.rect
                        if clipped.is_empty:
                            continue
                        image_assets.append({
                            'asset_id':f'p{page:04d}-x{xref}-n{ordinal}',
                            'pdf_page':page,
                            'pdf_xref':xref,
                            'placement':ordinal,
                            'bbox':[round(float(v), 2) for v in clipped],
                            'source':'original_pdf',
                            'review_status':'unreviewed'
                        })
            page_asset_ids = [a['asset_id'] for a in image_assets if a['pdf_page']==page]
            pages.write(json.dumps({'pdf_page':page,'text':text},ensure_ascii=False)+'\n')
            for part in chunks(indexed_text):
                if page_asset_ids:
                    # Page-level candidate association, NOT a verified claim
                    # that the passage describes the pictured material.
                    passage_image_links.append({
                        'chunk_index':total,'pdf_page':page,
                        'candidate_asset_ids':page_asset_ids,
                        'association':'same_pdf_page_unverified'
                    })
                passages.write(json.dumps({'chunk_index':total,'page_start':page,'page_end':page,'content':part},ensure_ascii=False)+'\n')
                total+=1
    (out/'passage_image_links.json').write_text(json.dumps(passage_image_links,indent=2)+'\n',encoding='utf-8')
    (out/'image_assets.json').write_text(json.dumps(image_assets,indent=2)+'\n',encoding='utf-8')
    (out/'image_inventory.json').write_text(json.dumps(image_inventory,indent=2)+'\n',encoding='utf-8')
    (out/'visual_review.json').write_text(
        json.dumps({'preview_generated':bool(review_images),
                    'pages':review_pages},indent=2)+'\n',encoding='utf-8')
    (out/'sections.jsonl').write_text(''.join(json.dumps(s,ensure_ascii=False)+'\n' for s in sections),encoding='utf-8')
    manifest={'schema_version':1,'filename':pdf.name,'owner_uid':owner_uid,'r2_key':r2_key,
        'size_bytes':pdf.stat().st_size,'sha256':digest,'pdf_page_count':page_count,
        'passage_count':total,'section_count':len(sections),'section_source':'pdf_bookmarks',
        'low_text_pages':low_text,'ocr_review_pages':ocr_review_pages,'low_text_details':low_text_details,'image_pages':image_pages,'ocr_pages':ocr_pages,'ocr_failed_pages':ocr_failures,
        'ocr_attempted':bool(ocr),'ocr_error_types':ocr_error_types,
        'encrypted':encrypted,'encryption_scheme':encryption_scheme,
        'sections_dropped_out_of_order':sections_out_of_order,
        'visual_blank_candidates':blank_candidates,
        'visual_blank_candidates_verified':False,'requires_ocr_review':bool(low_text),
        'blank_candidate_passages_excluded':True,
        'text_reading_order':reading_order,'reading_order_verified':False,
        'page_numbering':'physical_pdf_page_1_based','status':'extracted_not_indexed','citation_verified':False}
    (out/'manifest.json').write_text(json.dumps(manifest,indent=2)+'\n',encoding='utf-8')
    return manifest

if __name__=='__main__':
    p=argparse.ArgumentParser()
    p.add_argument('pdf',type=Path)
    p.add_argument('--out',type=Path,required=True)
    p.add_argument('--owner-uid',required=True)
    p.add_argument('--r2-key',required=True)
    p.add_argument('--ocr',action='store_true',help='Attempt local Tesseract OCR on low-text pages')
    p.add_argument('--review-images',action='store_true',help='Save local PNG previews of low-text pages for visual review')
    p.add_argument('--reading-order',choices=('legacy','blocks'),default='legacy',help='Opt-in paragraph-block candidate; inspect original pages before reindexing')
    a=p.parse_args()
    print(json.dumps(extract(a.pdf,a.out,a.owner_uid,a.r2_key,ocr=a.ocr,review_images=a.review_images,reading_order=a.reading_order),indent=2))
