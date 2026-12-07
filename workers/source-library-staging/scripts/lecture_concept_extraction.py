"""Lecture text -> candidate concept extraction for private staging workflows.

Deterministic fallback only: headings, objectives and nearby teaching points are candidates,
not verified clinical concepts. No AI, network, storage or textbook citations.
"""
import re

HEADING = re.compile(r"^(?:#{1,4}\s+|(?:topic|section|unit|module)\s*\d*\s*[:.-]\s*)", re.I)
OBJECTIVE = re.compile(r"^(?:learning\s+)?objectives?(?:\s*[:.-]\s*(.*)|\s*)$", re.I)
# Slide exports use symbol-font bullets (private-use glyphs such as U+F0A7).
BULLET = re.compile(r"^(?:[-*•▪◦➢–\uf06e\uf0a7\uf0b7\uf0d8\uf0fc]\s*|\d+[.)]\s+)")
EMPHASIS = re.compile(r"^Lecture (highlighted|bold):\s*(.+)$")
PRIORITY = {"learning_objective": 0, "highlighted": 1, "bold": 2, "standard": 3}
PAGE = re.compile(r"^\s*(?:page|slide)\s+(\d+)\s*:?\s*$", re.I)
DATE_HEADER = re.compile(r"^(?:(?:0?[1-9]|1[0-2])/(?:0?[1-9]|[12]\d|3[01])/(?:\d{2}|\d{4})|\d{4}-\d{2}-\d{2})$")


def _attach_learning_points(text, concepts):
    """Keep bounded slide-local scope cues, never treat them as evidence."""
    normalize = lambda value: re.sub(r"\s+", " ", value.strip().casefold())
    known = {normalize(c["title"]): c for c in concepts}
    points = {}
    active, pending = None, []
    def flush():
        if active and pending:
            point = " ".join(pending).strip()
            group = points.setdefault(active, [])
            if (12 <= len(point) <= 180 and 3 <= len(point.split()) <= 24
                    and point not in group and len(group) < 6):
                group.append(point)
        pending.clear()
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            flush()
            continue
        if PAGE.fullmatch(line) or DATE_HEADER.fullmatch(line) or re.fullmatch(r"\d{1,4}", line):
            flush(); active = None
            continue
        if EMPHASIS.fullmatch(line) or OBJECTIVE.fullmatch(line):
            flush(); active = None
            continue
        title = normalize(HEADING.sub("", line).strip())
        if not BULLET.match(line) and title in known:
            flush(); active = title
            continue
        if BULLET.match(line):
            flush()
            if active:
                pending.append(BULLET.sub("", line).strip())
            continue
        if re.match(r"(?:image\s+via|figure\b|copyright\b|https?://)", line, re.I):
            flush(); active = None
            continue
        if pending:
            pending.append(line)
    flush()
    for key, group in points.items():
        known[key]["learning_points"] = group


def importance_kind(emphasized, in_objectives):
    return "emphasis" if emphasized else "learning_objective" if in_objectives else "standard"


def _teachable(phrase):
    """Bold or highlighted text worth planning a question around.

    Slide exports mark diagram labels, axis titles and step numbers in bold
    ("Step 1", "1 2 3 4 5 6", "Time (seconds) )Vm( egatloV", "Lead LBBB RBBB").
    Those are not teaching points. Keep phrases that read as a clinical term or
    statement: at least two words of three or more letters, mostly letters, no
    question mark, at most 10 words.
    """
    words = re.findall(r"[A-Za-z][A-Za-z'-]{2,}", phrase)
    letters = sum(ch.isalpha() for ch in phrase)
    return (len(words) >= 2 and "?" not in phrase and len(phrase.split()) <= 10
            and letters >= 0.6 * len(phrase.replace(" ", ""))
            and not re.match(r"^(?:step|figure|fig\.?|table|slide|lead)\s*\w{0,3}\b", phrase, re.I)
            and not re.search(r"\)\w*\(", phrase))


DANGLING = re.compile(r"\b(?:to|and|or|of|the|a|an|with|without|during|after|before|for|in|on|by|from|vs\.?|versus)$", re.I)
HOUSEKEEPING = {"pearls", "requests", "questions", "question", "references", "reference", "objectives", "objective",
                "agenda", "outline", "summary", "review", "thank", "you", "contents", "introduction", "overview",
                "acknowledgments", "acknowledgements", "and", "the"}


def _names_concept(phrase, lecture_title):
    """A candidate that a question can be planned around.

    Slide titles wrap across lines, so a title cut at a line break ends on a
    joining word ("Systematic Approach to"). Course housekeeping slides
    ("Pearls and Requests", "References") and the lecture's own title name no
    single testable concept.
    """
    words = re.findall(r"[A-Za-z]+", phrase.casefold())
    if not words or DANGLING.search(phrase.strip(" .,:;-")):
        return False
    if all(w in HOUSEKEEPING for w in words):
        return False
    return True


