"""Goals step 12: plan an MC batch from an NCE or SEE domain instead of a lecture.

Questions are split across domains by the official NBCRNA domain weights
(board_item_quality.BLUEPRINTS). The outline gives no official weights below
the domain, so each domain's share is split evenly across its sections that
have numbered objectives, then rotated across those objectives. Sections with
no numbered objectives cannot be classified (item_board_quality_v2.classification)
and are left out.
"""
from board_item_quality import BLUEPRINTS, blueprint_counts
from nbcrna_taxonomy import OBJECTIVES, SECTIONS

ROMAN = dict(zip(SECTIONS, ("I", "II", "III", "IV")))
DOMAIN_BY_ROMAN = {roman: name for name, roman in ROMAN.items()}


def _even(total, keys):
    """Largest-remainder even split that keeps the exact total."""
    keys = list(keys)
    if not keys:
        return {}
    base, extra = divmod(total, len(keys))
    return {key: base + (1 if index < extra else 0) for index, key in enumerate(keys)}


def blueprint_jobs(mode, count, *, domain=None, section=None, textbook_id="all"):
    """Return MC batch jobs: topic, mode, domain, section, objective, format, textbook_id.

    domain and section are optional Roman numeral and letter filters.
    """
    if mode not in BLUEPRINTS:
        raise ValueError("Mode must be NCE or SEE")
    if type(count) is not int or not 1 <= count <= 100:
        raise ValueError("Count must be 1 to 100")
    if domain is not None and domain not in DOMAIN_BY_ROMAN:
        raise ValueError("Unknown blueprint domain")
    if section is not None and domain is None:
        raise ValueError("A section needs its domain")
    if domain is None:
        domain_counts = blueprint_counts(count, BLUEPRINTS[mode])
    else:
        domain_counts = {DOMAIN_BY_ROMAN[domain]: count}
    jobs = []
    for name, share in domain_counts.items():
        sections = [s for s in SECTIONS[name] if OBJECTIVES.get(name, {}).get(s)]
        if section is not None:
            if section not in sections:
                raise ValueError("Section has no numbered objectives")
            sections = [section]
        for letter, n in _even(share, sections).items():
            labels = OBJECTIVES[name][letter]
            for index in range(n):
                number = index % len(labels) + 1
                jobs.append({
                    "topic": SECTIONS[name][letter] + " — " + labels[number - 1],
                    "mode": mode, "domain": ROMAN[name], "section": letter,
                    "objective": f"{ROMAN[name]}.{letter}.{number}",
                    "format": "MC", "textbook_id": textbook_id,
                })
    # Interleave domains so early attempts cover the whole blueprint.
    by_domain = {}
    for job in jobs:
        by_domain.setdefault(job["domain"], []).append(job)
    ordered = []
    while any(by_domain.values()):
        for queue in by_domain.values():
            if queue:
                ordered.append(queue.pop(0))
    return ordered
