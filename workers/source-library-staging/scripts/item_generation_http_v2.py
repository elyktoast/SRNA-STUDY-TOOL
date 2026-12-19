"""Authenticated, staging-only WSGI bridge for indexed question generation.

Mount in a trusted Python service with staging PostgreSQL; never in the
Cloudflare upload Worker. Defaults to evidence-only preflight, no model calls.
"""
import io
import json
import re
from uuid import UUID, uuid4

from run_grounded_generation_v2 import execute, CompletedGenerationUnavailable
from item_draft_storage_v2 import save, list_drafts, get_draft, review
from item_generation_checkpoint_store_v2 import lookup_batch_slot, save_once
from item_generation_attempt_v2 import GenerationAlreadyStarted, GenerationBusy
from item_saved_option_review_v2 import complete_option_review, OptionReviewConflict
from item_draft_revalidation_v2 import revalidate
from lecture_to_question_plan import valid_staging_count
from item_draft_revision_storage_v2 import save_revision, list_revisions, RevisionValidationError

MAX_BODY = 8192
FIELDS = {"topic", "mode", "domain", "section", "objective", "format",
          "item_id", "textbook_id", "textbook_ids", "section_id", "include_subsections",
          "page_start", "page_end", "limit", "execute", "confirm_paid_calls", "resume_completed_only"}
REQUIRED = {"topic", "mode", "domain", "section", "objective", "item_id"}



def follow_up_missing_option_review(conn, owner, saved, environment, secret):
    """Finish a batch draft's only unfinished check once, in its own slot.

    Applies only when every other check passed and the option review returned
    no judgment (an unavailable or invalid response). A completed judgment is
    never requested again. Failures leave the draft held and eligible for a
    later manual recovery.
    """
    import logging
    from item_draft_storage_v2 import get_draft
    from item_saved_option_review_v2 import complete_option_review, eligible
    from item_batch_acceptance_v2 import accept_recovered_draft
    draft = get_draft(conn, owner_uid=owner, draft_id=saved["draft_id"])
    if not eligible(draft):
        return saved
    try:
        outcome = complete_option_review(conn, owner_uid=owner, draft_id=saved["draft_id"],
                                         expected_updated_at=draft["updated_at"], environment=environment)
    except Exception as exc:
        conn.rollback()
        logging.getLogger("generation").warning(
            "staging_option_follow_up_unavailable exception_type=%s", type(exc).__name__)
        return saved
    if outcome.get("automated_checks_passed") is not True:
        conn.commit()
        return saved
    conn.commit()
    return accept_recovered_draft(conn, owner_uid=owner, draft_id=saved["draft_id"], secret=secret)

