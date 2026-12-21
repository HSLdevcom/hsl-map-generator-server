const { createLogger } = require('./logger');

// Logging of the requests MapLibre makes while rendering (Digitransit, jore-tileserver, Azure...).
// Kept free of native modules so it can be unit tested.

const log = createLogger('upstream');

// ResourceKind of maplibre-gl-native
const KINDS = ['unknown', 'style', 'source', 'tile', 'glyphs', 'sprite-image', 'sprite-json'];

const SECRET_PARAM = /key|token|secret|password|auth|^sig$/i;
const MAX_BODY_LENGTH = 200;

// API keys travel in the query string, they must never end up in the logs.
function redactUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = '';
    parsed.password = '';
    for (const name of new Set(parsed.searchParams.keys())) {
      if (SECRET_PARAM.test(name)) {
        parsed.searchParams.set(name, 'REDACTED');
      }
    }
    return parsed.href;
  } catch (err) {
    return String(rawUrl).split('?')[0];
  }
}

function getHost(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.host || parsed.protocol.replace(':', '');
  } catch (err) {
    return 'invalid-url';
  }
}

// Explains in plain words why a request failed.
function describeFailure(err, statusCode) {
  if (err) {
    switch (err.code) {
      case 'ENOTFOUND':
      case 'EAI_AGAIN':
        return 'DNS lookup failed';
      case 'ECONNREFUSED':
        return 'connection refused, service down';
      case 'ETIMEDOUT':
      case 'ESOCKETTIMEDOUT':
        return 'connection timed out';
      case 'ECONNRESET':
      case 'EPIPE':
        return 'connection dropped';
      case 'EHOSTUNREACH':
      case 'ENETUNREACH':
        return 'host unreachable';
      case 'ENOENT':
        return 'file not found';
      default:
        return /CERT|TLS|SSL|SELF_SIGNED/.test(err.code || '') ? 'TLS error' : 'request error';
    }
  }
  if (statusCode === 401 || statusCode === 403) return 'auth failed, check the API key';
  if (statusCode === 404) return 'not found';
  if (statusCode === 429) return 'rate limited';
  if (statusCode >= 500) return 'service error';
  return 'unexpected response';
}

function bodySnippet(body) {
  if (!body || !body.length) {
    return undefined;
  }
  // Slice before decoding, the body can be a large buffer.
  return body.slice(0, MAX_BODY_LENGTH).toString('utf8').replace(/\s+/g, ' ').trim();
}

/**
 * Tracks the upstream requests of one render. A large map makes hundreds of requests and they tend
 * to fail for the same reason, so each distinct problem is logged when it first occurs and the rest
 * are only counted. summary() gives the totals.
 */
function createUpstreamLog(renderKey) {
  const counts = new Map();
  const reported = new Set();

  function count(host, outcome) {
    const name = `${host}:${outcome}`;
    counts.set(name, (counts.get(name) || 0) + 1);
  }

  function report(level, message, req, reason, fields) {
    const host = getHost(req.url);
    const id = [level, message, host, KINDS[req.kind], reason].join('|');
    if (reported.has(id)) {
      return;
    }
    reported.add(id);
    log[level](message, {
      host,
      reason,
      ...fields,
      kind: KINDS[req.kind],
      url: redactUrl(req.url),
      key: renderKey,
    });
  }

  return {
    ok(req) {
      count(getHost(req.url), 'ok');
    },

    // Not an error for MapLibre: the map is rendered without this resource. Missing tiles are
    // normal outside the data coverage, but a missing font, sprite or source is not.
    notFound(req) {
      count(getHost(req.url), 404);
      if (KINDS[req.kind] !== 'tile') {
        report('warn', 'Resource missing, rendering without it', req, describeFailure(null, 404));
      }
    },

    empty(req, reason) {
      count(getHost(req.url), 'empty');
      report('warn', 'Empty response, rendering without it', req, reason);
    },

    slow(req, ms) {
      report('warn', 'Still waiting for a response', req, 'slow or hanging', { ms });
    },

    retry(req, { err, statusCode, attempt }) {
      report('warn', 'Request failed, retrying', req, describeFailure(err, statusCode), {
        status: statusCode,
        code: err && err.code,
        attempt,
      });
    },

    // Logs the final failure of a request and returns an error describing it.
    failed(req, { err, statusCode, body, attempts, ms }) {
      const host = getHost(req.url);
      const reason = describeFailure(err, statusCode);
      const cause = statusCode || err.code || err.message;
      count(host, statusCode || err.code || 'error');
      report('error', 'Request failed', req, reason, {
        status: statusCode,
        code: err && err.code,
        error: err && err.message,
        attempts,
        ms,
        body: bodySnippet(body),
      });
      return new Error(`upstream ${host}: ${reason} (${cause})`);
    },

    // For example "api.digitransit.fi:ok*34,api.digitransit.fi:401*2"
    summary() {
      return [...counts].map(([name, amount]) => `${name}*${amount}`).join(',');
    },
  };
}

module.exports = { createUpstreamLog, describeFailure, redactUrl };
