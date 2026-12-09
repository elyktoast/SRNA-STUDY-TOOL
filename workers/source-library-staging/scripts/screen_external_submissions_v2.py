"""Screen MC questions written outside the tool (goals: Claude writes, the tool checks).

A submission is a finished MC question in the generator's item shape whose
evidence cites indexed passage IDs. It runs through every screening stage the
generator uses, with the tool's own rewrite turned off, and is stored as a
normal private staging draft. Clean drafts go through the same bank
acceptance as batch questions; anything else is held with its reasons so the
author can revise and resubmit. Nothing is published.
"""
from types import SimpleNamespace

AUTHOR_MAX = 80


def _args(owner_uid, topic, item, *, submission_id="external", textbook_id=None):
    for field in ("mode", "domain", "section", "objective"):
        if not isinstance(item.get(field), str) or not item[field].strip():
            raise ValueError("Submission needs mode, domain, section and objective")
    return SimpleNamespace(owner_uid=owner_uid, topic=topic, mode=item["mode"], domain=item["domain"],
                           section=item["section"], objective=item["objective"], format="MC",
                           item_id=submission_id, textbook_id=textbook_id, textbook_ids=None,
                           section_id=None, include_subsections=False, page_start=None, page_end=None,
                           limit=20, execute=True, confirm_paid_calls=True)


def _summary(saved, result):
    stages = (result.get("screening") or {}).get("stages") or {}
    held = {}
    for name, report in stages.items():
        if isinstance(report, dict) and report.get("status") not in ("passed", "skipped", None):
            held[name] = [issue.get("message") if isinstance(issue, dict) else str(issue)
                          for issue in (report.get("issues") or [])][:8]
    out = {"draft_status": saved["status"], "stages": held}
    if saved.get("acceptance_hold"):
        out["acceptance_hold"] = saved["acceptance_hold"]
    return out


def claim_next(conn, owner_uid):
    with conn.cursor() as cur:
        cur.execute("""
          update source_library_staging.external_question_submissions
             set status='screening'
           where id = (select id from source_library_staging.external_question_submissions
                        where owner_uid=%s::uuid and status='submitted'
                        order by submitted_at limit 1 for update skip locked)
          returning id::text, author, topic, item_json
        """, (owner_uid,))
        row = cur.fetchone()
    conn.commit()
    return row


def finish(conn, submission_id, *, status, draft_id=None, result=None, error=None):
    import json
    with conn.cursor() as cur:
        cur.execute("""
          update source_library_staging.external_question_submissions
             set status=%s, draft_id=%s::uuid, result_json=%s::jsonb, error=%s, screened_at=now()
           where id=%s::uuid and status='screening'
        """, (status, draft_id, None if result is None else json.dumps(result),
              None if error is None else error[:2000], submission_id))
    conn.commit()


def screen_submission(conn, owner_uid, submission, environ, secret, *,
                      execute=None, save=None, accept=None, duplicate_checker=None, semantic_lookup_factory=None):
    """Screen one claimed submission row; returns (status, draft_id, summary)."""
    if execute is None:
        from run_grounded_generation_v2 import execute
    if save is None:
        from item_draft_storage_v2 import save
    if accept is None or duplicate_checker is None:
        from item_batch_acceptance_v2 import accept_generated_batch_draft, bank_duplicate_checker
        accept = accept or accept_generated_batch_draft
        duplicate_checker = duplicate_checker or bank_duplicate_checker
    _id, author, topic, item = submission
    if not isinstance(author, str) or not 1 <= len(author.strip()) <= AUTHOR_MAX:
        raise ValueError("Invalid submission author")
    from run_grounded_generation_v2 import _cited_passage_ids
    cited = _cited_passage_ids(item)
    if not cited:
        raise ValueError("Submission cites no indexed passages")
    # The draft is filed under the book of the key's first cited passage and
    # scoped to every book the question cites.
    with conn.cursor() as cur:
        cur.execute("""
          select p.id::text, p.textbook_id::text from source_library_staging.passages p
            join source_library_staging.textbooks t on t.id = p.textbook_id
           where p.id = any(%s::uuid[]) and t.owner_uid = %s::uuid and t.status = 'ready'
        """, (list(dict.fromkeys(cited)), owner_uid))
        book_of = dict(cur.fetchall())
    if cited[0] not in book_of:
        raise ValueError("First cited passage is not in a ready textbook you own")
    books = list(dict.fromkeys(book_of[pid] for pid in cited if pid in book_of))
    if len(books) > 8:
        raise ValueError("Cite passages from at most 8 textbooks")
    args = _args(owner_uid, topic, item, submission_id=_id, textbook_id=books[0])
    args.textbook_ids = books if len(books) > 1 else None
    # The semantic index is required for the duplicate stage to complete;
    # without it the question can never be accepted.
    lookup = semantic_lookup_factory(conn, owner_uid, args.textbook_id) if semantic_lookup_factory else None
    result = execute(conn, args, environ, external_candidate=item, external_author=author.strip(),
                     hold_duplicates_before_review=True, semantic_lookup=lookup)
    saved = save(conn, {**result["save_payload"], "owner_uid": owner_uid})
    if saved["status"] == "pending_review":
        saved = accept(conn, owner_uid=owner_uid, saved=saved, result=result,
                       duplicate_check=duplicate_checker(conn, owner_uid, secret))
    status = "accepted" if saved["status"] == "approved_for_bank" else "held"
    return status, saved["draft_id"], _summary(saved, result)


