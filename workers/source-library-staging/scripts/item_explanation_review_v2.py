"""Independent source-only checks of explanatory fields; never clinical approval."""
import json
import re
from item_ai_https_transport_v2 import TransportError


def _exclusive_clinical_claim(field):
    label = field["label"]
    # A named example does not establish the sole cause of an effect. This
    # applies to physiology as well as drug lists, including the key rationale.
    if label != "concept_card.misconception" and re.search(
            r"\b(?:increas(?:e[sd]?|ing)|decreas(?:e[sd]?|ing)|reduc(?:e[sd]?|ing)|"
            r"rais(?:e[sd]?|ing)|caus(?:e[sd]?|ing)|trigger(?:s|ed)?|occur(?:s|red)?)"
            r"\s+(?:only|exclusively)\s+(?:by|with|for|when|in|from|due\s+to)\b",
            field["text"], re.I):
        return True
    if label not in ("concept_card.mechanism", "rationale.core_concept") and not label.startswith(
            ("rationale.distractor_breakdown.", "distractor_evidence.")):
        return False
    return bool(re.search(r"\b(?:are|is)\s+(?:the\s+)?(?:only|sole)\s+(?:[A-Za-z-]+\s+){0,3}"
                          r"(?:agents?|drugs?|causes?|mechanisms?|triggers?|treatments?|pathways?)\b",
                          field["text"], re.I) or re.match(r"\s*Only\b", field["text"], re.I))


def _source_silence_claim(field):
    if not field["label"].startswith(("rationale.distractor_breakdown.", "distractor_evidence.")):
        return False
    return bool(re.search(
        r"\bwithout mentioning\b|\bno statement about\b|"
        r"\b(?:source|passage|textbook|excerpt)\s+(?:does not|doesn't|do not|never)\s+(?:mention|state|describe|support)\b",
        field["text"], re.I))


def fields_for(item):
    fields = []
    for section, names in (("concept_card", ("mechanism", "relevance", "misconception", "counterfactual")),
                           ("rationale", ("core_concept", "why_key_wins", "trap"))):
        for name in names:
            text = item.get(section, {}).get(name)
            if not isinstance(text, str) or not text.strip():
                raise ValueError("Complete explanatory text required")
            if section == "concept_card" and name == "counterfactual":
                # The separate changed-stem blind test grades the option mapping.
                # Here check both clinical premises, not whether a textbook names
                # our answer letters. Match only the complete server-rendered form;
                # never trim arbitrary appended claims from teaching text.
                match = re.fullmatch(r'If "(.{1,200})" is replaced by "(.{1,200})", the best response changes to option(?:\(s\))? [A-F](?:, [A-F])*\.', text)
                if match:
                    text = f'Original clinical condition: {match[1]}. Replacement clinical condition: {match[2]}.'
            fields.append({"id": "e" + str(len(fields)), "label": section + "." + name, "text": text})
    for oid, text in item.get("rationale", {}).get("distractor_breakdown", {}).items():
        if not isinstance(text, str) or not text.strip():
            raise ValueError("Complete option explanations required")
        fields.append({"id": "e" + str(len(fields)), "label": "rationale.distractor_breakdown." + oid, "text": text})
    for oid, entry in item.get("distractor_evidence", {}).items():
        text = entry.get("explanation") if isinstance(entry, dict) else None
        if not isinstance(text, str) or not text.strip():
            raise ValueError("Complete option evidence explanations required")
        fields.append({"id": "e" + str(len(fields)), "label": "distractor_evidence." + oid, "text": text})
    # Per-choice explanations apply a sourced rule to the item's own case.
    # They get a choice-specific mode only when the reviewer also receives
    # that case (case_context); otherwise they stay plain clinical facts.
    key = item.get("key")
    choice_modes = item.get("format") == "MC" and case_context(item) is not None and (
        isinstance(key, list) and len(key) == 1 and isinstance(key[0], str))
    for field in fields:
        label = field["label"]
        choice = label.rsplit(".", 1)[-1] if label.startswith(("rationale.distractor_breakdown.", "distractor_evidence.")) else None
        field["assessment"] = ("misconception_to_refute" if label == "concept_card.misconception"
            else "teaching_application" if label in ("concept_card.relevance", "concept_card.counterfactual", "rationale.trap")
            else ("key_support" if choice in key else "option_refutation") if choice_modes and choice
            else "clinical_fact")
    return fields


