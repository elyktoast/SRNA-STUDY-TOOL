"""Operator-only staging R2 queue publisher; never callable from a browser.

Downloads the current R2 PDF, verifies its bytes against the extraction manifest,
and publishes the review queue without modifying or replacing the original PDF.
Uses a separate immutable SHA-256 attestation sidecar so that the original R2
object metadata and content remain untouched.
"""
import argparse
import hashlib
import os
import json
import tempfile
from pathlib import Path

from source_review_queue_publish_v2 import prepare_queue_artifacts
from source_review_publication_lock_v2 import exclusive_publication_lock, PublicationLock

MAX_BYTES = 300 * 1024 * 1024



def render_flagged_pages(local_pdf, queue_json, pdf_key):
    """PNG of each flagged page, so a reviewer can actually see it.

    The UI used to point an iframe at the PDF with a #page fragment. Safari on
    iOS ignores that fragment, so the reviewer was shown page 1 of a 300 MB file
    and asked to approve page 2276. Rendering here, once, at publication, means
    the browser fetches one image instead of the whole book, and it works on
    every device rather than only where the PDF viewer honours fragments.
    """
    queue = json.loads(queue_json)
    pages = [item["pdf_page"] for item in queue.get("pages", [])]
    rendered = {}
    if not pages:
        return rendered
    # A page that will not render must not abort a publication that is otherwise
    # valid. The queue stands on its own; the images only save the reviewer from
    # scrolling a large PDF. Where one is missing the worker says so plainly and
    # the reviewer can open the original, which is better than refusing to
    # publish a queue because one page could not be rasterised.
    try:
        import pymupdf
        document = pymupdf.open(local_pdf)
    except Exception:
        return rendered
    try:
        for page in pages:
            if not 1 <= page <= document.page_count:
                continue
            try:
                # 2x is legible for a dose table without being large to download.
                pix = document.load_page(page - 1).get_pixmap(matrix=pymupdf.Matrix(2, 2))
                rendered[page] = pix.tobytes("png")
            except Exception:
                continue
    finally:
        document.close()
    return rendered


def review_page_key(pdf_key, page):
    owner, _, rest = pdf_key.partition("/")
    return owner + "/_review_pages/" + rest + "/" + str(int(page)) + ".png"


def retire_verified_queue(client, bucket, pdf_key, *, apply=False, publication_lock=None):
    """Withdraw a published review queue so a corrected one can be published.

    publish_verified_queue refuses to overwrite, which is right: a routine retry
    must never silently replace a publication a reviewer may already be working
    from. But nothing could withdraw one either, so a queue published before a
    fix could never be corrected. This is the maintenance path that refusal
    assumes exists.

    The attestation goes first. It is what the worker treats as proof the queue
    is genuine, so removing it stops the queue being trusted immediately; if a
    later delete fails, the result is an ignored orphan rather than a queue
    serving content no attestation covers.

    Recorded page approvals are untouched. They are keyed by source digest, page
    and reviewer, so re-publishing the same PDF leaves earlier decisions valid
    and the reviewer does not repeat work they have already done.
    """
    if apply and (not isinstance(publication_lock, PublicationLock)):
        raise ValueError("A trusted exclusive publication lock is required for R2 writes")
    if bucket != "srna-staging-textbooks":
        raise ValueError("Staging bucket required")
    owner, _, rest = pdf_key.partition("/")
    if not rest or ".." in pdf_key or not pdf_key.lower().endswith(".pdf"):
        raise ValueError("Invalid owner-scoped R2 PDF key")
    queue_key = owner + "/_review_queues/" + rest + ".json"
    attestation_key = queue_key + ".source.json"

    present, removed = [], []
    for key in (attestation_key, queue_key):
        try:
            client.head_object(Bucket=bucket, Key=key)
        except Exception as exc:
            code = getattr(exc, "response", {}).get("Error", {}).get("Code")
            if str(code) not in ("404", "NoSuchKey", "NotFound"):
                raise
        else:
            present.append(key)
    images = []
    paginator = getattr(client, "get_paginator", None)
    prefix = owner + "/_review_pages/" + rest + "/"
    try:
        if paginator:
            for page in client.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=prefix):
                images.extend(item["Key"] for item in page.get("Contents", []) or [])
        else:
            listed = client.list_objects_v2(Bucket=bucket, Prefix=prefix)
            images.extend(item["Key"] for item in listed.get("Contents", []) or [])
    except Exception:
        images = []

    if apply:
        for key in present + images:
            publication_lock.assert_held(pdf_key)
            client.delete_object(Bucket=bucket, Key=key)
            removed.append(key)
    return {"queue_r2_key": queue_key, "attestation_r2_key": attestation_key,
            "found": present, "page_images_found": len(images),
            "removed": removed, "retired": bool(apply)}


