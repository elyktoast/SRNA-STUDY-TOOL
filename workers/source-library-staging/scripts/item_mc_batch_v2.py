"""Private staging MC batch authentication and draft neighbor lookup."""
import hashlib
import hmac
import json
import time
from collections import OrderedDict
from threading import Lock
from uuid import UUID

from item_cloudflare_embeddings_v2 import batch_fits, make_embed_many, valid_vector
from source_review_roles_supabase_v2 import ProtectedReviewerRoleStore


def authenticate(environ, action, secret, conn_factory):
    if environ.get("REQUEST_METHOD") != "POST" or not isinstance(secret, str) or len(secret) < 32:
        raise ValueError("Batch authentication required")
    owner = str(UUID(environ.get("HTTP_X_BATCH_OWNER", "")))
    timestamp = environ.get("HTTP_X_BATCH_TIME", "")
    length = int(environ.get("CONTENT_LENGTH", "0"))
    if not timestamp.isascii() or not timestamp.isdigit() or len(timestamp) > 12:
        raise ValueError("Invalid batch time")
    # 32 KiB carries a slot request plus up to 399 prior draft IDs.
    if abs(time.time() - int(timestamp)) > 90 or not 1 <= length <= 32768:
        raise ValueError("Invalid batch envelope")
    body = environ["wsgi.input"].read(length)
    prefix = f"srna-mc-batch-v1\n{action}\n{owner}\n{timestamp}\n".encode()
    signature = hmac.new(secret.encode(), prefix + body, hashlib.sha256).hexdigest()
    if not hmac.compare_digest(signature, environ.get("HTTP_X_BATCH_SIGNATURE", "")):
        raise ValueError("Invalid batch signature")
    with conn_factory() as conn:
        if not ProtectedReviewerRoleStore(conn).is_active_admin(owner):
            raise ValueError("Batch administrator required")
    return owner, json.loads(body)


# An accepted-goal batch allows four attempts per requested question, so a
# 100-question batch can have up to 399 earlier drafts when its last slot runs.
MAX_PRIOR_DRAFTS = 399


def prior_ids(values):
    if not isinstance(values, list) or len(values) > MAX_PRIOR_DRAFTS:
        raise ValueError("Invalid prior drafts")
    ids = [str(UUID(value)) for value in values]
    if len(ids) != len(set(ids)):
        raise ValueError("Duplicate prior draft ID")
    return ids


_vector_cache = OrderedDict()
_vector_cache_lock = Lock()
_VECTOR_CACHE_LIMIT = 2048


def _embed_stems(owner, secret, stems):
    """Fetch unique cache misses in bounded provider requests."""
    vectors = {}
    missing = []
    with _vector_cache_lock:
        for stem in dict.fromkeys(stems):
            key = (owner, stem)
            if key in _vector_cache:
                vectors[stem] = _vector_cache[key]
                _vector_cache.move_to_end(key)
            else:
                if not batch_fits([stem]):
                    raise ValueError("Invalid batch draft stem")
                missing.append(stem)
    if not missing:
        return vectors
    embed = make_embed_many(enabled=True, relay_secret=secret)
    start = 0
    while start < len(missing):
        end = start + 1
        while end < len(missing) and batch_fits(missing[start:end + 1]):
            end += 1
        texts = missing[start:end]
        result = embed(texts)
        if len(result) != len(texts) or any(not valid_vector(vector) for vector in result):
            raise ValueError("Invalid batch draft embeddings")
        with _vector_cache_lock:
            for stem, vector in zip(texts, result):
                vectors[stem] = _vector_cache[owner, stem] = tuple(vector)
                _vector_cache.move_to_end((owner, stem))
            while len(_vector_cache) > _VECTOR_CACHE_LIMIT:
                _vector_cache.popitem(last=False)
        start = end
    return vectors