def verified_arithmetic_note(item, sources):
    """'[Verified arithmetic: ...]' for a calculation recomputed from the stem and passages, else None."""
    if not isinstance(item.get("calculation"), dict):
        return None
    from item_numeric_grounding import calculated_value
    texts = [s.get("excerpt", "") for s in sources if isinstance(s, dict)]
    value, problem = calculated_value(item, texts)
    if value is None:
        return None
    def show(node):
        if isinstance(node, dict):
            sym = {"add": "+", "subtract": "-", "multiply": "x", "divide": "/"}[node["operation"]]
            return "(" + f" {sym} ".join(show(o) for o in node["operands"]) + ")"
        return f"{node:g}"
    return (f"[Verified arithmetic, recomputed from the stem and cited passages: {show(item['calculation']['steps'])}"
            f" = about {value[0]:g} {item['calculation']['unit']}.]")


def case_context(item):
    """The item's own stem and choices: given case facts, never clinical evidence.

    Excludes the key, rationale and citations so the reviewer still judges
    each explanatory field only against its cited spans.
    """
    stem = item.get("stem")
    options = item.get("options")
    if (not isinstance(stem, str) or not stem.strip() or len(stem) > 2500
            or not isinstance(options, list) or not 2 <= len(options) <= 6):
        return None
    choices = []
    for option in options:
        if (not isinstance(option, dict) or not isinstance(option.get("id"), str)
                or not isinstance(option.get("text"), str) or not option["text"].strip()):
            return None
        choices.append({"id": option["id"], "text": option["text"][:400]})
    return {"stem": stem, "options": choices}


def _batches(fields, size, passages, compact, overhead=0):
    by_sources = {}
    for field in fields:
        by_sources.setdefault(tuple(field["passage_ids"]), []).append(field)
    grouped = [group[i:i+size] for group in by_sources.values()
               for i in range(0, len(group), size)]
    if not compact:
        return grouped
    batches = []
    for group in grouped:
        combined = (batches[-1] if batches else []) + group
        ids = {pid for field in combined for pid in field["passage_ids"]}
        sources = [passages[pid] for pid in sorted(ids)]
        # The wire also includes a separate quote enum per field. Count each
        # allowed quote reference conservatively when estimating packet size.
        estimate = overhead + len(json.dumps([combined, sources], ensure_ascii=False).encode("utf-8"))
        estimate += sum(18 * len(passages[pid]["quote_spans"])
                        for field in combined for pid in field["passage_ids"])
        if batches and len(combined) <= size and estimate <= 5400:
            batches[-1] = combined
        else:
            batches.append(group)
    return batches


def _scoped_fields(item):
    fields = fields_for(item)
    # Only source passages actually cited by this question may justify it.
    cited = {e["passage_id"] for e in item.get("evidence", [])}
    allowed = {}
    for field in fields:
        label = field["label"]
        ids = (item.get("concept_card", {}).get("evidence_ids", list(cited))
               if label.startswith("concept_card.") else
               item.get("distractor_evidence", {}).get(label.rsplit(".", 1)[-1], {}).get("passage_ids", list(cited))
               if label.startswith(("rationale.distractor_breakdown.", "distractor_evidence.")) else list(cited))
        allowed[field["id"]] = set(ids)
    for field in fields:
        field["passage_ids"] = sorted(allowed[field["id"]] & cited)
    return fields, cited, allowed


_UNSUPPORTED_PREFIX = "Explanatory claim lacks affirmative indexed support: "


def _reusable_verdicts(item, fields, prior):
    """Completed supporting verdicts for fields a repair left exactly unchanged.

    A field keeps an earlier supported verdict only when its text, assessment
    mode and cited passages match and the item's case (stem and choices) is
    identical: the reviewer would see the same input. Fields that were flagged
    are reviewed again with the rest of the repaired item, as before.
    """
    if not isinstance(prior, tuple) or len(prior) != 2:
        return {}
    prior_item, prior_report = prior
    if (not isinstance(prior_item, dict) or not isinstance(prior_report, dict)
            or prior_report.get("status") not in ("pass", "flag")
            or case_context(prior_item) != case_context(item)):
        return {}
    try:
        previous, _, _ = _scoped_fields(prior_item)
    except (ValueError, TypeError, AttributeError, KeyError):
        return {}
    signature = lambda f: (f["label"], f["text"], f["assessment"], tuple(f["passage_ids"]))
    before = {f["label"]: signature(f) for f in previous}
    unchanged = {f["label"] for f in fields if before.get(f["label"]) == signature(f)}
    flagged = {issue.get("field") for issue in prior_report.get("issues") or [] if isinstance(issue, dict)}
    unchanged -= flagged
    verdicts = {}
    for group in prior_report.get("source_support") or []:
        quotes = group.get("quotes") if isinstance(group, dict) else None
        if not isinstance(quotes, list) or not quotes:
            continue
        for label in group.get("fields") or []:
            if label in unchanged and label not in verdicts:
                verdicts[label] = {"quotes": quotes}
    return verdicts


