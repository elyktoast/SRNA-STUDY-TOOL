#!/usr/bin/env python3
"""Withdraw a published review queue so a corrected one can be published.

publish_verified_queue refuses to overwrite an existing publication, which is
right: a routine retry must never silently replace a queue a reviewer may be
working from. But nothing could withdraw one either, so a queue published before
a fix could never be corrected. This is the maintenance path that refusal
assumes exists.

It does not download or extract the PDF. Retiring is three R2 deletes; making a
296 MB book pass through extraction again to remove two small objects would be
slow and pointless.

Recorded page approvals are untouched. They are keyed by source digest, page and
reviewer, so re-publishing the same PDF leaves earlier decisions valid.

  DATABASE_URL=... R2_... python3 retire_review_queue.py --owner-uid U --r2-key K
  ... add --apply to actually delete; without it this only reports.
"""
import argparse
import json
import os
import sys

from source_review_r2_publish_v2 import retire_verified_queue
from source_review_publication_lock_v2 import exclusive_publication_lock

BUCKET = "srna-staging-textbooks"


def r2_client():
    import boto3
    account = os.environ["R2_ACCOUNT_ID"]
    return boto3.client(
        "s3", endpoint_url=f"https://{account}.r2.cloudflarestorage.com",
        aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"],
        aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"], region_name="auto",
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--owner-uid", required=True)
    parser.add_argument("--r2-key", required=True)
    parser.add_argument("--apply", action="store_true",
                        help="perform the deletes; without it, report only")
    args = parser.parse_args()

    if not args.r2_key.startswith(args.owner_uid + "/"):
        print("r2_key is not inside the owner prefix", file=sys.stderr)
        return 2

    client = r2_client()
    if args.apply:
        with exclusive_publication_lock(os.environ.get("DATABASE_URL"), BUCKET, args.r2_key) as lock:
            result = retire_verified_queue(client, BUCKET, args.r2_key,
                                           apply=True, publication_lock=lock)
    else:
        result = retire_verified_queue(client, BUCKET, args.r2_key, apply=False)
    print(json.dumps(result, indent=2))
    if not result["found"] and not result["page_images_found"]:
        print("nothing published for this key; publishing does not need a retire first")
    return 0


if __name__ == "__main__":
    sys.exit(main())
