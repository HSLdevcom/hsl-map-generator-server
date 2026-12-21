const mbgl = require('@maplibre/maplibre-gl-native');
const sharp = require('sharp');
const request = require('requestretry');
const url = require('url');
const fs = require('fs');
const { createPool } = require('generic-pool');
const N_CPUS = require('os').cpus().length;
const { createLogger } = require('./logger');
const { createUpstreamLog } = require('./upstreamLog');

const log = createLogger('maplibre');

const MAX_ATTEMPTS = 5;
const SLOW_REQUEST_MS = 30 * 1000;

// Messages from the native renderer, e.g. style or tile parsing errors.
mbgl.on('message', ({ severity, class: category, text }) => {
  // Failed requests are already logged by upstreamLog, here they would repeat for every tile.
  if (text.includes(': upstream ')) {
    return;
  }
  if (severity === 'ERROR' || severity === 'WARNING') {
    log[severity === 'ERROR' ? 'error' : 'warn'](text, { category });
  }
});

function pool(style, options) {
  async function create() {
    try {
      const map = new mbgl.Map(options);
      await map.load(style);
      return map;
    } catch (err) {
      // generic-pool retries a rejected create in an endless loop that blocks the whole process.
      // Hand out the error as the resource instead, getStatic throws it.
      return err instanceof Error ? err : new Error(String(err));
    }
  }

  async function destroy(map) {
    if (!(map instanceof Error)) {
      map.release();
    }
    return true;
  }

  return createPool(
    {
      create,
      destroy,
    },
    {
      max: N_CPUS < 10 ? 10 : N_CPUS, // Minimum of 10 instances
      min: 1,
      evictionRunIntervalMillis: 1000 * 60, // Clean idle instances every minute
    },
  );
}

function mbglRequest(upstreamLog, req, callback) {
  const startedAt = Date.now();

  const opts = {
    url: req.url,
    encoding: null,
    gzip: true,
    maxAttempts: MAX_ATTEMPTS,
    retryStrategy: (err, res) => {
      const shouldRetry = request.RetryStrategies.HTTPOrNetworkError(err, res);
      const attempt = (err || res || {}).attempts;
      if (shouldRetry && attempt < MAX_ATTEMPTS) {
        upstreamLog.retry(req, { err, statusCode: res && res.statusCode, attempt });
      }
      return shouldRetry;
    },
  };

  const uri = url.parse(req.url);

  if (uri.protocol === 'file:') {
    fs.readFile(decodeURI(uri.hostname + uri.pathname), (err, data) => {
      if (err) {
        callback(upstreamLog.failed(req, { err, ms: Date.now() - startedAt }));
      } else {
        upstreamLog.ok(req);
        const response = {};
        response.data = data;
        callback(null, response);
      }
    });
  } else {
    const slowTimer = setTimeout(
      () => upstreamLog.slow(req, Date.now() - startedAt),
      SLOW_REQUEST_MS,
    );

    request(opts, (err, res, body) => {
      clearTimeout(slowTimer);
      const ms = Date.now() - startedAt;
      const response = {};

      if (err) {
        // TODO: temporary hack to fix zero-size protobufs
        if (err.code === 'Z_BUF_ERROR') {
          upstreamLog.empty(req, 'truncated gzip body');
          callback(null, { data: Buffer.alloc(0) });
        } else {
          callback(upstreamLog.failed(req, { err, attempts: err.attempts, ms }));
        }
      } else if (res === undefined) {
        upstreamLog.empty(req, 'no response');
        callback(null, { data: Buffer.alloc(0) });
      } else if (res.statusCode === 200) {
        upstreamLog.ok(req);
        if (res.headers.modified) {
          response.modified = new Date(res.headers.modified);
        }
        if (res.headers.expires) {
          response.expires = new Date(res.headers.expires);
        }
        if (res.headers.etag) {
          response.etag = res.headers.etag;
        }

        response.data = body;

        callback(null, response);
      } else if (res.statusCode === 404) {
        upstreamLog.notFound(req);
        if (res.headers.modified) {
          response.modified = new Date(res.headers.modified);
        }
        if (res.headers.expires) {
          response.expires = new Date(res.headers.expires);
        }
        if (res.headers.etag) {
          response.etag = res.headers.etag;
        }

        response.data = Buffer.alloc(0);

        callback(null, response);
      } else {
        const { statusCode, attempts } = res;
        callback(upstreamLog.failed(req, { statusCode, body, attempts, ms }));
      }
    });
  }
}

class GL {
  constructor(options, callback) {
    if (!options || (typeof options !== 'object' && typeof options !== 'string'))
      return callback(new Error('options must be an object or a string')); // eslint-disable-line no-constructor-return
    if (!options.style) return callback(new Error('Missing GL style JSON')); // eslint-disable-line no-constructor-return

    this._scale = options.query.scale || 1;
    this._bufferWidth = options.query.bufferWidth || 0;

    const upstreamLog = createUpstreamLog(options.renderKey);
    this.upstreamSummary = upstreamLog.summary;

    this._pool = pool(options.style, {
      request: (req, done) => mbglRequest(upstreamLog, req, done),
      ratio: this._scale,
    });

    this.canceled = false;

    const gl = this;
    setImmediate(callback, null, gl);
  }

  clearPool() {
    this.canceled = true;

    return this._pool.drain().then(() => {
      this._pool.clear();
      this._pool = null;
    });
  }

  async getStatic(options, isCanceled) {
    if (this.canceled || !this._pool) {
      return false;
    }
    const renderOptions = {
      ...options,
      width: options.width + 2 * this._bufferWidth,
      height: options.height + 2 * this._bufferWidth,
    };
    const map = await this._pool.acquire();

    if (map instanceof Error) {
      this._pool.destroy(map);
      throw new Error(`Could not create the map: ${map.message}`);
    }

    return new Promise((resolve, reject) => {
      // First cancel check before rendering the tile
      if (isCanceled()) {
        this.clearPool();
        reject(new Error('Render was canceled.'));
      } else {
        map.render(renderOptions, (err, data) => {
          if (err) {
            // The map has to leave the pool, otherwise draining the pool waits for it forever and
            // the failure is never reported.
            this._pool.destroy(map);
            reject(err);
            return;
          }

          // Second canceled check before returning the tile
          if (isCanceled()) {
            this.clearPool();
            reject(new Error('Render was canceled.'));
          } else {
            this._pool.release(map);

            const renderWidth = Math.floor(renderOptions.width * this._scale);
            const renderHeight = Math.floor(renderOptions.height * this._scale);

            const imageWidth = Math.floor(options.width * this._scale);
            const imageHeight = Math.floor(options.height * this._scale);
            sharp(data, {
              raw: {
                width: renderWidth,
                height: renderHeight,
                channels: 4,
              },
            })
              .extract({
                left: Math.floor(this._scale * this._bufferWidth),
                top: Math.floor(this._scale * this._bufferWidth),
                width: imageWidth,
                height: imageHeight,
              })
              .toBuffer()
              .then((image) => {
                resolve({
                  data: image,
                  info: {
                    width: imageWidth,
                    height: imageHeight,
                    channels: 4,
                  },
                });
              })
              .catch(reject);
          }
        });
      }
    });
  }
}

module.exports = GL;
// eslint-disable-next-line func-names
module.exports.registerProtocols = function (tilelive) {
  // eslint-disable-next-line no-param-reassign
  tilelive.protocols['gl:'] = GL;
};
