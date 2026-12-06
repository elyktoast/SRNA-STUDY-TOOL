-- Staging-only. Record each textbook's edition, and count numbered
-- bibliography entries per passage so retrieval can rank reference lists last.
-- Additive: no rows are deleted or rewritten except the two new columns.

alter table source_library_staging.textbooks
  add column if not exists edition text
  check (edition is null or edition ~ '^[0-9]{1,2}(st|nd|rd|th)$');

alter table source_library_staging.passages
  add column if not exists reference_entries integer;

-- Same rule as scripts/reference_matter.py reference_entry_count():
-- numbered entries, or journal citations when there are four or more.
create or replace function source_library_staging.count_reference_entries(body text)
returns integer language sql immutable parallel safe as $$
  select greatest(
    (select count(*)::integer from regexp_matches(coalesce(body, ''),
      '(^|\s)\d{1,4}\.\s+[A-Z][A-Za-z''’-]+( [A-Z][A-Za-z''’-]+)?\s+[A-Z]{1,3}(\.\s?[A-Z]\.?)?[.,]', 'g')),
    (select case when count(*) >= 4 then count(*)::integer else 0 end from regexp_matches(coalesce(body, ''),
      '\d{4}\s*;\s*\d+\s*(\(\s*[\dS ]+\s*\))?\s*:\s*[eS]?\d+', 'g')))
$$;

create or replace function source_library_staging.passages_reference_entries_trg()
returns trigger language plpgsql as $$
begin
  new.reference_entries := source_library_staging.count_reference_entries(new.content);
  return new;
end $$;

drop trigger if exists passages_reference_entries on source_library_staging.passages;
create trigger passages_reference_entries
  before insert or update of content on source_library_staging.passages
  for each row execute function source_library_staging.passages_reference_entries_trg();

update source_library_staging.passages
   set reference_entries = source_library_staging.count_reference_entries(content)
 where reference_entries is null
    or reference_entries is distinct from source_library_staging.count_reference_entries(content);

-- Edition from each book's own front matter (copyright or title page in the
-- first 12 PDF pages). Prefer a passage that carries ISBN or copyright text.
create or replace function source_library_staging.edition_ordinal(word text)
returns text language sql immutable as $$
  select case lower(word)
    when 'first' then '1st' when 'second' then '2nd' when 'third' then '3rd'
    when 'fourth' then '4th' when 'fifth' then '5th' when 'sixth' then '6th'
    when 'seventh' then '7th' when 'eighth' then '8th' when 'ninth' then '9th'
    when 'tenth' then '10th' when 'eleventh' then '11th' when 'twelfth' then '12th'
    else case when lower(word) ~ '^[0-9]{1,2}(st|nd|rd|th)$' then lower(word) end end
$$;

with c as (
  select p.textbook_id, p.page_start, p.chunk_index,
         (p.content ~* '(ISBN|Copyright|©)') as legal,
         (regexp_match(p.content,
           '(?i)\m(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|\d{1,2}(?:st|nd|rd|th))\s+edition'))[1] as word
    from source_library_staging.passages p
   where p.page_start <= 12
), picked as (
  select distinct on (textbook_id) textbook_id, source_library_staging.edition_ordinal(word) as edition
    from c where word is not null
   order by textbook_id, legal desc, page_start, chunk_index
)
update source_library_staging.textbooks t
   set edition = picked.edition
  from picked
 where picked.textbook_id = t.id and t.edition is null and picked.edition is not null;

revoke all on function source_library_staging.count_reference_entries(text) from public, anon, authenticated;
revoke all on function source_library_staging.edition_ordinal(text) from public, anon, authenticated;
revoke all on function source_library_staging.passages_reference_entries_trg() from public, anon, authenticated;
