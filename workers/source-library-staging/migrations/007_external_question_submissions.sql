-- Staging-only intake for MC questions written outside the tool (for example
-- by Claude in chat through the Supabase connector). Each row is screened by
-- the same checks as generated questions, then stored as a normal draft.
create table if not exists source_library_staging.external_question_submissions (
  id uuid primary key default gen_random_uuid(),
  owner_uid uuid not null,
  author text not null check (length(trim(author)) between 1 and 80),
  source_label text check (source_label is null or length(source_label) <= 300),
  topic text not null check (length(trim(topic)) between 1 and 500),
  item_json jsonb not null check (jsonb_typeof(item_json) = 'object' and item_json->>'format' = 'MC'),
  status text not null default 'submitted'
    check (status in ('submitted','screening','accepted','held','failed')),
  draft_id uuid references source_library_staging.generated_question_drafts_v2(id) on delete set null,
  result_json jsonb check (result_json is null or jsonb_typeof(result_json) = 'object'),
  error text check (error is null or length(error) <= 2000),
  submitted_at timestamptz not null default now(),
  screened_at timestamptz
);
create index if not exists external_question_submissions_queue
  on source_library_staging.external_question_submissions(owner_uid, status, submitted_at);
alter table source_library_staging.external_question_submissions enable row level security;
revoke all on source_library_staging.external_question_submissions from public, anon, authenticated;
-- No client grants or policies. Rows are inserted by the owner's trusted
-- database connector and screened only by the staging reviewer service.