def screen_pending(conn_factory, owner_uid, environ, secret, *, limit=1, screen=screen_submission,
                   semantic_lookup_factory=None):
    """Screen up to `limit` queued submissions, oldest first."""
    if type(limit) is not int or not 1 <= limit <= 5:
        raise ValueError("Screen 1 to 5 submissions per request")
    outcomes = []
    for _ in range(limit):
        with conn_factory() as conn:
            row = claim_next(conn, owner_uid)
            if row is None:
                break
            try:
                status, draft_id, summary = (screen(conn, owner_uid, row, environ, secret,
                                                    semantic_lookup_factory=semantic_lookup_factory)
                                             if semantic_lookup_factory else screen(conn, owner_uid, row, environ, secret))
            except ValueError as exc:
                conn.rollback()
                finish(conn, row[0], status="failed", error=str(exc))
                outcomes.append({"submission_id": row[0], "status": "failed", "error": str(exc)})
                continue
            except Exception as exc:
                conn.rollback()
                # Unavailable reviewers are not the question's fault: requeue it.
                with conn.cursor() as cur:
                    cur.execute("update source_library_staging.external_question_submissions set status='submitted' "
                                "where id=%s::uuid and status='screening'", (row[0],))
                conn.commit()
                outcomes.append({"submission_id": row[0], "status": "requeued", "error": type(exc).__name__})
                break
            finish(conn, row[0], status=status, draft_id=draft_id, result=summary)
            outcomes.append({"submission_id": row[0], "status": status, "draft_id": draft_id, **summary})
    return outcomes


# --- Cross-book re-check -------------------------------------------------
# A question can pass every stage and still wait because the cross-book check
# could not reach a provider (Workers AI and Groq both busy). Re-running the
# whole screen for it repeats every paid review. This re-runs only the
# cross-book check on the saved draft, then tries bank acceptance again.

WAITING_SQL = """
  select d.id::text, d.topic, d.question_json, d.screening_json, d.evidence_json
    from source_library_staging.generated_question_drafts_v2 d
   where d.owner_uid = %s::uuid and d.status = 'needs_revision' and d.question_format = 'MC'
     and d.screening_json->'stages'->'cross_book'->>'status' = 'pending'
     and coalesce(d.screening_json->'stages'->'cross_book'->>'reason', '') <> 'not_run_after_earlier_hold'
     and not exists (
       select 1 from jsonb_each(d.screening_json->'stages') s(k, v)
        where k not in ('cross_book', 'human_review') and v->>'status' <> 'pass')
   order by d.created_at
   limit %s
"""


def model_caller(environ, model):
    """A bounded caller for one configured staging model (reviewer, editorial, weak solver or auditor)."""
    from urllib.parse import urlsplit
    from item_ai_https_transport_v2 import make_transport
    from item_ai_provider_v2 import make_adapter
    from run_grounded_generation_v2 import _call_with_bounded_rate_wait
    endpoint = environ.get("AI_PROVIDER_ENDPOINT", "")
    host = urlsplit(endpoint).hostname
    if not host or host not in set(filter(None, environ.get("AI_ALLOWED_HOSTS", "").split(","))) or not model:
        raise ValueError("Provider endpoint and model must be configured")
    transport = make_transport(allowed_hosts=[host], timeout_seconds=50,
        relay_url="https://srna-source-reviewer-gateway-staging.dalley-kyle.workers.dev/internal/groq-relay",
        relay_secret=environ.get("STAGING_RECEIPT_SIGNING_SECRET", ""))
    adapter = make_adapter(endpoint=endpoint, api_key=environ.get("AI_PROVIDER_API_KEY", ""),
                           model=model, transport=transport, owner_opt_in=True, staging=True)
    return lambda payload: _call_with_bounded_rate_wait(adapter, payload)


def live_fixed_test_set(environ):
    """Goals step 7: run every planted case, the model-reviewed ones included, with the live staging reviewers."""
    from fixed_test_set_v2 import load, run
    reviewers = {"editorial_reviewer": model_caller(environ, environ.get("AI_EDITORIAL_REVIEWER_MODEL", "")),
                 "weak_solver": model_caller(environ, environ.get("AI_WEAK_SOLVER_MODEL", "")),
                 "auditor": model_caller(environ, environ.get("AI_AUDITOR_MODEL", "")),
                 "corroboration_reviewer": model_caller(environ, environ.get("AI_REVIEWER_MODEL", ""))}
    return run(load(), reviewers=reviewers)


