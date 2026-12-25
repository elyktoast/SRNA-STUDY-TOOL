#!/usr/bin/env python3
"""Retiring a published review queue must be deliberate, ordered, and complete.

publish_verified_queue refuses to overwrite, so without a withdraw path a queue
published before a fix could never be corrected. That refusal is worth keeping,
which makes the withdraw the thing that has to be careful instead.
Run: python3 test_retire_review_queue.py
"""
import sys

from source_review_r2_publish_v2 import retire_verified_queue, PublicationLock

BUCKET = "srna-staging-textbooks"
OWNER = "c003287a-10ce-4cc9-926e-ef7c3a162a26"
KEY = OWNER + "/book.pdf"
QUEUE = OWNER + "/_review_queues/book.pdf.json"
ATTEST = QUEUE + ".source.json"


class FakeClient:
    def __init__(self, keys):
        self.keys = set(keys)
        self.deleted = []

    def head_object(self, Bucket, Key):
        if Key not in self.keys:
            raise Exception404()
        return {"ContentLength": 10}

    def list_objects_v2(self, Bucket, Prefix):
        found = [{"Key": k} for k in sorted(self.keys) if k.startswith(Prefix)]
        return {"Contents": found}

    def delete_object(self, Bucket, Key):
        self.keys.discard(Key)
        self.deleted.append(Key)


class Exception404(Exception):
    response = {"Error": {"Code": "404"}}


class HeldLock(PublicationLock):
    def __init__(self):
        pass

    def assert_held(self, key):
        return True


def main():
    failures = []
    images = [OWNER + "/_review_pages/book.pdf/" + str(p) + ".png" for p in (1, 2276)]

    # Dry run reports and deletes nothing.
    c = FakeClient([QUEUE, ATTEST] + images)
    r = retire_verified_queue(c, BUCKET, KEY, apply=False)
    if c.deleted:
        failures.append("a dry run deleted objects")
    if sorted(r["found"]) != sorted([ATTEST, QUEUE]) or r["page_images_found"] != 2:
        failures.append(f"dry run reported the wrong objects: {r}")
    if r["retired"] is not False:
        failures.append("dry run claimed to have retired")

    # Apply removes the attestation FIRST. If a later delete fails the queue is an
    # ignored orphan, not a queue nothing attests to.
    c = FakeClient([QUEUE, ATTEST] + images)
    r = retire_verified_queue(c, BUCKET, KEY, apply=True, publication_lock=HeldLock())
    if not c.deleted or c.deleted[0] != ATTEST:
        failures.append(f"attestation was not deleted first: {c.deleted}")
    if set(c.deleted) != {ATTEST, QUEUE, *images}:
        failures.append(f"did not remove everything: {c.deleted}")

    # Applying without a real lock must be refused before any delete.
    c = FakeClient([QUEUE, ATTEST])
    try:
        retire_verified_queue(c, BUCKET, KEY, apply=True, publication_lock=None)
        failures.append("retired without holding the publication lock")
    except ValueError:
        if c.deleted:
            failures.append("deleted objects before refusing the missing lock")

    # A key outside the owner prefix, or not a PDF, is refused.
    for bad in (OWNER, OWNER + "/../escape.pdf", OWNER + "/notes.txt"):
        try:
            retire_verified_queue(FakeClient([]), BUCKET, bad, apply=False)
            failures.append(f"accepted a bad key: {bad}")
        except ValueError:
            pass

    # Nothing published is not an error: publishing simply needs no retire first.
    r = retire_verified_queue(FakeClient([]), BUCKET, KEY, apply=False)
    if r["found"] or r["page_images_found"]:
        failures.append("reported objects that do not exist")

    for line in failures:
        print("FAIL:", line)
    print("retire review queue:", "FAILED" if failures else "ok")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
