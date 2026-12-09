"""Detect reference-list text (bibliography entries) in textbook passages.

A numbered reference entry looks like "103. Vanner R.G, Asai T. Safe use of ...".
Figure captions that end with "Modified from Cormack RS, Lehane J. ..." are not
numbered and stay usable as evidence. Keep this pattern in step with
migrations/006_edition_and_reference_entries.sql, which counts the same entries
in the database for retrieval ranking.
"""
import re

REFERENCE_ENTRY = re.compile(
    r"(?:^|\s)\d{1,4}\.\s+[A-Z][A-Za-z'’-]+(?: [A-Z][A-Za-z'’-]+)?\s+"
    r"[A-Z]{1,3}(?:\.\s?[A-Z]\.?)?[.,]")

# Some books (Stoelting's Co-Existing Disease) list references without numbers,
# so journal citations ("2020;16(2):175") also count, but only from four up:
# a figure caption may credit two or three papers and is still teaching text.
JOURNAL_CITATION = re.compile(r"\d{4}\s*;\s*\d+\s*(?:\(\s*[\dS ]+\s*\))?\s*:\s*[eS]?\d+")
JOURNAL_MIN = 4

# Two numbered entries in one quoted excerpt means the quote is a reference
# list. A whole passage may mix body text with the start of a reference list,
# so passage-level checks use a higher bar.
EXCERPT_THRESHOLD = 2
PASSAGE_THRESHOLD = 3


def reference_entry_count(text):
    """Reference score: numbered entries, or journal citations when there are 4+."""
    if not isinstance(text, str):
        return 0
    journal = len(JOURNAL_CITATION.findall(text))
    return max(len(REFERENCE_ENTRY.findall(text)), journal if journal >= JOURNAL_MIN else 0)


def is_reference_excerpt(text):
    return reference_entry_count(text) >= EXCERPT_THRESHOLD


def is_reference_passage(text):
    return reference_entry_count(text) >= PASSAGE_THRESHOLD