def default_reviewer(environ):
    """The cross-book reviewer the screening run uses, for a standalone re-check."""
    from urllib.parse import urlsplit
    from item_ai_https_transport_v2 import make_transport
    from item_ai_provider_v2 import make_adapter
    from run_grounded_generation_v2 import _call_with_bounded_rate_wait
    endpoint = environ.get("AI_PROVIDER_ENDPOINT", "")
    host = urlsplit(endpoint).hostname
    if not host or host not in set(filter(None, environ.get("AI_ALLOWED_HOSTS", "").split(","))):
        raise ValueError("Provider endpoint must match explicit host allowlist")
    transport = make_transport(allowed_hosts=[host], timeout_seconds=50,
        relay_url="https://srna-source-reviewer-gateway-staging.dalley-kyle.workers.dev/internal/groq-relay",
        relay_secret=environ.get("STAGING_RECEIPT_SIGNING_SECRET", ""))
    adapter = make_adapter(endpoint=endpoint, api_key=environ.get("AI_PROVIDER_API_KEY", ""),
                           model=environ.get("AI_REVIEWER_MODEL", ""), transport=transport,
                           owner_opt_in=True, staging=True)
    return lambda payload: _call_with_bounded_rate_wait(adapter, payload)


def recheck_cross_book(conn_factory, owner_uid, environ, secret, *, limit=5, reviewer=None,
                       stage=None, accept=None, duplicate_checker=None):
    """Re-run only the pending cross-book check on drafts that passed everything else."""
    if type(limit) is not int or not 1 <= limit <= 20:
        raise ValueError("Re-check 1 to 20 drafts per request")
    if environ.get("AI_CROSS_BOOK_OPT_IN") != "true":
        raise ValueError("Cross-book check is not enabled")
    import json
    from search_passages import search_many
    if stage is None:
        from item_cross_book_v2 import cross_book_stage as stage
    if accept is None or duplicate_checker is None:
        from item_batch_acceptance_v2 import accept_generated_batch_draft, bank_duplicate_checker
        accept = accept or accept_generated_batch_draft
        duplicate_checker = duplicate_checker or bank_duplicate_checker
    reviewer = reviewer or default_reviewer(environ)
    outcomes = []
    with conn_factory() as conn:
        with conn.cursor() as cur:
            cur.execute(WAITING_SQL, (owner_uid, limit))
            rows = cur.fetchall()
        for draft_id, topic, question, screening, evidence in rows:
            report = stage(question, topic=topic, evidence_sources=evidence,
                           search_many=lambda owner, requests: search_many(conn, owner, requests),
                           owner_uid=owner_uid, reviewer=reviewer,
                           confirm=environ.get("AI_CONFIRM_FLAGS_OPT_IN") == "true")
            if report["status"] == "pending":
                outcomes.append({"draft_id": draft_id, "status": "still_pending",
                                 "provider_rule": report.get("provider_rule")})
                continue
            screening = {**screening, "stages": {**screening["stages"], "cross_book": report}}
            if report["status"] == "pass":
                screening.pop("pending_verifications", None)
                screening["screening_complete"] = True
                if report.get("corroboration") == "corroborated":
                    question = {**question, "corroborating_sources": [
                        {k: s[k] for k in ("passage_id", "textbook_id", "source", "quote")}
                        for s in report.get("sources", []) if s.get("relation") == "supports"]}
            status = "pending_review" if report["status"] == "pass" else "needs_revision"
            with conn.cursor() as cur:
                cur.execute("""
                  update source_library_staging.generated_question_drafts_v2
                     set screening_json = %s::jsonb, question_json = %s::jsonb, status = %s
                   where id = %s::uuid and owner_uid = %s::uuid and status = 'needs_revision'
                """, (json.dumps(screening), json.dumps(question), status, draft_id, owner_uid))
            conn.commit()
            saved = {"draft_id": draft_id, "status": status}
            if status == "pending_review":
                saved = accept(conn, owner_uid=owner_uid, saved=saved,
                               result={"item": question, "screening": screening},
                               duplicate_check=duplicate_checker(conn, owner_uid, secret))
                conn.commit()
            with conn.cursor() as cur:
                cur.execute("""
                  update source_library_staging.external_question_submissions
                     set status = %s, screened_at = now(),
                         result_json = coalesce(result_json, '{}'::jsonb) || %s::jsonb
                   where draft_id = %s::uuid and owner_uid = %s::uuid
                """, ("accepted" if saved["status"] == "approved_for_bank" else "held",
                      json.dumps({"draft_status": saved["status"], "cross_book_rechecked": report["status"],
                                  **({"acceptance_hold": saved["acceptance_hold"]} if saved.get("acceptance_hold") else {})}),
                      draft_id, owner_uid))
            conn.commit()
            outcomes.append({"draft_id": draft_id, "status": saved["status"],
                             "cross_book": report["status"], **({"acceptance_hold": saved["acceptance_hold"]}
                                                                if saved.get("acceptance_hold") else {})})
    return outcomes