# Repeat attempts on one lecture focus are assigned a different assessed
# task up front. Without this, later attempts on a narrow learning point
# converge on the same stem and spend the attempt budget on duplicates.
QUESTION_ANGLES = (
    None,
    "interpret a specific finding, measurement, or monitor reading described in a brief clinical case",
    "choose the best next clinical action or decision when the case findings change what should be done",
    "distinguish this concept from a related, commonly confused concept by testing the feature that separates them",
    "identify a limitation, pitfall, or condition under which the usual expectation does not hold",
    "apply the underlying mechanism to predict the consequence of a change described in the case",
)

# Drafts with these statuses can still reach the private bank, so a new
# draft that repeats one is a real duplicate. Held or rejected drafts are
# not in the bank; the serialized final acceptance gate compares every
# candidate with all accepted drafts, including any held draft recovered
# later, so they need not block a new, distinct attempt.
_BLOCKING_STATUSES = ("approved_for_bank", "pending_review")


# Goals step 6: each batch slot gets a target question type. About a third of
# accepted questions are recall; the rest rotate through application types the
# NCE uses, so no single type dominates. The author uses a type only when the
# indexed excerpts support it.
RECALL_TASK = ("test one specific fact from the excerpts (a value, definition, mechanism or named device) "
               "directly, with four parallel near-miss choices from the same narrow concept")
APPLICATION_TASKS = (
    "identify the problem a brief case describes, then choose its consequence or the correct fix (two-step)",
    "include one patient or setup detail that changes which choice is correct; without that detail a different choice would be right",
    "set two clinical goals against each other and choose the action that best balances them",
    "decide whether a monitor or device reading is a true finding or is caused by the equipment or setup",
    "describe how a reading or finding changes over time and ask what the change means",
    "require a calculation from numbers in the excerpts, then a decision based on the result",
    "ask for the FIRST or BEST action among four plausible interventions that differ by priority, safety or timing",
)


def plan_question_task(levels, attempts):
    """Pick this slot's task from the batch so far.

    levels: reasoning levels of questions accepted in this batch.
    attempts: drafts already attempted in this batch (rotates application types).
    """
    accepted = len(levels)
    recall = sum(level == "recall" for level in levels)
    if recall < (accepted + 1) // 3:
        return "recall", RECALL_TASK
    return "application", APPLICATION_TASKS[attempts % len(APPLICATION_TASKS)]


RECALL_CEILING = 0.35


def enforced_level(levels, planned):
    """The level the editorial review enforces (R-1.3 hardening), or None.

    The writer is always asked for the planned task, but forcing application on
    every slot held 43 of about 100 drafts in the first 50-question lecture run:
    many lecture topics only support definition-style questions from the books.
    Application is enforced only once recall already makes up RECALL_CEILING of
    the questions accepted in this batch.
    """
    if planned != "application" or not levels:
        return None
    return "application" if recall_share(levels) >= RECALL_CEILING else None


# The share is taken over at least this many accepted questions. Over a handful
# (2 recall of the first 5 is 40%) every later slot was forced to application:
# the PNS run held 49 of 81 drafts under R-1.3 with only 6 accepted. Three recall
# questions are always free; after that the real share takes over.
RECALL_MIN_SAMPLE = 9


def recall_share(levels):
    return sum(level == "recall" for level in levels) / max(len(levels), RECALL_MIN_SAMPLE)


class BatchContext(tuple):
    __slots__ = ()

    def __new__(cls, lookup, prior_stems=(), repeat_index=0, task=None, level=None, recall_room=False):
        return super().__new__(cls, (lookup, tuple(prior_stems), repeat_index, task, level, recall_room))

    lookup = property(lambda self: self[0])
    prior_stems = property(lambda self: self[1])
    repeat_index = property(lambda self: self[2])
    task = property(lambda self: self[3])
    level = property(lambda self: self[4])
    recall_room = property(lambda self: self[5])

    @property
    def angle(self):
        if self.task:
            return self.task
        if self.repeat_index <= 0:
            return None
        return QUESTION_ANGLES[1 + (self.repeat_index - 1) % (len(QUESTION_ANGLES) - 1)]


