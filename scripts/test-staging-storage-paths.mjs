import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

// The worker rejects anything that is not a raw owner-scoped key, so an adapter
// that percent-encodes a path into a JSON body silently breaks the endpoint it
// feeds. That is exactly what happened to Approve/Reject: the GET routes worked
// because a query string wants encoding, and only the POST failed, with
// "Invalid owner-scoped PDF path". This pins the distinction.
const source = fs.readFileSync(new URL('../equipment/assets/source-material-staging-storage.js', import.meta.url), 'utf8');

// The worker's own check, copied so the two cannot drift apart unnoticed.
const validKey = (k, uid) => typeof k === 'string' && k.startsWith(uid + '/') && k.length <= 300
  && /^[-a-zA-Z0-9_./]+$/.test(k) && !k.includes('..') && !k.includes('//');

const uid = 'c003287a-10ce-4cc9-926e-ef7c3a162a26';
const path = uid + '/fb6344a1-5bc7-4cfc-98c4-493f96ca92fb.pdf';

test('a percent-encoded key is not acceptable to the worker', () => {
  assert.equal(validKey(encodeURIComponent(path), uid), false);
  assert.equal(validKey(path, uid), true);
});

test('JSON bodies send the raw path, query strings send it encoded', () => {
  const body = source.match(/body:JSON\.stringify\(\{path:([^,]+),/g) || [];
  assert.ok(body.length > 0, 'expected at least one JSON body carrying a path');
  for (const match of body) {
    assert.ok(!/key\(/.test(match),
      'a JSON body must carry the raw path, not key(...): ' + match);
  }
  // Query strings must keep encoding, or a key with a space or & would break.
  const queries = source.match(/'\/materials\/[a-z-]+\?path='\+[a-zA-Z(]+/g) || [];
  assert.ok(queries.length > 0, 'expected query-string callers');
  for (const match of queries) {
    assert.ok(/\+key$|\+key\(/.test(match),
      'a query string must encode the path with key(...): ' + match);
  }
});

test('the raw path is still validated before being sent', () => {
  // Dropping key() entirely would lose the traversal check, so it must still run.
  const fn = source.slice(source.indexOf('async function recordReviewDecision'),
                          source.indexOf('async function reviewPdf'));
  assert.ok(/key\(path\);/.test(fn),
    'recordReviewDecision must still validate the path with key() before sending it');
});
