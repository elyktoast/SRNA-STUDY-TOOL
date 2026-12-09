"""Deterministic v2.0 editorial checks; flags are not clinical judgments."""
import re

ABSOLUTES = re.compile(r"\b(always|never|only|sole|all|none|completely)\b", re.I)
WORDS = re.compile(r"[A-Za-z0-9]+")


FOREIGN_SCRIPT = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\u0400-\u04ff]")
DANGLING_END = re.compile(r"(?:\b(?:a|an|the|of|to|and|or|with|from|by|for|in|on|at|that|which|than|as|into|between|during)|[,;:(\-])\s*$")


BOOK_VOICE = re.compile(
    r"\b(?:Barash|Miller|Nagelhout|Stoelting|Flood|Hines|Jaffe|Ehrenwerth|Gropper|Elisha|"
    r"the (?:textbook|text|source|passage|excerpt|book|author|lecture)s?)(?:'s)?\s+"
    r"(?:states?|says|notes?|reports?|describes?|explains?|indicates?|advises?|recommends?|adds?|mentions?)\b", re.I)
POINTS_TO_KEY = re.compile(r"\bthe correct answer is\b|^\s*(?:too (?:narrow|broad)|not true|incorrect|wrong)\s*[.;:]?\s*$", re.I)


def _explanations(item):
    rationale = item.get("rationale") if isinstance(item.get("rationale"), dict) else {}
    out = [("rationale." + k, v) for k, v in rationale.items() if isinstance(v, str)]
    out += [("rationale.distractor_breakdown." + k, v)
            for k, v in (rationale.get("distractor_breakdown") or {}).items() if isinstance(v, str)]
    out += [("distractor_evidence." + k, (v or {}).get("explanation"))
            for k, v in (item.get("distractor_evidence") or {}).items()
            if isinstance(v, dict) and isinstance(v.get("explanation"), str)]
    return out


def rationale_voice_issues(item):
    """Explanations teach the fact; citations carry the source (goals: multi-source rationales)."""
    issues, key = [], set(item.get("key") or [])
    voiced = sorted({field for field, text in _explanations(item) if BOOK_VOICE.search(text)})
    if voiced:
        issues.append({"rule_id": "R-9.4", "field": voiced[0],
                       "message": "Explanation credits one book or the lecture in the sentence ('X states'); state the fact and let the citations show the sources"})
    lazy = sorted({field for field, text in _explanations(item)
                   if field.rsplit(".", 1)[-1] not in key and field.rsplit(".", 1)[-1] not in ("core_concept", "why_key_wins", "trap")
                   and POINTS_TO_KEY.search(text)})
    if lazy:
        issues.append({"rule_id": "R-9.5", "field": lazy[0],
                       "message": "A wrong-choice explanation only points to the key; give the specific reason that choice fails"})
    return issues


def malformed_text_issues(item):
    """Generation glitches that no reviewer needs to pay to discover."""
    issues = []
    options = item.get("options") if isinstance(item.get("options"), list) else []
    texts = [item.get("stem", "")] + [o.get("text", "") for o in options if isinstance(o, dict)]
    rationale = item.get("rationale") if isinstance(item.get("rationale"), dict) else {}
    texts += [v for v in rationale.values() if isinstance(v, str)]
    texts += [v for v in (rationale.get("distractor_breakdown") or {}).values() if isinstance(v, str)]
    if any(isinstance(t, str) and FOREIGN_SCRIPT.search(t) for t in texts):
        issues.append({"rule_id": "R-15.2", "field": "content",
                       "message": "Authored text contains characters from another script; write every field in English"})
    if any(isinstance(o, dict) and isinstance(o.get("text"), str) and DANGLING_END.search(o["text"]) for o in options):
        issues.append({"rule_id": "R-15.2", "field": "options",
                       "message": "An answer choice ends mid-phrase; complete every choice as a full parallel phrase"})
    return issues


_ECHO_STOP = frozenset("""
which what when where while with without from into onto that this these those there their patient patients
following during after before most best first likely next should would could being been have has does
about under over between other than then most more less least each every such only also because
anesthesia anesthetic anesthetics general intraoperative perioperative postoperative preoperative surgery
surgical procedure monitoring monitored clinical
""".split())


def _echo_words(text):
    return {w[:-1] if w.endswith("s") and not w.endswith(("ss", "us", "is")) and len(w) > 5 else w
            for w in re.findall(r"[a-z][a-z-]{3,}", str(text).lower()) if w not in _ECHO_STOP}


def stem_echo_issues(item):
    """R-4.4: a choice that repeats stem words no other choice shares can be picked
    without the tested knowledge (a video laryngoscope question answered 'on the
    video monitor'). Flags the key when it alone echoes two or more stem words."""
    options = item.get("options") or []
    key = set(item.get("key") or [])
    if item.get("format") != "MC" or len(key) != 1 or len(options) < 3:
        return []
    stem = _echo_words(item.get("stem", ""))
    words = {o.get("id"): _echo_words(o.get("text", "")) & stem for o in options if isinstance(o, dict)}
    keyed = next(iter(key))
    others = set().union(*(w for oid, w in words.items() if oid != keyed)) if len(words) > 1 else set()
    echoed = sorted(words.get(keyed, set()) - others)
    if len(echoed) >= 2:
        return [{"rule_id": "R-4.4", "field": "options",
                 "message": "Only the answer repeats stem words (" + ", ".join(echoed) + "); reword so the stem does not point to it"}]
    return []