def batch_draft_context(lookup, conn, owner, ids, secret, *, topic):
    if lookup is None:
        raise ValueError("Complete semantic index required for MC batches")
    with conn.cursor() as cur:
        rows = []
        if ids:
            cur.execute("""
                select id::text, question_json->>'item_id', question_json->>'stem', topic, status,
                   (select string_agg(o->>'text', ' | ') from jsonb_array_elements(question_json->'options') o
                     where question_json->'key' ? (o->>'id')),
                   case when screening_json->'stages'->'editorial_quality'->>'counted_as' = 'recall' then 'recall'
                        else coalesce(screening_json->'stages'->'editorial_quality'->'audit'->>'reasoning_level',
                            question_json->>'reasoning_level') end
                from source_library_staging.generated_question_drafts_v2
                where owner_uid=%s::uuid and id=any(%s::uuid[])
            """, (owner, ids))
            rows = cur.fetchall()
        # Questions accepted by earlier batches are in the private bank. The
        # final acceptance gate compares with all of them, so screen and
        # steer against them before paying for reviews.
        cur.execute("""
            select id::text, question_json->>'item_id', question_json->>'stem', topic, status,
                   (select string_agg(o->>'text', ' | ') from jsonb_array_elements(question_json->'options') o
                     where question_json->'key' ? (o->>'id')),
                   case when screening_json->'stages'->'editorial_quality'->>'counted_as' = 'recall' then 'recall'
                        else coalesce(screening_json->'stages'->'editorial_quality'->'audit'->>'reasoning_level',
                            question_json->>'reasoning_level') end
            from source_library_staging.generated_question_drafts_v2
            where owner_uid=%s::uuid and status='approved_for_bank' and question_format='MC'
              and not (id=any(%s::uuid[]))
            order by created_at
        """, (owner, ids))
        bank = cur.fetchall()
    if {row[0] for row in rows} != set(ids) or any(not row[1] or not row[2] for row in rows + bank):
        raise ValueError("Batch draft comparison unavailable")
    levels = [row[6] for row in rows if row[4] == "approved_for_bank" and len(row) > 6]
    planned, task = plan_question_task(levels, len(rows))
    level = enforced_level(levels, planned)
    room = recall_share(levels) < RECALL_CEILING
    if not rows and not bank:
        return BatchContext(lookup, task=task, level=level, recall_room=room)
    by_id = {row[0]: (row[2], row[3]) for row in rows}
    # The signed request orders drafts by queue slot. Bound the context sent
    # to the author. Held drafts still steer the author away from repeats.
    recent_stems = {}
    ordered = [by_id[draft_id] for draft_id in reversed(ids)] + [(row[2], row[3]) for row in reversed(bank)]
    for stem, saved_topic in ordered:
        if saved_topic == topic:
            recent_stems.setdefault(" ".join(stem.split())[:400], None)
            if len(recent_stems) == 6:
                break
    repeat_index = (sum(saved_topic == topic for _, saved_topic in by_id.values())
                    + sum(row[3] == topic for row in bank))
    blocking = [(row[1], row[2]) for row in rows + bank if row[4] in _BLOCKING_STATUSES]
    answers = {row[1]: row[5] for row in rows + bank if len(row) > 5}

    def compare(item):
        result = lookup(item)
        prior = [(item_id, stem) for item_id, stem in blocking if item_id != item["item_id"]]
        vectors = _embed_stems(owner, secret, [stem for _, stem in prior]) if prior else {}
        return {**result, "neighbors": [
            *result["neighbors"],
            *({"item_id": item_id, "embedding": vectors[stem],
               **({"answer_text": answers[item_id]} if answers.get(item_id) else {})}
              for item_id, stem in prior),
        ]}
    return BatchContext(compare, tuple(recent_stems), repeat_index, task, level, room)