def extract(text, *, max_concepts=60):
    if not isinstance(text, str) or not text.strip() or len(text) > 1_000_000:
        raise ValueError("Lecture text must be 1..1,000,000 characters")
    if type(max_concepts) is not int or not 1 <= max_concepts <= 100:
        raise ValueError("Invalid concept limit")
    candidates = {}
    lecture_title = None
    seen = {}
    locator = None
    in_objectives = False
    at_page_start = False
    last_objective = None
    for line_no, raw in enumerate(text.splitlines(), 1):
        line = raw.strip()
        if not line:
            # Markdown commonly separates a heading from its bullet list.
            continue
        page = PAGE.fullmatch(line)
        if page:
            locator = "slide/page " + page.group(1)
            at_page_start = True
            in_objectives = False
            continue
        if at_page_start and (DATE_HEADER.fullmatch(line) or re.fullmatch(r"\d{1,4}", line)):
            # PDF exports often put a date and page counter before the title.
            # Keep looking for the actual heading instead of planning a date.
            continue
        emphasized = EMPHASIS.fullmatch(line)
        if emphasized:
            importance, title = emphasized.groups()
            line = BULLET.sub("", title).strip(" *•")
            if not _teachable(line):
                continue
        heading = bool(HEADING.match(line))
        if heading:
            line = HEADING.sub("", line).strip()
        objective = OBJECTIVE.fullmatch(line)
        if emphasized:
            in_objectives = False
        elif objective:
            in_objectives = True
            line = (objective.group(1) or "").strip()
            if not line:
                continue
        elif heading:
            in_objectives = False
        elif in_objectives and BULLET.match(line):
            line = BULLET.sub("", line).strip()
        elif in_objectives and last_objective is not None and re.match(r"[a-z]|\d+-[a-z]", line):
            # A wrapped objective continues on the next line of the slide.
            joined = last_objective["title"] + " " + line
            if len(joined) <= 180 and len(joined.split()) <= 24:
                last_objective["title"] = joined
            continue
        elif in_objectives and re.fullmatch(r"\d{1,4}", line):
            continue
        elif at_page_start:
            # Slide title candidate, not a verified clinical fact. A quiz slide
            # title ("What is the rhythm?") names no concept of its own.
            at_page_start = False
            slide_title = line
            if lecture_title is None:
                lecture_title = re.sub(r"\s+", " ", line.casefold()).strip()
            if line.rstrip().endswith("?"):
                continue
        else:
            in_objectives = False
            continue
        at_page_start = False
        if not 5 <= len(line) <= 180 or len(line.split()) > 24:
            continue
        if importance_kind(emphasized, in_objectives) != "learning_objective" and not _names_concept(line, lecture_title):
            continue
        key_seen = re.sub(r"\s+", " ", line.casefold()).strip()
        seen[key_seen] = seen.get(key_seen, 0) + 1
        key = re.sub(r"\s+", " ", line.casefold())
        importance = importance if emphasized else "learning_objective" if in_objectives else "standard"
        previous = candidates.get(key)
        if previous is None or PRIORITY[importance] < PRIORITY[previous["importance"]]:
            candidates[key] = {"title": line, "lecture_locator": locator or ("line " + str(line_no)),
                               "objective": None, "importance": importance}
        last_objective = candidates[key] if importance == "learning_objective" else None
    # The first slide title repeated later (as a header or in bold) is the
    # lecture's name, too broad to plan a single question around.
    ordered = [c for c in candidates.values()
               if not (lecture_title and seen.get(lecture_title, 0) >= 2
                       and re.sub(r"\s+", " ", c["title"].casefold()).strip() == lecture_title)]
    if any(c["importance"] in ("highlighted", "bold") for c in ordered):
        ordered.sort(key=lambda c: PRIORITY[c["importance"]])
        # Emphasis raises a concept's priority but must not crowd the slide
        # titles out of the plan: at most half the concepts come from bold or
        # highlighted text, and the rest keep lecture order.
        # A small plan (under 10 concepts) is filled by emphasis first.
        cap = max_concepts // 2 if max_concepts >= 10 else max_concepts
        emphasized = [c for c in ordered if c["importance"] in ("highlighted", "bold")][:cap]
        others = [c for c in ordered if c["importance"] not in ("highlighted", "bold")]
        ordered = [c for c in ordered if c in emphasized or c in others]
    # A long lecture has more slide titles than planning slots. Keep objectives
    # and emphasis, then spread the remaining slots evenly across the lecture
    # so its second half is planned too, not only the first slides.
    if len(ordered) > max_concepts:
        keep = [c for c in ordered if c["importance"] != "standard"][:max_concepts]
        rest = [c for c in ordered if c["importance"] == "standard"]
        room = max_concepts - len(keep)
        if room > 0 and len(rest) > room:
            step = len(rest) / room
            rest = [rest[int(i * step)] for i in range(room)]
        ordered = keep + rest[:max(room, 0)]
    _attach_learning_points(text, ordered)
    return {"concepts": ordered[:max_concepts], "requires_review": True,
            "extraction_method": "deterministic_heading_objective",
            "lecture_text_stored": False, "auto_generate": False}
