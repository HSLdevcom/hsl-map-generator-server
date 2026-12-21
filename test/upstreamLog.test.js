const { test } = require('node:test');
const assert = require('node:assert/strict');

const { formatFields } = require('../src/logger');
const { createUpstreamLog, describeFailure, redactUrl } = require('../src/upstreamLog');

const TILE = 3;
const GLYPHS = 4;

// Collects the lines written while fn runs.
function capture(t, fn) {
  const lines = [];
  t.mock.method(console, 'log', (line) => lines.push(line));
  t.mock.method(console, 'error', (line) => lines.push(line));
  fn();
  return lines;
}

test('redactUrl hides secrets but keeps the rest of the URL', () => {
  const url = redactUrl(
    'https://user:pass@api.digitransit.fi/map/10/1/2.pbf?digitransit-subscription-key=abc&date=2026-01-01',
  );
  assert.equal(
    url,
    'https://api.digitransit.fi/map/10/1/2.pbf?digitransit-subscription-key=REDACTED&date=2026-01-01',
  );
  assert.equal(redactUrl('https://x.fi/a?sig=abc'), 'https://x.fi/a?sig=REDACTED');
  assert.equal(redactUrl('not a url?key=abc'), 'not a url');
});

test('describeFailure tells auth, outage and network problems apart', () => {
  assert.match(describeFailure(null, 401), /auth failed/);
  assert.match(describeFailure(null, 403), /auth failed/);
  assert.equal(describeFailure(null, 429), 'rate limited');
  assert.equal(describeFailure(null, 503), 'service error');
  assert.equal(describeFailure({ code: 'ENOTFOUND' }), 'DNS lookup failed');
  assert.equal(describeFailure({ code: 'CERT_HAS_EXPIRED' }), 'TLS error');
});

test('repeated failures are logged once, counted in the summary and never leak the key', (t) => {
  const upstream = createUpstreamLog(42);
  const errors = [];
  const lines = capture(t, () => {
    for (let x = 0; x < 3; x += 1) {
      const req = { url: `https://api.digitransit.fi/${x}.pbf?key=topsecret`, kind: TILE };
      errors.push(upstream.failed(req, { statusCode: 401, body: Buffer.from('Access denied') }));
    }
  });

  assert.equal(lines.length, 1);
  assert.match(lines[0], /ERROR \[upstream\] Request failed host=api\.digitransit\.fi/);
  assert.match(lines[0], /status=401 .*body="Access denied"/);
  assert.match(lines[0], /key=42$/);
  assert.doesNotMatch(lines[0], /topsecret/);
  assert.equal(
    errors[2].message,
    'upstream api.digitransit.fi: auth failed, check the API key (401)',
  );
  assert.equal(upstream.summary(), 'api.digitransit.fi:401*3');
});

test('missing tiles are only counted, other missing resources are logged', (t) => {
  const upstream = createUpstreamLog(1);
  const lines = capture(t, () => {
    upstream.notFound({ url: 'https://x.fi/1.pbf', kind: TILE });
    upstream.notFound({ url: 'https://x.fi/font.pbf', kind: GLYPHS });
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /WARN .*kind=glyphs/);
  assert.equal(upstream.summary(), 'x.fi:404*2');
});

test('formatFields quotes values with spaces and drops empty ones', () => {
  assert.equal(formatFields({ a: 1, b: undefined, c: 'x y', d: 'z' }), ' a=1 c="x y" d=z');
});

test('formatFields redacts API keys quoted in error messages', () => {
  const error = new Error('Invalid URI "/a?digitransit-subscription-key=abc&x=1"');
  assert.equal(
    formatFields({ error }),
    ' error="Invalid URI \\"/a?digitransit-subscription-key=REDACTED&x=1\\""',
  );
});