def create_app(*, conn_factory, resolve_admin, environment, semantic_lookup_factory=None, readiness_factory=None):
    if readiness_factory is not None and not callable(readiness_factory):
        raise ValueError("Trusted readiness factory required")
    if semantic_lookup_factory is not None and not callable(semantic_lookup_factory):
        raise ValueError("Trusted semantic lookup factory required")
    if not callable(conn_factory) or not callable(resolve_admin):
        raise ValueError("Trusted connection and admin identity adapters required")
    if environment.get("STAGING_ONLY") != "true":
        raise ValueError("Staging-only service required")

    def app(environ, start_response):
        def respond(status, body, retry_after=None):
            data = json.dumps(body).encode()
            start_response(status, [("Access-Control-Allow-Origin", "https://staging.srnastudytool.com"),
                                   ("Vary", "Origin"), ("Content-Type", "application/json"),
                                   ("Cache-Control", "private, no-store"),
                                   ("X-Content-Type-Options", "nosniff"),
                                   ("Content-Length", str(len(data)))] + ([("Retry-After", str(retry_after))] if type(retry_after) is int and 0 <= retry_after <= 3600 else []))
            return [data]

        path = environ.get("PATH_INFO", "")
        batch_owner = None
        previous_drafts = []
        if path in ("/internal/mc-batch/access", "/internal/mc-batch/run"):
            from item_mc_batch_v2 import authenticate, prior_ids
            if (environment.get("AI_MC_BATCH_ENABLED") != "true"
                    or environment.get("AI_GENERATION_CHECKPOINTS_ENABLED") != "true"):
                return respond("404 Not Found", {"error": "not_found"})
            action = path.rsplit("/", 1)[-1]
            secret = environment.get("STAGING_RECEIPT_SIGNING_SECRET")
            try:
                batch_owner, payload = authenticate(environ, action, secret, conn_factory)
            except Exception:
                return respond("403 Forbidden", {"error": "forbidden"})
            if action == "access":
                return respond("200 OK", {"authorized": True})
            try:
                if set(payload) != {"request", "prior"} or payload["request"].get("format") != "MC":
                    raise ValueError()
                previous_drafts = prior_ids(payload["prior"])
                raw = json.dumps(payload["request"]).encode()
            except (ValueError, TypeError, AttributeError, KeyError):
                return respond("400 Bad Request", {"error": "invalid_batch_slot"})
            path = "/generation/one"
            environ = {**environ, "CONTENT_LENGTH": str(len(raw)), "wsgi.input": io.BytesIO(raw)}

        draft_match = re.fullmatch(r"/generation/drafts/([0-9a-fA-F-]{36})(/review|/revalidate|/revisions|/complete-options)?", path)
        lecture_plan = path == "/generation/lecture-plan"
        blueprint_plan = path == "/generation/blueprint-plan"
        screen_external = path == "/generation/screen-external"
        lecture_file = path == "/generation/lecture-file-plan"
        textbook_list = path == "/generation/textbooks"
        readiness = path == "/generation/index-readiness"
        checkpoint_readiness = path == "/generation/checkpoint-readiness"
        diagnostic = path == "/generation/provider-check"
        if path not in ("/generation/preflight", "/generation/one", "/generation/drafts", "/generation/provider-check", "/generation/index-readiness", "/generation/checkpoint-readiness", "/generation/textbooks", "/generation/lecture-plan", "/generation/lecture-file-plan", "/generation/blueprint-plan", "/generation/screen-external") and not draft_match:
            return respond("404 Not Found", {"error": "not_found"})
        if environ.get("HTTP_ORIGIN") != "https://staging.srnastudytool.com":
            return respond("403 Forbidden", {"error": "forbidden_origin"})
        if environ.get("REQUEST_METHOD") == "OPTIONS":
            requested = environ.get("HTTP_ACCESS_CONTROL_REQUEST_METHOD")
            allowed = ("GET", "POST") if path == "/generation/drafts" or (draft_match and draft_match.group(2) == "/revisions") else (
                ("GET",) if diagnostic or readiness or checkpoint_readiness or textbook_list or (draft_match and draft_match.group(2) not in ("/review", "/revisions", "/complete-options")) else ("POST",))
            headers = {x.strip().lower() for x in environ.get(
                "HTTP_ACCESS_CONTROL_REQUEST_HEADERS", "").split(",") if x.strip()}
            if requested not in allowed or not headers <= {"authorization", "content-type"}:
                return respond("403 Forbidden", {"error": "forbidden_preflight"})
            start_response("204 No Content", [("Access-Control-Allow-Origin", "https://staging.srnastudytool.com"),
                ("Access-Control-Allow-Methods", ", ".join(allowed)),
                ("Access-Control-Allow-Headers", "Authorization, Content-Type"),
                ("Cache-Control", "private, no-store"), ("Vary", "Origin")])
            return [b""]
        method = environ.get("REQUEST_METHOD")
        if path not in ("/generation/preflight", "/generation/one"):
            allowed = ("GET", "POST") if path == "/generation/drafts" or (draft_match and draft_match.group(2) == "/revisions") else (("GET",) if diagnostic or readiness or checkpoint_readiness or textbook_list or (draft_match and draft_match.group(2) not in ("/review", "/revisions", "/complete-options")) else ("POST",))
            if method not in allowed:
                return respond("405 Method Not Allowed", {"error": "method_not_allowed"})
        elif method != "POST":
            return respond("405 Method Not Allowed", {"error": "method_not_allowed"})
        bearer = environ.get("HTTP_AUTHORIZATION", "")
        if batch_owner is None and (not bearer.startswith("Bearer ") or len(bearer) > 8192):
            return respond("401 Unauthorized", {"error": "authentication_required"})
        try:
            owner = batch_owner if batch_owner is not None else resolve_admin(bearer[7:])
            if str(UUID(owner)) != owner.lower():
                raise ValueError('Invalid identity')
        except Exception:
            return respond("403 Forbidden", {"error": "forbidden"})
        if lecture_file:
            if method != "POST":
                return respond("405 Method Not Allowed", {"error": "method_not_allowed"})
            try:
                import base64
                length = int(environ.get("CONTENT_LENGTH", "0"))
                if not 1 <= length <= 36 * 1024 * 1024:
                    raise ValueError("Invalid file request size")
                payload = json.loads(environ["wsgi.input"].read(length))
                if not isinstance(payload, dict) or not {"filename", "file_base64", "textbook_id"} <= payload.keys() or not payload.keys() <= {"filename", "file_base64", "textbook_id", "count", "mode", "format", "domain", "section", "objective", "page_start", "page_end"}:
                    raise ValueError("Invalid lecture file payload")
                raw = base64.b64decode(payload["file_base64"], validate=True)
                if len(raw) > 25 * 1024 * 1024 or type(payload.get("count", 1)) is not int or not valid_staging_count(payload.get("count", 1), payload.get("format", "MC")):
                    raise ValueError("Invalid lecture file")
                start, end = payload.get("page_start"), payload.get("page_end")
                if (start is None) != (end is None) or (
                        start is not None and (type(start) is not int or type(end) is not int
                                               or not 1 <= start <= end <= 500)):
                    raise ValueError("Invalid lecture page range")
                from lecture_file_to_question_plan import prepare_lecture_file_jobs
                with conn_factory() as conn:
                    result = prepare_lecture_file_jobs(conn, owner, raw, payload["filename"], textbook_id=(None if payload["textbook_id"] == "all" else payload["textbook_id"]), item_id_factory=lambda: str(uuid4()), count=payload.get("count", 1), mode=payload.get("mode", "NCE"), format=payload.get("format", "MC"), domain=payload.get("domain"), section=payload.get("section"), objective=payload.get("objective"), enable_ocr=True, page_start=payload.get("page_start"), page_end=payload.get("page_end"))
                return respond("200 OK", result)
            except ValueError as exc:
                # Report an oversized extracted lecture separately from malformed uploads.
                if str(exc) == "Extracted lecture exceeds planning limit; select relevant pages":
                    return respond("422 Unprocessable Entity", {"error": "lecture_text_exceeds_planning_limit", "action": "select_smaller_page_range"})
                import logging
                logging.getLogger(__name__).warning("invalid_lecture_file_request reason=%s", type(exc).__name__)
                return respond("400 Bad Request", {"error": "invalid_lecture_file_request"})
            except (TypeError, KeyError, UnicodeError, json.JSONDecodeError, base64.binascii.Error):
                return respond("400 Bad Request", {"error": "invalid_lecture_file_request"})
            except Exception as exc:
                import logging
                logging.getLogger(__name__).exception("lecture_file_planning_unavailable exception_type=%s", type(exc).__name__)
                return respond("503 Service Unavailable", {"error": "lecture_file_planning_unavailable"})
        if screen_external:
            # Questions written outside the tool (Claude in chat) are queued in
            # external_question_submissions and screened here by every stage.
            if method != "POST":
                return respond("405 Method Not Allowed", {"error": "method_not_allowed"})
            if environment.get("AI_GENERATION_OPT_IN") != "true":
                return respond("403 Forbidden", {"error": "generation_disabled"})
            try:
                length = int(environ.get("CONTENT_LENGTH", "0"))
                data = json.loads(environ["wsgi.input"].read(length)) if 0 < length <= 256 else {}
                if not isinstance(data, dict) or not data.keys() <= {"limit", "mode", "since"} \
                        or data.get("mode", "screen") not in ("screen", "recheck_cross_book", "corroborate_approved", "repeat_calibration", "repeat_sweep", "fixed_test_set", "batch_report"):
                    raise ValueError("Invalid screening request")
                from screen_external_submissions_v2 import screen_pending, recheck_cross_book
                if data.get("mode") == "batch_report":
                    from batch_report_v2 import batch_report
                    with conn_factory() as conn:
                        result = batch_report(conn, owner, data.get("since"))
                    return respond("200 OK", {"screened": [result], "published": False})
                if data.get("mode") == "repeat_calibration":
                    # Read-only: similarity of same-answer pairs among approved drafts.
                    import json as _json, os as _os
                    from item_mc_batch_v2 import _embed_stems
                    from item_repeat_check_v2 import calibrate
                    with open(_os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "bank_repeats.json"), encoding="utf-8") as f:
                        known = [(r["drop"], r["keep"]) for r in _json.load(f)["repeats"]]
                    secret = environment.get("STAGING_RECEIPT_SIGNING_SECRET")
                    with conn_factory() as conn:
                        rows = calibrate(conn, owner, lambda texts: _embed_stems(owner, secret, texts), known)
                    return respond("200 OK", {"screened": rows[:150] + [r for r in rows[150:] if r["known_repeat"]],
                                              "published": False})
                if data.get("mode") == "fixed_test_set":
                    from screen_external_submissions_v2 import live_fixed_test_set
                    return respond("200 OK", {"screened": live_fixed_test_set(environment), "published": False})
                if data.get("mode") == "repeat_sweep":
                    # Goals step 5 on the existing bank: later repeats leave it.
                    from item_mc_batch_v2 import _embed_stems
                    from item_repeat_check_v2 import sweep
                    from screen_external_submissions_v2 import default_reviewer
                    secret = environment.get("STAGING_RECEIPT_SIGNING_SECRET")
                    reviewer = default_reviewer(environment) if environment.get("AI_REPEAT_REVIEW_OPT_IN") == "true" else None
                    with conn_factory() as conn:
                        found = sweep(conn, owner, lambda texts: _embed_stems(owner, secret, texts), reviewer,
                                      confirm=environment.get("AI_CONFIRM_FLAGS_OPT_IN") == "true")
                    return respond("200 OK", {"screened": found, "published": False})
                if data.get("mode") == "corroborate_approved":
                    from corroborate_approved_v2 import corroborate_approved
                    outcomes = corroborate_approved(conn_factory, owner, environment, limit=data.get("limit", 10))
                    return respond("200 OK", {"screened": outcomes, "published": False})
                if data.get("mode") == "recheck_cross_book":
                    outcomes = recheck_cross_book(conn_factory, owner, environment,
                                                  environment.get("STAGING_RECEIPT_SIGNING_SECRET", ""),
                                                  limit=data.get("limit", 5))
                    return respond("200 OK", {"screened": outcomes, "published": False})
                outcomes = screen_pending(conn_factory, owner, environment,
                                          environment.get("STAGING_RECEIPT_SIGNING_SECRET", ""),
                                          limit=data.get("limit", 1),
                                          semantic_lookup_factory=semantic_lookup_factory)
                return respond("200 OK", {"screened": outcomes, "published": False})
            except (ValueError, TypeError, json.JSONDecodeError):
                return respond("400 Bad Request", {"error": "invalid_screening_request"})
            except Exception as exc:
                import logging
                logging.getLogger(__name__).exception("external_screening_unavailable exception_type=%s", type(exc).__name__)
                return respond("503 Service Unavailable", {"error": "external_screening_unavailable"})
        if blueprint_plan:
            # Goals step 12: plan a batch from an NCE/SEE domain by official
            # domain weights. Planning only: no model calls, no writes.
            if method != "POST":
                return respond("405 Method Not Allowed", {"error": "method_not_allowed"})
            try:
                length = int(environ.get("CONTENT_LENGTH", "0"))
                if not 1 <= length <= 2048:
                    raise ValueError("Invalid blueprint request length")
                data = json.loads(environ["wsgi.input"].read(length))
                if (not isinstance(data, dict) or not {"mode", "count"} <= data.keys()
                        or not data.keys() <= {"mode", "count", "domain", "section", "textbook_id", "target_per_domain"}):
                    raise ValueError("Invalid blueprint request")
                book = data.get("textbook_id", "all")
                if not isinstance(book, str) or not 1 <= len(book) <= 200:
                    raise ValueError("Invalid blueprint textbook")
                from blueprint_plan import blueprint_jobs
                bank_counts = {}
                try:  # Coverage of the bank so far; planning still works without it.
                    with conn_factory() as conn:
                        with conn.cursor() as cur:
                            cur.execute("""select question_json->>'objective', count(*)
                                             from source_library_staging.generated_question_drafts_v2
                                            where owner_uid = %s and status = 'approved_for_bank'
                                              and question_json->>'objective' is not null group by 1""", (owner,))
                            bank_counts = {code: n for code, n in cur.fetchall()}
                except Exception:
                    bank_counts = {}
                target = data.get("target_per_domain")
                if target is not None:
                    if type(target) is not int or not 1 <= target <= 10000 or data.get("domain") or data.get("section"):
                        raise ValueError("Invalid fill target")
                    domain_counts = {}
                    for code, n in bank_counts.items():
                        roman = str(code).split(".")[0]
                        domain_counts[roman] = domain_counts.get(roman, 0) + n
                    from blueprint_plan import fill_jobs
                    jobs = fill_jobs(data["mode"], data["count"], domain_counts, bank_counts, target, textbook_id=book)
                else:
                    jobs = blueprint_jobs(data["mode"], data["count"], domain=data.get("domain"),
                                          section=data.get("section"), textbook_id=book, bank_counts=bank_counts)
                return respond("200 OK", {"requested": data["count"], "count": len(jobs),
                                          "jobs": [{"path": "/generation/preflight", "body": job} for job in jobs],
                                          "auto_generate": False, "auto_publish": False,
                                          "database_writes": False, "paid_calls_requested": False,
                                          "weights": "NBCRNA domain weights",
                                          "objectives_least_covered_first": bool(bank_counts)})
            except (ValueError, TypeError, KeyError, UnicodeError, json.JSONDecodeError):
                return respond("400 Bad Request", {"error": "invalid_blueprint_request"})
        if lecture_plan:
            if method != "POST":
                return respond("405 Method Not Allowed", {"error": "method_not_allowed"})
            try:
                length = int(environ.get("CONTENT_LENGTH", "0"))
                if not 1 <= length <= 16384:
                    raise ValueError("Invalid lecture request length")
                data = json.loads(environ["wsgi.input"].read(length))
                if (not isinstance(data, dict) or
                        not {"lecture_text", "textbook_id"} <= data.keys() or
                        not data.keys() <= {"lecture_text", "textbook_id", "mode",
                                            "format", "count", "domain", "section", "objective"}):
                    raise ValueError("Invalid lecture request")
                lecture_text, book = data["lecture_text"], data["textbook_id"]
                if (not isinstance(lecture_text, str) or not 1 <= len(lecture_text.strip()) <= 12000
                        or not isinstance(book, str) or not 1 <= len(book) <= 200
                        or type(data.get("count", 1)) is not int
                        or not valid_staging_count(data.get("count", 1), data.get("format", "MC"))):
                    raise ValueError("Invalid lecture input")
                from lecture_to_question_plan import prepare_staging_jobs
                with conn_factory() as conn:
                    result = prepare_staging_jobs(
                        conn, owner, lecture_text, textbook_id=(None if book == 'all' else book),
                        item_id_factory=lambda: str(uuid4()),
                        mode=data.get("mode", "NCE"), format=data.get("format", "MC"),
                        count=data.get("count", 1), domain=data.get("domain"),
                        section=data.get("section"), objective=data.get("objective"))
                return respond("200 OK", result)
            except (ValueError, TypeError, KeyError, UnicodeError, json.JSONDecodeError):
                return respond("400 Bad Request", {"error": "invalid_lecture_request"})
            except Exception:
                return respond("503 Service Unavailable", {"error": "lecture_planning_unavailable"})
        if textbook_list:
            try:
                with conn_factory() as conn:
                    with conn.cursor() as cur:
                        cur.execute("""
                            select id::text, filename
                            from source_library_staging.textbooks
                            where owner_uid=%s::uuid and status='ready'
                            order by filename, id
                            limit 200
                        """, (owner,))
                        books = [{"id": row[0], "title": row[1]} for row in cur.fetchall()]
                return respond("200 OK", {"textbooks": books})
            except Exception:
                return respond("503 Service Unavailable", {"error": "textbook_list_unavailable"})
        if checkpoint_readiness:
            if method != "GET":
                return respond("405 Method Not Allowed", {"error": "method_not_allowed"})
            try:
                # Only the authenticated admin reaches this query. No writes or provider calls.
                with conn_factory() as conn:
                    with conn.cursor() as cur:
                        cur.execute("""
                          select current_database() = 'postgres',
                            to_regclass('source_library_staging.generation_checkpoints_v2') is not null,
                            has_table_privilege(current_user,
                              'source_library_staging.generation_checkpoints_v2', 'SELECT'),
                            has_table_privilege(current_user,
                              'source_library_staging.generation_checkpoints_v2', 'INSERT'),
                            has_table_privilege(current_user,'source_library_staging.generation_attempts_v2','SELECT,INSERT,UPDATE')
                        """)
                        row = cur.fetchone()
                ready = bool(row and len(row) == 5 and all(v is True for v in row))
                return respond("200 OK" if ready else "503 Service Unavailable",
                               {"ready": ready, "check": "checkpoint_database_readiness",
                                "generation_performed": False, "database_writes": False})
            except Exception:
                return respond("503 Service Unavailable",
                               {"ready": False, "check": "checkpoint_database_readiness",
                                "generation_performed": False, "database_writes": False})
        if readiness:
            if method != "GET":
                return respond("405 Method Not Allowed", {"error": "method_not_allowed"})
            if readiness_factory is None:
                return respond("503 Service Unavailable", {"ready": False, "error": "index_readiness_unavailable"})
            try:
                result = readiness_factory(owner)
                keys = {"ready", "inventory_digest", "expected_count", "indexed_count",
                        "missing_count", "unexpected_count", "stale_count"}
                if (not isinstance(result, dict) or set(result) != keys
                        or type(result["ready"]) is not bool
                        or not isinstance(result["inventory_digest"], str)
                        or re.fullmatch(r"[a-f0-9]{64}", result["inventory_digest"]) is None
                        or any(type(result[k]) is not int or result[k] < 0
                               for k in keys - {"ready", "inventory_digest"})
                        or result["expected_count"] > 10000
                        or result["indexed_count"] > 10000
                        or result["missing_count"] + result["stale_count"]
                           > result["expected_count"]
                        or result["unexpected_count"] > result["indexed_count"]
                        or result["ready"] != (
                            result["missing_count"] == 0
                            and result["unexpected_count"] == 0
                            and result["stale_count"] == 0
                            and result["expected_count"] == result["indexed_count"])):
                    raise ValueError("Invalid readiness result")
                return respond("200 OK", result)
            except Exception:
                return respond("503 Service Unavailable", {"ready": False, "error": "index_readiness_unavailable"})
        if diagnostic:
            if method != "GET":
                return respond("405 Method Not Allowed", {"error": "method_not_allowed"})
            if environment.get("AI_GENERATION_OPT_IN") != "true":
                return respond("403 Forbidden", {"error": "generation_disabled"})
            # Exercise the actual Container -> signed Worker -> Groq path.
            # This request checks /models only and never invokes generation.
            import hashlib
            import hmac
            import time
            import urllib.error
            import urllib.request
            secret = environment.get("STAGING_RECEIPT_SIGNING_SECRET", "")
            if len(secret) < 32:
                return respond("503 Service Unavailable", {"error": "provider_check_unavailable", "rule": "CONFIGURATION"})
            body = b'{"diagnostic":"groq_models"}'
            stamp = str(int(time.time()))
            signature = hmac.new(secret.encode(), b'srna-groq-relay-v1\n' + stamp.encode() + b'\n' + body, hashlib.sha256).hexdigest()
            request = urllib.request.Request(
                "https://srna-source-reviewer-gateway-staging.dalley-kyle.workers.dev/internal/groq-relay",
                data=body, method="POST", headers={
                    "Content-Type": "application/json",
                    "User-Agent": "Mozilla/5.0 (compatible; SRNAStudyToolStagingRelay/1.0; +https://srnastudytool.com)",
                    "Accept": "application/json",
                    "X-Relay-Timestamp": stamp, "X-Relay-Signature": signature})
            from item_ai_https_transport_v2 import _NoRedirect
            try:
                with urllib.request.build_opener(_NoRedirect()).open(request, timeout=10) as response:
                    data = json.loads(response.read(2048))
                if (data.get("check") != "groq_models_via_signed_relay"
                        or data.get("generation_performed") is not False):
                    raise ValueError("Invalid relay diagnostic")
                return respond("200 OK", data)
            except urllib.error.HTTPError as exc:
                edge_denial = exc.code == 403 and exc.headers.get("X-Review-Approval-Enabled") != "false"
                if edge_denial:
                    snippet = exc.read(512).lower()
                    if b"error code: 1020" in snippet or b"error code 1020" in snippet:
                        rule = "RELAY_EDGE_WAF_1020"
                    elif b"cloudflare" in snippet or b"cf-error" in snippet or b"challenge-platform" in snippet:
                        rule = "RELAY_EDGE_CLOUDFLARE"
                    elif b"access denied" in snippet or b"forbidden" in snippet:
                        rule = "RELAY_EDGE_ACCESS_DENIED"
                    else:
                        rule = "RELAY_EDGE_403"
                else:
                    rule = "RELAY_HTTP_" + str(exc.code if exc.code in (400, 401, 403, 404, 405, 413, 429, 500, 502, 503, 504) else 0)
                return respond("503 Service Unavailable", {"error": "provider_check_unavailable", "rule": rule})
            except Exception:
                return respond("503 Service Unavailable", {"error": "provider_check_unavailable", "rule": "RELAY_NETWORK"})
        if path not in ("/generation/preflight", "/generation/one"):
            try:
                if method == "GET":
                    with conn_factory() as conn:
                        result = (list_drafts(conn, owner_uid=owner)
                                  if path == "/generation/drafts" else
                                  list_revisions(conn, owner_uid=owner, draft_id=draft_match.group(1))
                                  if draft_match.group(2) == "/revisions" else
                                  revalidate(conn, owner_uid=owner, draft_id=draft_match.group(1))
                                  if draft_match.group(2) == "/revalidate" else
                                  get_draft(conn, owner_uid=owner, draft_id=draft_match.group(1)))
                    return respond("200 OK", {"drafts": result} if path == "/generation/drafts" else result)
                length = int(environ.get("CONTENT_LENGTH", "0"))
                if length < 1 or length > MAX_BODY:
                    raise ValueError("Invalid body size")
                payload = json.loads(environ["wsgi.input"].read(length))
                if not isinstance(payload, dict) or "owner_uid" in payload or "reviewer_uid" in payload:
                    raise ValueError("Client identity is forbidden")
                if path == "/generation/drafts":
                    if len(json.dumps(payload)) > MAX_BODY:
                        raise ValueError("Oversized draft")
                    with conn_factory() as conn:
                        result = save(conn, {**payload, "owner_uid": owner})
                    return respond("201 Created", result)
                if draft_match and draft_match.group(2) == "/complete-options":
                    from item_batch_acceptance_v2 import accept_recovered_draft
                    draft_id = draft_match.group(1)
                    accept_only = payload == {"accept_recovered_only": True}
                    if not accept_only and (set(payload) != {"confirm_paid_calls", "expected_updated_at"}
                                            or payload["confirm_paid_calls"] is not True):
                        raise ValueError("Explicit review confirmation required")
                    with conn_factory() as conn:
                        if accept_only:
                            result = {"draft_id":draft_id, "option_review_status":"pass",
                                      "automated_checks_passed":True, "question_modified":False,
                                      "generation_performed":False, "rewrite_performed":False,
                                      "paid_review_performed":False, "database_writes":True,
                                      "published":False, "can_publish":False, "clinical_review_required":True}
                        else:
                            result = complete_option_review(conn,owner_uid=owner,draft_id=draft_id,
                                expected_updated_at=payload["expected_updated_at"],environment=environment)
                        if result.get("automated_checks_passed") is True and environment.get("AI_MC_BATCH_ENABLED") == "true":
                            # Preserve the verified recheck and release its row before acquiring the bank lock.
                            if not accept_only:
                                conn.commit()
                            accepted = accept_recovered_draft(conn, owner_uid=owner, draft_id=draft_id,
                                secret=environment.get("STAGING_RECEIPT_SIGNING_SECRET"))
                            if accepted["status"] == "approved_for_bank":
                                result = {**result, "draft_status":"approved_for_bank",
                                          "clinical_review_required":False}
                        if accept_only and result.get("clinical_review_required") is not False:
                            return respond("409 Conflict", {"error":"recovered_acceptance_unavailable"})
                    return respond("200 OK",result)
                if draft_match and draft_match.group(2) == "/revisions":
                    if set(payload) not in ({"expected_parent_sha256", "citation_excerpts", "option_evidence", "reviewer_notes"}, {"expected_parent_sha256", "citation_excerpts", "option_evidence", "reviewer_notes", "question_edits"}):
                        raise ValueError("Invalid revision body")
                    raw_excerpts = payload["citation_excerpts"]
                    if not isinstance(raw_excerpts,dict) or any(not isinstance(k,str) or not k.isascii() or not k.isdecimal() or (k != "0" and k.startswith("0")) for k in raw_excerpts):
                        raise ValueError("Invalid citation indices")
                    excerpts = {int(k):v for k,v in raw_excerpts.items()}
                    with conn_factory() as conn:
                        result = save_revision(conn,owner_uid=owner,draft_id=draft_match.group(1),
                            expected_parent_sha256=payload["expected_parent_sha256"],
                            citation_excerpts=excerpts,option_evidence=payload["option_evidence"],
                            question_edits=payload.get("question_edits"),
                            reviewer_notes=payload["reviewer_notes"])
                    return respond("201 Created",result)
                if set(payload) != {"status", "notes"}:
                    raise ValueError("Invalid review body")
                with conn_factory() as conn:
                    if payload["status"] == "approved_for_bank":
                        validation = revalidate(conn, owner_uid=owner, draft_id=draft_match.group(1))
                        if (validation.get("published") is not False or
                                validation.get("clinical_review_required") is not True or
                                not isinstance(validation.get("issues"), list) or
                                validation["issues"]):
                            return respond("422 Unprocessable Entity", {
                                "error": "draft_validation_required",
                                "issues": validation.get("issues", []) if isinstance(validation, dict) else []})
                    result = review(conn, owner_uid=owner, reviewer_uid=owner,
                                    draft_id=draft_match.group(1),
                                    status=payload["status"], notes=payload["notes"])
                return respond("200 OK", result)
            except OptionReviewConflict:
                return respond("409 Conflict", {"error":"draft_or_review_changed"})
            except RevisionValidationError as exc:
                return respond("422 Unprocessable Entity", {"error": "revision_validation_failed", "issues": exc.issues})
            except (ValueError, TypeError, KeyError):
                return respond("422 Unprocessable Entity", {"error": "invalid_or_unavailable_draft"})
            except Exception:
                return respond("503 Service Unavailable", {"error": "draft_service_unavailable"})
        try:
            length = int(environ.get("CONTENT_LENGTH", "0"))
            if length < 1 or length > MAX_BODY:
                raise ValueError()
            data = json.loads(environ["wsgi.input"].read(length))
            if (not isinstance(data, dict) or not REQUIRED <= data.keys()
                    or not data.keys() <= FIELDS
                    or any(not isinstance(data[k], str) or not data[k].strip()
                           for k in REQUIRED)):
                raise ValueError()
            if "execute" in data or "confirm_paid_calls" in data:
                raise ValueError("Execution flags cannot be supplied by client")
            live = path == "/generation/one"
            if ("resume_completed_only" in data and
                    (type(data["resume_completed_only"]) is not bool or not live)):
                raise ValueError()
            if live and (not isinstance(data.get("textbook_id"), str) or not data["textbook_id"].strip()):
                raise ValueError("Explicit textbook required for saving generated drafts")
            if live and environment.get("AI_GENERATION_OPT_IN") != "true":
                return respond("403 Forbidden", {"error": "generation_disabled"})
            from types import SimpleNamespace
            args = SimpleNamespace(**{**{"textbook_id": None, "section_id": None,
                "include_subsections": False, "page_start": None,
                "page_end": None, "limit": (8 if live else 20), "format": "MC"}, **data,
                "owner_uid": owner, "execute": live, "confirm_paid_calls": live})
            if (args.mode not in ("NCE", "SEE") or args.format not in ("MC", "MS", "SA", "DD", "HS")
                    or args.domain not in ("I", "II", "III", "IV")
                    or not re.fullmatch(r"[A-Z]", args.section)
                    or not re.fullmatch(r"(I|II|III|IV)\.[A-Z]\.\d+(?:\.\d+)*", args.objective)
                    or args.objective.split(".")[:2] != [args.domain, args.section]):
                raise ValueError()
            if type(args.limit) is not int or not 1 <= args.limit <= 20:
                raise ValueError()
            if type(args.include_subsections) is not bool:
                raise ValueError()
            from item_source_scope_v2 import source_scope
            args.textbook_ids = source_scope(args.textbook_id, getattr(args, 'textbook_ids', None))
            if args.textbook_ids and len(args.textbook_ids) > 1 and (
                    args.limit < len(args.textbook_ids) or args.section_id is not None
                    or args.page_start is not None or args.page_end is not None or args.include_subsections):
                raise ValueError()
            for field in ("textbook_id", "section_id"):
                value = getattr(args, field)
                if value is not None and (not isinstance(value, str) or not value.strip() or len(value) > 200):
                    raise ValueError()
            if len(args.topic) > 500 or any(len(getattr(args, field)) > 200 for field in ("mode", "domain", "section", "objective", "item_id", "format")):
                raise ValueError()
            for page in (args.page_start, args.page_end):
                if page is not None and (type(page) is not int or page < 1):
                    raise ValueError()
            if args.page_start and args.page_end and args.page_start > args.page_end:
                raise ValueError()
        except (ValueError, TypeError, KeyError, UnicodeError, json.JSONDecodeError):
            return respond("400 Bad Request", {"error": "invalid_request"})
        try:
            if batch_owner is not None and not getattr(args, "resume_completed_only", False):
                from item_generation_attempt_v2 import generation_is_busy
                if generation_is_busy():
                    raise GenerationBusy("Staging generation already active")
            with conn_factory() as conn:
                prior_topic_stems, question_angle, required_level, recall_room = (), None, None, False
                semantic_lookup = (semantic_lookup_factory(conn, owner, args.textbook_id)
                                   if live and not getattr(args, "resume_completed_only", False)
                                   and semantic_lookup_factory is not None else None)
                if batch_owner is not None and not getattr(args, "resume_completed_only", False):
                    from item_mc_batch_v2 import batch_draft_context
                    context = batch_draft_context(
                        semantic_lookup, conn, owner, previous_drafts, secret, topic=args.topic)
                    semantic_lookup, prior_topic_stems = context.lookup, context.prior_stems
                    question_angle = context.angle
                    required_level = context.level
                    recall_room = context.recall_room
                if batch_owner is not None and getattr(args, "resume_completed_only", False):
                    result, started_at = lookup_batch_slot(conn, owner_uid=owner,
                        textbook_id=args.textbook_id, item_id=args.item_id)
                    if result is None:
                        missing = {"error": "completed_generation_unavailable", "rule": "CHECKPOINT_NOT_COMPLETE"}
                        if started_at is not None:
                            missing["attempt_started_at_ms"] = started_at
                        return respond("409 Conflict", missing)
                    if any(result["item"].get(field) != getattr(args, field)
                           for field in ("mode", "domain", "section", "objective")):
                        raise ValueError("Completed batch slot classification mismatch")
                else:
                    result = execute(conn, args, environment, semantic_lookup=semantic_lookup,
                                     prior_topic_stems=prior_topic_stems,
                                     question_angle=question_angle, required_level=required_level, recall_room=recall_room,
                                     hold_duplicates_before_review=batch_owner is not None)
                if live:
                    # Persist the same generated item in the private, owner-scoped
                    # staging draft bank. This never publishes or approves it.
                    result = dict(result)
                    key = result.pop("_checkpoint_key", None)
                    if key is not None:
                        saved = save_once(conn, owner_uid=owner, save_payload=result["save_payload"],
                                          checkpoint_key=key, saver=save)
                    else:
                        saved = save(conn, {**result["save_payload"], "owner_uid": owner})
                    if batch_owner is not None and saved["status"] == "pending_review":
                        from item_batch_acceptance_v2 import (accept_generated_batch_draft,
                            accept_recovered_draft, bank_duplicate_checker)
                        saved = accept_generated_batch_draft(conn, owner_uid=owner, saved=saved, result=result,
                            duplicate_check=bank_duplicate_checker(conn, owner, secret))
                        if saved["status"] == "pending_review" and getattr(args, "resume_completed_only", False):
                            saved = accept_recovered_draft(conn, owner_uid=owner, draft_id=saved["draft_id"], secret=secret)
                    if (batch_owner is not None and saved["status"] == "needs_revision"
                            and not getattr(args, "resume_completed_only", False)):
                        saved = follow_up_missing_option_review(conn, owner, saved, environment, secret)
                    if batch_owner is not None and saved["status"] == "approved_for_bank":
                        result["screening"] = get_draft(conn, owner_uid=owner,
                            draft_id=saved["draft_id"])["screening"]
                    result = {**result, "draft_id": saved["draft_id"],
                              "draft_status": saved["status"], "published": False,
                              "requires_human_review": saved["status"] != "approved_for_bank" or batch_owner is None}
            if batch_owner is not None:
                # The queue consumes the outcome, never the textbook excerpts
                # or full model reports. Keep recovery and generation replies small.
                screening = result.get("screening") or {}
                slim = {name: {key: report.get(key) for key in ("status", "issues", "provider_rule", "review_error")}
                        for name, report in screening.get("stages", {}).items()
                        if isinstance(report, dict)}
                for report in slim.values():
                    if isinstance(report["issues"], list):
                        report["issues"] = [None] * len(report["issues"])
                option = screening.get("independent_option_adjudication") or {}
                result = {key: result[key] for key in ("draft_id", "draft_status", "published", "requires_human_review")}
                result["screening"] = {"stages": slim,
                    "independent_option_adjudication": {"provider_rule": option.get("provider_rule")}}
            return respond("200 OK", result)
        except GenerationBusy:
            return respond("409 Conflict", {"error":"generation_already_active", "rule":"GENERATION_BUSY"})
        except GenerationAlreadyStarted:
            return respond("409 Conflict", {"error":"generation_already_started", "rule":"GENERATION_ALREADY_STARTED"})
        except CompletedGenerationUnavailable:
            return respond("409 Conflict", {"error":"completed_generation_unavailable", "rule":"CHECKPOINT_NOT_COMPLETE"})
        except ValueError as exc:
            # Safe fixed categories only. Do not return source passages, model text,
            # credentials, or arbitrary exception strings to the browser.
            message = str(exc)
            if "No indexed textbook evidence" in message or "No indexed textbook evidence found" in message:
                rule = "NO_INDEXED_EVIDENCE"
            elif "Invalid or unverified indexed evidence" in message or "Verified indexed evidence" in message:
                rule = "INVALID_INDEXED_EVIDENCE"
            elif "Concept card" in message:
                rule = "CONCEPT_CARD_VALIDATION"
            elif "Generated draft" in message:
                rule = "DRAFT_VALIDATION"
            elif "Rationale incomplete" in message:
                rule = "RATIONALE_VALIDATION"
            elif "Provider" in message or "provider" in message or "Relay" in message or "relay" in message:
                rule = "PROVIDER_CONFIGURATION"
            else:
                rule = "GENERATION_VALIDATION"
            # Exact allowlist: expose only which private planning invariant failed.
            # Never echo even part of an arbitrary exception or provider output.
            detail = {
                "Concept card choice plan incomplete": "PLAN_FIELDS",
                "Concept card option grounding incomplete": "PLAN_GROUNDING_FIELDS",
                "Concept card option grounding invalid": "PLAN_GROUNDING_INVALID",
                "Concept card option grounding entry invalid": "PLAN_GROUNDING_ENTRY",
                "Concept card option grounding reference count invalid": "PLAN_GROUNDING_REF_COUNT",
                "Concept card option grounding reference invalid": "PLAN_GROUNDING_REF_FIELDS",
                "Concept card option grounding repeats span": "PLAN_GROUNDING_DUPLICATE_SPAN",
                "Concept card option grounding repeats passage": "PLAN_GROUNDING_DUPLICATE_PASSAGE",
                "Invalid source search plan": "SOURCE_SEARCH_PLAN_INVALID",
                "Concept card option grounding span not in source": "PLAN_GROUNDING_SPAN",
                "Generated draft differs from its choice plan: grounding": "DRAFT_PLAN_GROUNDING",
                "Rationale incomplete: option grounding differs from planned explanation": "RATIONALE_PLAN_GROUNDING",
                "Concept card choice plan is MC-only": "PLAN_FORMAT",
                "Concept card required before drafting": "CONCEPT_DRAFT_CONTEXT",
                "Concept card choice plan invalid": "PLAN_CONDITIONS_OR_KEYS",
                "Concept card choice plan choices invalid": "PLAN_CHOICE_IDS",
                "Concept card choice plan response invalid": "PLAN_RESPONSE_FIELDS",
                "Concept card choice plan state count differs from components": "PLAN_STATE_COUNT",
                "Concept card choice plan states exceed text bounds": "PLAN_STATE_LENGTH",
                "Concept card choice plan rendered option exceeds text bounds": "PLAN_OPTION_LENGTH",
                "Concept card choice plan does not compare both components": "PLAN_RESPONSE_COMPONENTS",
                "Concept card choice plan response_variables are not clinical components": "PLAN_COMPONENT_AXES",
                "Concept card choice plan rendered response differs": "PLAN_RENDERED_RESPONSE",
                "Concept card condition gives away a planned response": "PLAN_GIVEN_RESPONSE",
                "Concept card choice plan repeats a response pattern": "PLAN_REPEATED_PATTERN",
                "Concept card incomplete; draft generation blocked": "CONCEPT_FIELDS",
                "Concept card must reference unique passage IDs": "CONCEPT_SOURCE_IDS",
                "Concept card objective differs from selected blueprint objective": "CONCEPT_OBJECTIVE",
                "Concept card references unknown passages": "CONCEPT_UNKNOWN_SOURCE",
                "Generated draft differs from its choice plan": "DRAFT_PLAN_MISMATCH",
                "Generated draft differs from its choice plan: key": "DRAFT_PLAN_KEY",
                "Generated draft differs from its choice plan: choices": "DRAFT_PLAN_CHOICES",
                "Generated draft differs from its choice plan: condition": "DRAFT_PLAN_CONDITION",
                "Generated draft differs from its choice plan: lead-in": "DRAFT_PLAN_LEAD_IN",
                "Concept card lead-in repeats a clinical condition": "PLAN_LEAD_IN_CONDITION",
                "Rationale incomplete: counterfactual differs from planned case": "RATIONALE_PLAN_MISMATCH",
            }.get(message)
            import logging
            logging.getLogger("generation").warning(
                "staging_generation_rejected endpoint=%s rule=%s", "one" if path == "/generation/one" else "preflight", rule)
            return respond("422 Unprocessable Entity", {"error": "generation_or_evidence_unavailable", "rule": rule,
                "validation_contract": "2026-11-10-v1",
                **({"validation_detail": detail} if detail is not None else {})})
        except Exception as exc:
            # Never log prompts, indexed passages, credentials or provider response bodies.
            # Fixed categories distinguish infrastructure failures from provider failures.
            import logging
            from urllib.error import HTTPError, URLError
            from item_ai_https_transport_v2 import TransportError
            from item_ai_provider_v2 import ProviderError
            if isinstance(exc, TransportError):
                rule = exc.rule
            elif isinstance(exc, ProviderError):
                rule = "PROVIDER_RESPONSE"
            elif isinstance(exc, (ConnectionError, TimeoutError, URLError)):
                rule = "UPSTREAM_CONNECTION"
            elif isinstance(exc, HTTPError):
                rule = "UPSTREAM_HTTP"
            elif isinstance(exc, (ImportError, ModuleNotFoundError)):
                rule = "DEPENDENCY_UNAVAILABLE"
            elif isinstance(exc, (OSError,)):
                rule = "RUNTIME_IO"
            else:
                rule = "GENERATION_RUNTIME_ERROR"
            logging.getLogger("generation").error(
                "staging_generation_failure endpoint=%s rule=%s exception_type=%s",
                "one" if path == "/generation/one" else "preflight",
                rule, type(exc).__name__)
            return respond("429 Too Many Requests" if rule == "PROVIDER_RATE_LIMIT" else "503 Service Unavailable",
                           {"error": "generation_preflight_unavailable", "rule": rule,
                            **({"failed_step": exc.generation_step} if getattr(exc, "generation_step", None) in ("concept_card", "item_draft", "rationale") else {}),
                            **({"retry_after_seconds": exc.retry_after_seconds} if isinstance(exc, TransportError) and exc.retry_after_seconds is not None else {}),
                            **({"remaining_requests": exc.remaining_requests} if isinstance(exc, TransportError) and exc.remaining_requests is not None else {}),
                            **({"remaining_tokens": exc.remaining_tokens} if isinstance(exc, TransportError) and exc.remaining_tokens is not None else {})},
                           retry_after=exc.retry_after_seconds if isinstance(exc, TransportError) else None)
    return app