def publish_verified_queue(client, bucket, pdf_key, extraction_dir, *, apply=False, publication_lock=None):
    if apply and (not isinstance(publication_lock, PublicationLock)):
        raise ValueError("A trusted exclusive publication lock is required for R2 writes")
    if bucket != "srna-staging-textbooks":
        raise ValueError("Staging bucket required")
    extraction_dir = Path(extraction_dir)
    manifest = json.loads((extraction_dir / "manifest.json").read_text(encoding="utf-8"))
    if pdf_key != manifest.get("r2_key"):
        raise ValueError("R2 key does not match extraction")
    head = client.head_object(Bucket=bucket, Key=pdf_key)
    size = head.get("ContentLength")
    if type(size) is not int or not 5 <= size <= MAX_BYTES:
        raise ValueError("Invalid source object size")
    if size != manifest.get("size_bytes"):
        raise ValueError("R2 source size differs from extraction")
    with tempfile.TemporaryDirectory(prefix="srna-verified-review-") as temp:
        local = Path(temp) / manifest["filename"]
        digest = hashlib.sha256()
        response = client.get_object(Bucket=bucket, Key=pdf_key)
        received = 0
        try:
            with local.open("wb") as output:
                for chunk in response["Body"].iter_chunks(chunk_size=1024 * 1024):
                    if not chunk:
                        continue
                    received += len(chunk)
                    if received > size:
                        raise ValueError("R2 source exceeded expected size")
                    digest.update(chunk)
                    output.write(chunk)
        finally:
            response["Body"].close()
        if received != size or digest.hexdigest() != manifest.get("sha256"):
            raise ValueError("R2 source fingerprint mismatch")
        artifacts = prepare_queue_artifacts(local, extraction_dir)
        images = {}
        queue_key = artifacts["queue_r2_key"]
        attestation_key = queue_key + ".source.json"
        if apply:
            # Caller holds a source-scoped exclusive lock throughout publication.
            # No lock is acquired from R2: that requires a separate coordinator.
            publication_lock.assert_held(pdf_key)
            # Refuse to overwrite an existing publication. A trusted operator
            # must explicitly retire it using a serialized maintenance workflow.
            # This prevents routine retries from deleting another publication's
            # attestation; it is not a distributed lock for first-time writes.
            try:
                client.head_object(Bucket=bucket, Key=attestation_key)
            except Exception as exc:
                code = getattr(exc, "response", {}).get("Error", {}).get("Code")
                if str(code) not in ("404", "NoSuchKey", "NotFound"):
                    raise
            else:
                raise ValueError("Review queue already published; refuse overwrite")
            # Re-read source immediately before publication. This catches normal
            # concurrent replacements, but cannot provide atomicity across keys.
            current = client.head_object(Bucket=bucket, Key=pdf_key)
            if current.get("ETag") != head.get("ETag") or current.get("ContentLength") != size:
                raise ValueError("R2 source changed before publication")
            attestation = json.dumps({
                "schema_version": 1, "r2_key": pdf_key,
                "source_sha256": artifacts["pdf_sha256"],
                "source_etag": head.get("ETag"),
                "size_bytes": size,
                "queue_sha256": hashlib.sha256(artifacts["queue_json"].encode("utf-8")).hexdigest(),
            }, separators=(",", ":"), sort_keys=True)
            # The attestation was proven absent while the source-scoped
            # lock was held. Do not issue an unnecessary destructive delete.
            # All authorized publishers must use the same coordinator.
            publication_lock.assert_held(pdf_key)
            client.put_object(Bucket=bucket, Key=queue_key,
                              Body=artifacts["queue_json"].encode("utf-8"),
                              ContentType="application/json")
            # Check source identity again after the queue write. If a source
            # replacement occurred, leave the queue unpublished.
            latest = client.head_object(Bucket=bucket, Key=pdf_key)
            if latest.get("ETag") != head.get("ETag") or latest.get("ContentLength") != size:
                raise ValueError("R2 source changed during publication")
            # Page images go up before the attestation. The attestation is what
            # the worker treats as proof the queue is real, so publishing it last
            # means a reviewer never sees a queue whose images are still missing.
            images = render_flagged_pages(local, artifacts["queue_json"], pdf_key)
            for page, png in sorted(images.items()):
                publication_lock.assert_held(pdf_key)
                client.put_object(Bucket=bucket, Key=review_page_key(pdf_key, page),
                                  Body=png, ContentType="image/png")
            publication_lock.assert_held(pdf_key)
            client.put_object(Bucket=bucket, Key=attestation_key,
                              Body=attestation.encode("utf-8"),
                              ContentType="application/json")
            # Detect a source replacement that races with the final write.
            # Revoke the attestation while the exclusive lock is held.
            final = client.head_object(Bucket=bucket, Key=pdf_key)
            if final.get("ETag") != head.get("ETag") or final.get("ContentLength") != size:
                client.delete_object(Bucket=bucket, Key=attestation_key)
                raise ValueError("R2 source changed after attestation publication")
        return {"queue_r2_key": queue_key, "attestation_r2_key": attestation_key,
                "source_sha256": artifacts["pdf_sha256"], "published": bool(apply),
                "page_images": len(images) if apply else 0,
                "approval_enabled": False}

def main():
    parser = argparse.ArgumentParser(description="Publish a verified staging PDF review queue")
    parser.add_argument("--r2-key", required=True, help="Owner-scoped original PDF object key")
    parser.add_argument("--extraction-dir", type=Path, required=True, help="Local trusted extraction directory containing manifest.json")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true", help="Verify bytes and produce publication plan; no writes")
    mode.add_argument("--apply", action="store_true", help="Publish queue and source attestation to staging R2")
    args = parser.parse_args()
    import boto3
    account = os.environ["R2_ACCOUNT_ID"]
    client = boto3.client(
        "s3", endpoint_url=f"https://{account}.r2.cloudflarestorage.com",
        aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"],
        aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"], region_name="auto",
    )
    if args.apply:
        with exclusive_publication_lock(os.environ.get("DATABASE_URL"), "srna-staging-textbooks", args.r2_key) as lock:
            result = publish_verified_queue(client, "srna-staging-textbooks", args.r2_key,
                                            args.extraction_dir, apply=True, publication_lock=lock)
    else:
        result = publish_verified_queue(client, "srna-staging-textbooks", args.r2_key,
                                        args.extraction_dir, apply=False)
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
