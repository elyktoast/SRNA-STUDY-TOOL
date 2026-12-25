-- STAGING-ONLY DRAFT. NOT APPLIED. Apply only after owner approval.
--
-- Lets a verified admin record a page-review decision without putting a
-- service-role key in the Worker. A service-role key would bypass RLS across the
-- whole project; this grants exactly one operation instead.
--
-- The function, not the caller, is the control. It re-checks reviewer_roles_v2 on
-- every call, so a browser calling it directly gains nothing: a non-admin is
-- refused here, and an admin's grant can be revoked without waiting for a JWT to
-- expire. The approvals table keeps its revoke-all grants and forced RLS.
create or replace function source_library_staging.record_page_review_decision_v2(
  p_source_sha256 text,
  p_r2_key text,
  p_pdf_page integer,
  p_decision text,
  p_review_note text
) returns void
language plpgsql
security definer
set search_path = source_library_staging, pg_temp
as $$
declare
  v_reviewer uuid := auth.uid();
  v_owner uuid;
begin
  if v_reviewer is null then
    raise exception 'Authenticated reviewer required' using errcode = '28000';
  end if;
  -- Admin status is read at call time, never taken from the token's claims.
  if not exists (
    select 1 from source_library_staging.reviewer_roles_v2
    where reviewer_uid = v_reviewer and role = 'admin'
      and active = true and revoked_at is null
  ) then
    raise exception 'Active admin reviewer required' using errcode = '42501';
  end if;
  if p_decision not in ('approved', 'rejected') then
    raise exception 'Decision must be approved or rejected' using errcode = '22023';
  end if;
  if p_review_note is null or btrim(p_review_note) = '' then
    raise exception 'A review note is required' using errcode = '22023';
  end if;
  if p_source_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'Invalid source digest' using errcode = '22023';
  end if;
  if p_pdf_page is null or p_pdf_page < 1 then
    raise exception 'Invalid PDF page' using errcode = '22023';
  end if;

  -- The owner is derived from the key rather than supplied, so a reviewer cannot
  -- record a decision against someone else's library by passing another owner.
  v_owner := split_part(p_r2_key, '/', 1)::uuid;
  if p_r2_key not like v_owner::text || '/%' then
    raise exception 'Key is not owner-scoped' using errcode = '22023';
  end if;

  insert into source_library_staging.page_review_approvals_v2
    (owner_uid, source_sha256, r2_key, pdf_page, reviewer_uid, decision,
     reviewed_at, revoked_at, review_note)
  values
    (v_owner, p_source_sha256, p_r2_key, p_pdf_page, v_reviewer, p_decision,
     now(), null, btrim(p_review_note))
  on conflict (owner_uid, source_sha256, r2_key, pdf_page, reviewer_uid)
  do update set decision = excluded.decision, reviewed_at = now(),
                revoked_at = null, review_note = excluded.review_note;
end;
$$;

revoke all on function source_library_staging.record_page_review_decision_v2(
  text, text, integer, text, text) from public, anon;
grant execute on function source_library_staging.record_page_review_decision_v2(
  text, text, integer, text, text) to authenticated;

-- Reading back one's own decisions, so the UI can show what is already recorded.
create or replace function source_library_staging.list_page_review_decisions_v2(
  p_source_sha256 text,
  p_r2_key text
) returns table (pdf_page integer, decision text, review_note text, reviewed_at timestamptz)
language sql
security definer
set search_path = source_library_staging, pg_temp
as $$
  select a.pdf_page, a.decision, a.review_note, a.reviewed_at
  from source_library_staging.page_review_approvals_v2 a
  where a.source_sha256 = p_source_sha256
    and a.r2_key = p_r2_key
    and a.reviewer_uid = auth.uid()
    and a.revoked_at is null
    and exists (
      select 1 from source_library_staging.reviewer_roles_v2 r
      where r.reviewer_uid = auth.uid() and r.role = 'admin'
        and r.active = true and r.revoked_at is null)
  order by a.pdf_page;
$$;

revoke all on function source_library_staging.list_page_review_decisions_v2(text, text)
  from public, anon;
grant execute on function source_library_staging.list_page_review_decisions_v2(text, text)
  to authenticated;

-- PostgREST serves only the exposed schemas, which here are the default public
-- and graphql_public. source_library_staging is not exposed, so the functions
-- above are unreachable over the API and a call to them answers 404. Exposing
-- the whole schema to widen the surface for two calls would be the wrong trade,
-- so these wrappers publish exactly those two and nothing else.
--
-- They must be security definer. As invoker they ran as authenticated, which has
-- no USAGE on source_library_staging, so they could not reach the functions above
-- at all: "permission denied for schema source_library_staging". Granting
-- authenticated USAGE on that schema would fix the symptom by opening the schema
-- to every signed-in user, which is the opposite of how it is built.
--
-- Definer costs nothing here because the wrappers add no logic. The admin check
-- is unaffected: auth.uid() reads the request's JWT claim, not the current role,
-- so the functions above still identify the real reviewer and still refuse a
-- non-admin. Verified both ways against the live database.
create or replace function public.record_page_review_decision_v2(
  p_source_sha256 text,
  p_r2_key text,
  p_pdf_page integer,
  p_decision text,
  p_review_note text
) returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  select source_library_staging.record_page_review_decision_v2(
    p_source_sha256, p_r2_key, p_pdf_page, p_decision, p_review_note);
$$;

revoke all on function public.record_page_review_decision_v2(
  text, text, integer, text, text) from public, anon;
grant execute on function public.record_page_review_decision_v2(
  text, text, integer, text, text) to authenticated;

create or replace function public.list_page_review_decisions_v2(
  p_source_sha256 text,
  p_r2_key text
) returns table (pdf_page integer, decision text, review_note text, reviewed_at timestamptz)
language sql
security definer
set search_path = public, pg_temp
as $$
  select * from source_library_staging.list_page_review_decisions_v2(
    p_source_sha256, p_r2_key);
$$;

revoke all on function public.list_page_review_decisions_v2(text, text) from public, anon;
grant execute on function public.list_page_review_decisions_v2(text, text) to authenticated;