def review(item, sources, reviewer, *, batch_size=None, compact_scopes=False, prior=None):
    """The caller supplies a distinct authenticated model; outages stay pending.

    prior=(earlier_item, earlier_report) reuses completed verdicts for fields
    a repair left unchanged; only changed fields are sent for review.
    """
    pending = {"status": "pending", "issues": [], "can_publish": False,
               "clinical_truth_verified": False, "human_review_required": True}
    try:
        fields, cited, allowed = _scoped_fields(item)
        trusted = [p for p in sources if p["passage_id"] in cited]
        if not trusted or len(trusted) != len(cited):
            raise ValueError("Cited indexed explanatory evidence unavailable")
        from item_source_quote_spans_v2 import prepare
        packet, lookup = prepare({"source_passages": trusted})
        reused = _reusable_verdicts(item, fields, prior)
        # The locked MC plan stores the same option explanation in the
        # rationale and the evidence map. Review an exact matching pair once
        # and carry its verdict back to both fields for the audit.
        submitted = []
        represented = {}
        rationale_prefix = "rationale.distractor_breakdown."
        evidence_prefix = "distractor_evidence."
        rationale_fields = {f["label"]: f for f in fields}
        for field in fields:
            label = field["label"]
            paired = (rationale_fields.get(rationale_prefix + label[len(evidence_prefix):])
                      if item.get("format") == "MC" and label.startswith(evidence_prefix) else None)
            if paired and all(paired[k] == field[k] for k in ("text", "assessment", "passage_ids")):
                represented[paired["id"]].append(field["id"])
            else:
                submitted.append(field)
                represented[field["id"]] = [field["id"]]
        by_id = {f["id"]: f for f in fields}
        reused_ids = {fid for field in submitted for fid in represented[field["id"]]
                      if all(by_id[alias]["label"] in reused for alias in represented[field["id"]])}
        submitted = [field for field in submitted if field["id"] not in reused_ids]
        size = len(fields) if batch_size is None else batch_size
        if type(size) is not int or size < 1 or (batch_size is not None and size > 50):
            raise ValueError("Invalid explanatory batch size")
        result = {"supported_groups":[], "unsupported":[]}
        source_by_id = {passage["passage_id"]: passage for passage in packet["source_passages"]}
        context = case_context(item)
        note = verified_arithmetic_note(item, sources)
        if context and note:
            # A recomputed calculation is a given of the case, like the stem's
            # values: the reviewer may accept its result without a source quote.
            context = {**context, "stem": (context["stem"] + " " + note)[:2500]}
        overhead = len(json.dumps(context, ensure_ascii=False).encode("utf-8")) if context else 0
        batches = _batches(submitted, size, source_by_id, compact_scopes, overhead)
        def review_part(batch):
            source_ids = {pid for field in batch for pid in field["passage_ids"]}
            return reviewer({"step": "explanation_review", "rules_version": "2.0",
                "auto_publish": False, "independent": True, "fields": batch,
                **({"case_context": context} if context else {}),
                "source_passages": [p for p in packet["source_passages"] if p["passage_id"] in source_ids]})

        from item_ai_provider_v2 import UNCITED_SUPPORT
        completed_batches = 0
        rate_split_used = malformed_split_used = False
        uncited_retried = set()
        work = list(batches)
        while work:
            batch = work.pop(0)
            batch_ids = {f["id"] for f in batch}
            try:
                part = review_part(batch)
            except TransportError as exc:
                if not compact_scopes or exc.rule not in ("PROVIDER_REQUEST_SIZE", "PROVIDER_RATE_LIMIT", "PROVIDER_OUTPUT_TRUNCATED") or len(batch) < 2:
                    raise
                if exc.rule == "PROVIDER_RATE_LIMIT":
                    if rate_split_used:
                        raise
                    rate_split_used = True
                if exc.rule == "PROVIDER_OUTPUT_TRUNCATED":
                    if malformed_split_used:
                        raise
                    malformed_split_used = True
                # Only an incomplete or rejected request is split. A returned judgment is
                # never solicited again, and each field retains its sources.
                middle = len(batch) // 2
                work[0:0] = (batch[:middle], batch[middle:])
                continue
            except ValueError as exc:
                # A batch with unbound or missing citations cannot establish
                # support. Retry its fields once in smaller scoped groups.
                if (not compact_scopes or malformed_split_used or len(batch) < 2
                        or str(exc) not in ("Missing source support", "Incomplete explanatory review",
                                            "Invalid explanatory judgments")):
                    raise
                malformed_split_used = True
                middle = len(batch) // 2
                work[0:0] = (batch[:middle], batch[middle:])
                continue
            completed_batches += 1
            if (not isinstance(part, dict) or set(part) != {"supported_groups", "unsupported"}
                    or not isinstance(part["supported_groups"], list) or not isinstance(part["unsupported"], list)):
                raise ValueError("Incomplete explanatory review")
            returned = [fid for g in part["supported_groups"] for fid in g["field_ids"]] + [f["field_id"] for f in part["unsupported"]]
            if len(returned) != len(batch_ids) or set(returned) != batch_ids:
                raise ValueError("Every explanatory field must be reviewed")
            uncited = [f for f in part["unsupported"] if isinstance(f, dict) and f.get("reason") == UNCITED_SUPPORT]
            # Those fields received no valid judgment. Each is asked once more on
            # its own (per field, not once per review); every returned judgment
            # above is kept. A field that again comes back uncited is held.
            retry = [f for f in uncited if f["field_id"] not in uncited_retried]
            if retry:
                ids = {f["field_id"] for f in retry}
                uncited_retried.update(ids)
                part = {**part, "unsupported": [f for f in part["unsupported"] if f not in retry]}
                work.insert(0, [field for field in batch if field["id"] in ids])
                uncited = [f for f in uncited if f not in retry]
            if uncited:
                part = {**part, "unsupported": [
                    {**f, "reason": "Reviewer asserted support without citing a source span"}
                    if f in uncited else f for f in part["unsupported"]]}
            result["supported_groups"].extend(
                {**group, "field_ids": [alias for fid in group["field_ids"] for alias in represented[fid]]}
                for group in part["supported_groups"])
            result["unsupported"].extend(
                {**finding, "field_id": alias}
                for finding in part["unsupported"] for alias in represented[finding["field_id"]])
        if not isinstance(result, dict) or set(result) != {"supported_groups", "unsupported"}:
            raise ValueError("Incomplete explanatory review")
        if not isinstance(result["supported_groups"], list) or not isinstance(result["unsupported"], list):
            raise ValueError("Invalid explanatory judgments")
        expected = {f["id"]: f["label"] for f in fields}
        exclusive = {f["id"] for f in fields if _exclusive_clinical_claim(f)}
        seen, evidence = set(), []
        issues = [{"rule_id":"R-2.4", "field":f["label"],
                   "message":"Source silence cannot establish that this option is false; affirmative contradiction is required"}
                  for f in fields if _source_silence_claim(f)]
        for group in result["supported_groups"]:
            if not isinstance(group, dict) or set(group) != {"field_ids", "quote_refs"}:
                raise ValueError("Invalid supported fields")
            ids, refs = group["field_ids"], group["quote_refs"]
            if not isinstance(ids, list) or not ids or not isinstance(refs, list) or not 1 <= len(refs) <= 8:
                raise ValueError("Missing source support")
            quotes = []
            for ref in refs:
                if not isinstance(ref, dict) or set(ref) != {"passage_id", "span_id"}:
                    raise ValueError("Invalid source span")
                pid, sid = ref["passage_id"], ref["span_id"]
                if not isinstance(pid, str) or not isinstance(sid, str) or pid not in lookup or sid not in lookup[pid]:
                    raise ValueError("Unknown source span")
                quote = lookup[pid][sid]
                # A fragment such as a short table cell cannot carry a claim.
                # Ignore it; the field still needs at least one usable quote.
                if 6 <= len(quote) <= 300:
                    quotes.append({"passage_id": pid, "quote": quote})
            if not quotes:
                for fid in ids:
                    if not isinstance(fid, str) or fid not in expected or fid in seen:
                        raise ValueError("Missing, repeated or unknown explanatory field")
                    seen.add(fid)
                    issues.append({"rule_id": "R-2.4", "field": expected[fid],
                                   "message": "Explanatory claim lacks affirmative indexed support: cited spans are too short or too long to quote"})
                continue
            for fid in ids:
                if not isinstance(fid, str) or fid not in expected or fid in seen:
                    raise ValueError("Missing, repeated or unknown explanatory field")
                if any(q["passage_id"] not in allowed[fid] for q in quotes):
                    raise ValueError("Support not cited for this explanatory field")
                seen.add(fid)
                if fid in exclusive and not any(re.search(r"\b(?:only|sole|exclusively|exhaustive)\b", q["quote"], re.I) for q in quotes):
                    issues.append({"rule_id":"R-2.4", "field":expected[fid],
                                   "message":"Exclusive clinical wording lacks explicit exclusivity in its cited supporting quotation"})
            flagged = {issue["field"] for issue in issues}
            supported = [expected[fid] for fid in ids if expected[fid] not in flagged]
            if supported:
                evidence.append({"fields": supported, "quotes": quotes})
        for finding in result["unsupported"]:
            if not isinstance(finding, dict) or set(finding) != {"field_id", "reason"}:
                raise ValueError("Invalid unsupported finding")
            fid, reason = finding["field_id"], finding["reason"]
            if (not isinstance(fid, str) or fid not in expected or fid in seen
                    or not isinstance(reason, str) or not reason.strip() or len(reason) > 400):
                raise ValueError("Invalid unsupported field")
            seen.add(fid)
            issues.append({"rule_id": "R-2.4", "field": expected[fid],
                           "message": "Explanatory claim lacks affirmative indexed support: " + reason.strip()})
        for fid in sorted(reused_ids):
            if fid in seen:
                raise ValueError("Missing, repeated or unknown explanatory field")
            seen.add(fid)
            verdict = reused[expected[fid]]
            if "issues" in verdict:
                issues.extend(dict(issue) for issue in verdict["issues"])
                continue
            if fid in exclusive and not any(re.search(r"\b(?:only|sole|exclusively|exhaustive)\b", q["quote"], re.I)
                                            for q in verdict["quotes"]):
                issues.append({"rule_id":"R-2.4", "field":expected[fid],
                               "message":"Exclusive clinical wording lacks explicit exclusivity in its cited supporting quotation"})
                continue
            if expected[fid] not in {issue["field"] for issue in issues}:
                evidence.append({"fields": [expected[fid]], "quotes": verdict["quotes"]})
        if seen != set(expected):
            raise ValueError("Every explanatory field must be reviewed")
        return {**pending, "status": "flag" if issues else "pass", "issues": issues,
                "checked_fields": list(expected.values()), "source_support": evidence, "batch_count":completed_batches,
                **({"reused_fields": sorted(expected[fid] for fid in reused_ids)} if reused_ids else {})}
    except Exception as exc:
        rule = getattr(exc, "rule", "REVIEW_RESPONSE_INVALID")
        allowed = {"PROVIDER_RATE_LIMIT", "PROVIDER_TIMEOUT", "PROVIDER_UPSTREAM", "PROVIDER_AUTH", "PROVIDER_FORBIDDEN",
                   "PROVIDER_REQUEST_REJECTED", "PROVIDER_REQUEST_SIZE", "PROVIDER_OUTPUT_TRUNCATED", "PROVIDER_NETWORK", "PROVIDER_RESPONSE", "PROVIDER_MODEL_UNAVAILABLE"}
        # Only fixed local validation messages may become diagnostics.
        messages = {"Incomplete explanatory review", "Invalid explanatory judgments",
                    "Invalid supported fields", "Missing source support", "Invalid source span",
                    "Unknown source span", "Source quote outside bounds",
                    "Missing, repeated or unknown explanatory field",
                    "Support not cited for this explanatory field", "Invalid unsupported finding",
                    "Invalid unsupported field", "Every explanatory field must be reviewed",
                    "Complete explanatory text required", "Complete option explanations required",
                    "Complete option evidence explanations required", "Cited indexed explanatory evidence unavailable",
                    "Invalid explanatory batch size", "Invalid independent explanatory review request",
                    "Invalid explanatory source alias", "Unknown explanatory source alias",
                    "Provider response must be an object", "Provider did not return a valid JSON object",
                    "Provider output must be a JSON object"}
        return {**pending, "provider_rule": rule if rule in allowed else "REVIEW_RESPONSE_INVALID",
                "review_error": str(exc) if str(exc) in messages else None,
                "exception_type": type(exc).__name__ if type(exc).__name__ in
                    ("ValueError","TypeError","KeyError","ProviderError","TransportError","RuntimeError") else "Other"}
