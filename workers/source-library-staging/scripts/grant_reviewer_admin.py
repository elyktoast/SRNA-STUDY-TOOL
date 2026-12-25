#!/usr/bin/env python3
"""Register, list or revoke an operator-admin reviewer for staging indexing.

process_textbook refuses to index unless ProtectedReviewerRoleStore reports the
owner as an active admin, and reviewer_roles_v2 starts empty, so this has to be
done once before any book with flagged pages can be imported.

Run it yourself with the staging DATABASE_URL. It is deliberately a CLI rather
than an endpoint: granting admin is an administrative act by the person who holds
the database credentials, not something a web session should be able to do.

  DATABASE_URL=... python3 grant_reviewer_admin.py --list
  DATABASE_URL=... python3 grant_reviewer_admin.py --grant <uuid>
  DATABASE_URL=... python3 grant_reviewer_admin.py --revoke <uuid>
"""
import argparse
import os
import sys
from uuid import UUID

SCHEMA = "source_library_staging"


def connect():
    url = os.environ.get("DATABASE_URL")
    if not url:
        print("DATABASE_URL is not set", file=sys.stderr)
        raise SystemExit(2)
    import psycopg
    return psycopg.connect(url, autocommit=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--list", action="store_true")
    group.add_argument("--grant", metavar="UUID")
    group.add_argument("--revoke", metavar="UUID")
    args = parser.parse_args()

    with connect() as conn:
        with conn.cursor() as cur:
            if args.list:
                cur.execute(f"""select reviewer_uid, role, active, granted_at, revoked_at
                                from {SCHEMA}.reviewer_roles_v2 order by granted_at""")
                rows = cur.fetchall()
                if not rows:
                    print("no reviewer roles registered; indexing a book with flagged "
                          "pages will fail until one admin is granted")
                for row in rows:
                    print(f"{row[0]}  {row[1]:<16} active={row[2]}  granted={row[3]}  revoked={row[4]}")
                return 0

            uid = args.grant or args.revoke
            try:
                UUID(uid)
            except ValueError:
                print(f"not a UUID: {uid}", file=sys.stderr)
                return 2

            if args.grant:
                # One active admin row per reviewer. Re-granting reactivates rather
                # than stacking rows, so the table stays readable.
                cur.execute(f"""insert into {SCHEMA}.reviewer_roles_v2
                                  (reviewer_uid, role, active, granted_at, revoked_at)
                                values (%s, 'operator_admin', true, now(), null)
                                on conflict (reviewer_uid) do update
                                  set role='operator_admin', active=true,
                                      granted_at=now(), revoked_at=null""", (uid,))
                conn.commit()
                print(f"granted operator_admin to {uid}")
            else:
                cur.execute(f"""update {SCHEMA}.reviewer_roles_v2
                                set active=false, revoked_at=now()
                                where reviewer_uid=%s""", (uid,))
                conn.commit()
                print(f"revoked {uid}" if cur.rowcount else f"no role row for {uid}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