def check(item, source_texts=()):
    from item_board_quality_v2 import canonical_counterfactual, counterfactual_parts, counterfactual_edit_issues, obsolete_issues
    issues = obsolete_issues(item)
    if item.get("format") not in ("MC", "MS"):
        return issues
    options = item.get("options", [])
    if not isinstance(options, list) or not all(isinstance(o, dict) and isinstance(o.get("text"), str) for o in options):
        return [{"rule_id": "R-15", "message": "Options malformed"}]
    issues.extend(malformed_text_issues(item))
    issues.extend(stem_echo_issues(item))
    if re.search(r"\b(?:described|stated|mentioned|shown)\s+in\s+(?:the\s+)?(?:source|passage|excerpt|textbook)\b|\baccording to (?:the )?(?:source|passage|excerpt|textbook)\b",
                 str(item.get("stem", "")), re.I):
        issues.append({"rule_id":"R-4.2", "field":"stem", "message":"Question must stand alone without referring the learner to an unspecified source passage"})
    if item.get("format") == "MC":
        stem = item.get("stem", "")
        rationale = item.get("rationale") or {}
        proposal = rationale.get("counterfactual_test") if isinstance(rationale, dict) else None
        concept = item.get("concept_card")
        if isinstance(concept, dict):
            parsed = counterfactual_parts(concept.get("counterfactual"))
            if parsed is not None:
                issues.extend(counterfactual_edit_issues(item, parsed))
            proposal = canonical_counterfactual(concept.get("counterfactual")) or proposal
        condition = proposal.get("from_text") if isinstance(proposal, dict) else None
        if isinstance(stem, str) and isinstance(condition, str) and condition.strip():
            condition = condition.rstrip()
            if (stem.startswith(condition + " ")
                    and not condition.endswith((".", "!", "?"))
                    and re.match(r"(?:Which|What|How|Why|When|Where|Who)\b", stem[len(condition):].lstrip())):
                issues.append({"rule_id": "R-4.2", "field": "stem",
                               "message": "Complete the clinical case as a sentence before the standalone question"})
    issues.extend(rationale_voice_issues(item))
    # R-8.5: numbers pass when grounded in a cited passage, a stem case value
    # or a recomputed calculation; see item_numeric_grounding.
    from item_numeric_grounding import issues as numeric_issues
    issues.extend(numeric_issues(item, source_texts))
    raw_key = item.get("key")
    key = set(raw_key) if isinstance(raw_key, list) and all(isinstance(k, str) for k in raw_key) else set()
    lengths = [(o["id"], len(o["text"].split())) for o in options if isinstance(o.get("id"), str)]
    correct = [length for oid, length in lengths if oid in key]
    wrong = [length for oid, length in lengths if oid not in key]
    longer = len(key) == 1 and correct and wrong and max(wrong) > 0 and correct[0] > max(wrong) * 1.15
    if longer and all(length <= 3 for _, length in lengths):
        # Word boundaries in short names are not an explanatory length cue.
        # Require an actual visible-length difference as well; prose retains
        # the unchanged 15% word-count check below.
        chars = [(o["id"], len(" ".join(o["text"].split()))) for o in options if isinstance(o.get("id"), str)]
        key_chars = [n for oid, n in chars if oid in key]
        wrong_chars = [n for oid, n in chars if oid not in key]
        longer = key_chars[0] > max(wrong_chars) * 1.15
    if longer:
        issues.append({"rule_id": "R-6.8", "message": "Key is more than 15% longer than longest distractor"})
    if any(ABSOLUTES.search(o["text"]) for o in options if o.get("id") not in key):
        issues.append({"rule_id": "R-6.10", "message": "Absolute wording in distractor requires review"})
    if any(re.search(r"\b(?:all|none) of the above\b", o["text"], re.I) for o in options):
        issues.append({"rule_id": "R-6.11", "message": "All/none of the above prohibited"})
    if any(re.search(r'\b(?:because|thereby|so that|in order to)\b',o['text'],re.I)
           or (re.match(r"\s*(?:apply(?:ing)?|administer(?:ing)?|giv(?:e|ing)|us(?:e|ing)|provid(?:e|ing))\b", o["text"], re.I)
           and re.search(r"\b(?:because|thereby|so that|in order to|to (?:increase|decrease|prevent|reduce|improve|maximize|maintain|restore))\b", o["text"], re.I)
           )
           for o in options):
        issues.append({"rule_id":"R-6.9", "field":"options", "message":"An answer choice contains its own explanatory rationale"})
    candidates = [("stem", item.get("stem", ""))] + [
        ("options." + str(index) + ".text", option["text"]) for index, option in enumerate(options)]
    sources = [WORDS.findall(source.casefold()) for source in source_texts if isinstance(source, str)]
    source_ngrams = {tuple(src[j:j+8]) for src in sources for j in range(len(src)-7)}
    for field, candidate in candidates:
        tokens = WORDS.findall(candidate.casefold())
        match = next((i for i in range(max(0, len(tokens)-7)) if tuple(tokens[i:i+8]) in source_ngrams), None)
        if match is not None:
            issues.append({"rule_id": "R-2.8", "field": field, "word_start": match,
                           "word_count": 8, "message": "Eight-word source overlap detected"})
            break
    return issues
