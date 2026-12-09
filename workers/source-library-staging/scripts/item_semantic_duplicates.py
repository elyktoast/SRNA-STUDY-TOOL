"""Semantic duplicate candidate screening for v2.0.

Embeddings must be computed in a trusted backend and supplied by caller.
Similarity is a review flag, not a clinical equivalence determination.
"""
from array import array
import math


class IndexedEmbedding(array):
    """An owned snapshot vector whose norm was validated during reconciliation."""

    def __new__(cls, values, squared_norm):
        vector = super().__new__(cls, "d", values)
        vector.norm = math.sqrt(squared_norm)
        return vector


def _norm(vector):
    if (not isinstance(vector, (list, tuple, array)) or not vector
            or any(type(value) not in (int, float) or not math.isfinite(value) for value in vector)):
        raise ValueError("Embedding vectors must be finite nonempty numeric vectors")
    norm = math.sqrt(sum(value * value for value in vector))
    if norm == 0 or not math.isfinite(norm):
        raise ValueError("Embedding norm must be finite and nonzero")
    return norm


def _similarity(a, b, a_norm, b_norm):
    scale = a_norm * b_norm
    if not math.isfinite(scale) or scale == 0:
        raise ValueError("Invalid embedding scale")
    return max(-1.0, min(1.0, sum(x * y for x, y in zip(a, b)) / scale))


def cosine(a, b):
    a_norm, b_norm = _norm(a), _norm(b)
    if len(a) != len(b):
        raise ValueError("Embedding vectors must have equal nonzero dimensions")
    return _similarity(a, b, a_norm, b_norm)


# Goals step 5: two questions with the same correct answer and moderately
# similar stems usually test the same fact by the same reasoning. Questions
# that test one fact from a different angle (new situation, consequence or
# decision) have less similar stems and still pass. Calibrate on the pilot.
SAME_ANSWER_THRESHOLD = 0.75


def answer_signature(text):
    """Normalized correct-answer text used to spot repeated concepts."""
    if not isinstance(text, str):
        return None
    words = "".join(c.lower() if c.isalnum() else " " for c in text).split()
    return " ".join(words) or None


def item_answer_text(item):
    """Correct-answer text of an MC item, joined for multi-key items."""
    try:
        keys = set(item["key"])
        texts = [o["text"] for o in item["options"] if o.get("id") in keys]
    except (KeyError, TypeError, AttributeError):
        return None
    return " | ".join(texts) if texts else None


def screen(candidate_vector, neighbors, threshold=0.85, *, candidate_answer=None,
           same_answer_threshold=SAME_ANSWER_THRESHOLD):
    if type(threshold) not in (int, float) or not math.isfinite(threshold) or not 0 < threshold <= 1:
        raise ValueError("Invalid similarity threshold")
    answer = answer_signature(candidate_answer)
    if not isinstance(neighbors, list):
        raise ValueError("Neighbor list required")
    # Validate the candidate even when the index returns no neighbors.
    candidate_norm = _norm(candidate_vector)
    matches = []
    seen = set()
    for neighbor in neighbors:
        if not isinstance(neighbor, dict) or not isinstance(neighbor.get("item_id"), str) or not neighbor["item_id"].strip():
            raise ValueError("Each semantic neighbor needs a stable item ID")
        if neighbor["item_id"] in seen:
            raise ValueError("Duplicate semantic neighbor ID")
        seen.add(neighbor["item_id"])
        vector = neighbor.get("embedding")
        norm = vector.norm if isinstance(vector, IndexedEmbedding) else _norm(vector)
        if len(candidate_vector) != len(vector):
            raise ValueError("Embedding vectors must have equal nonzero dimensions")
        similarity = _similarity(candidate_vector, vector, candidate_norm, norm)
        same_answer = answer is not None and answer_signature(neighbor.get("answer_text")) == answer
        if similarity >= threshold:
            matches.append({"item_id": neighbor["item_id"], "similarity": round(similarity, 6)})
        elif same_answer and similarity >= same_answer_threshold:
            matches.append({"item_id": neighbor["item_id"], "similarity": round(similarity, 6),
                            "same_answer": True})
    return sorted(matches, key=lambda x: -x["similarity"])
