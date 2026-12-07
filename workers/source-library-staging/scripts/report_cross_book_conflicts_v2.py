"""List every place the indexed textbooks disagreed about a question's key.

Each cross_book conflict is a fact worth studying: the books give different
values or rules, or a different book backs a different answer. Prints a
Markdown study sheet grouped by topic.

    STAGING_DATABASE_URL=... python3 report_cross_book_conflicts_v2.py [OWNER_UID]
"""
import os
import sys

OWNER = "c003287a-10ce-4cc9-926e-ef7c3a162a26"
SQL = """
  select d.topic, d.question_json->>'stem', d.question_json->'key'->>0,
         (select o->>'text' from jsonb_array_elements(d.question_json->'options') o
           where o->>'id' = d.question_json->'key'->>0),
         s.value
    from source_library_staging.generated_question_drafts_v2 d
    cross join lateral jsonb_array_elements(d.screening_json->'stages'->'cross_book'->'sources') s(value)
   where d.owner_uid = %s::uuid
     and d.screening_json->'stages'->'cross_book'->>'corroboration' = 'conflict'
     and s.value->>'relation' in ('conflicts', 'supports_other')
   order by d.topic, d.created_at
"""


def sheet(rows):
    out, topic = ["# Where the textbooks disagree", ""], None
    for t, stem, key, key_text, source in rows:
        if t != topic:
            out += [f"## {t}", ""]
            topic = t
        other = f" (backs choice {source['option_id']})" if source.get("option_id") else ""
        out += [f"- **Question:** {stem}", f"  - Keyed answer {key}: {key_text}",
                f"  - {source['source']}{other}: \"{source['quote']}\"", f"  - {source['reason']}", ""]
    return "\n".join(out) if rows else "No textbook disagreements recorded yet."


def main(argv):
    import psycopg
    with psycopg.connect(os.environ["STAGING_DATABASE_URL"]) as conn, conn.cursor() as cur:
        cur.execute(SQL, (argv[0] if argv else OWNER,))
        print(sheet(cur.fetchall()))


if __name__ == "__main__":
    main(sys.argv[1:])
