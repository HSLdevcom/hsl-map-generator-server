const Koa = require('koa');
const Router = require('@koa/router');
const bodyParser = require('koa-bodyparser');
const cors = require('@koa/cors');
const get = require('lodash/get');
const PCancelable = require('p-cancelable');
const stringHash = require('string-hash');
const { version } = require('../package.json');
const { createLogger } = require('./logger');

const log = createLogger('generateImage');
const serverLog = createLogger('server');

// Log what brought the process down. This only observes, the process still exits.
process.on('uncaughtExceptionMonitor', (err, origin) => {
  serverLog.error('Process is crashing', { origin, error: err, stack: err && err.stack });
});

const app = new Koa();
const router = new Router();

const imageGenerator = require('./imageGenerator');

const PORT = 8000;
const RENDER_TIMEOUT = 60 * 1000;

// Record all render processes in this map.
const processes = new Map();
// Key is the hash of the string representation of options and style.
// If they'll be the same, it's safe to use the same rendering process.
// Earlier this was just the stringified options, but there were problems
// if the area was the same but the styles were different.
function createRenderKey(options, style) {
  return stringHash(JSON.stringify(options) + JSON.stringify(style));
}

function createRenderProcess(options, style, key) {
  // Create a cancelable promise.
  const process = new PCancelable((resolve, reject, onCancel) => {
    let canceled = false;

    // The cancellation works with a simple flag. The render process will check the status during
    // every iteration of it's loop using the isCanceled callback argument.
    onCancel(() => {
      canceled = true;
    });

    // Kick off the render process and integrate the promise into the cancelable promise.
    imageGenerator.generate(options, style, () => canceled, key).then(resolve, reject);
  });

  return process;
}

function getRenderProcess(options, style) {
  // Create a key with which we can find an ongoing render process.
  const key = createRenderKey(options, style);
  let process = processes.get(key);

  if (!process) {
    // Create a new process if none was found. This should happen in the vast majority of cases.
    process = { promise: createRenderProcess(options, style, key), clients: 1 };
    // Remember this process under this key.
    processes.set(key, process);
  } else {
    // Bump the client count on the existing process and update the record.
    process.clients += 1;
    processes.set(key, process);
  }

  return process.promise;
}

function removeRenderProcess(options, style) {
  // The key identifies the render process.
  const key = createRenderKey(options, style);
  const process = processes.get(key);

  if (process) {
    // Decrease the client count
    process.clients -= 1;

    // If this was the last client, just delete the process.
    if (process.clients <= 0) {
      processes.delete(key);
    } else {
      // Else, update the process record.
      processes.set(key, process);
    }
  }
}

router.post('/generateImage', async (ctx) => {
  // 5 minutes timeout
  ctx.request.socket.setTimeout(5 * RENDER_TIMEOUT);
  let requestClosed = false;
  const startedAt = Date.now();

  const { options, style } = ctx.request.body;
  const key = createRenderKey(options, style);
  const existing = processes.get(key);

  // Fields for the lines that end the request
  const result = () => ({
    ms: Date.now() - startedAt,
    rssMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
    key,
  });

  log.info(existing ? 'Joining existing render' : 'New render', {
    size: `${options.width}x${options.height}`,
    scale: options.scale,
    zoom: options.zoom,
    center: options.center,
    key,
  });

  // Covers both a client that gave up and the socket timeout above.
  ctx.res.on('close', () => {
    if (!ctx.res.writableFinished) {
      log.warn('Connection closed before the response was sent', result());
    }
  });

  // Creates a new render process or finds one that is already started on this server.
  const processPromise = getRenderProcess(options, style);

  // If the client disconnects, cancel the process.
  ctx.req.on('close', () => {
    requestClosed = true;
  });

  let processResult;

  try {
    // Await the promise to get the result
    processResult = await processPromise;
  } catch (err) {
    log.error('Render failed', { error: err, ...result() });
    processResult = false;
  }

  // If the result is false, the render process failed or was cancelled.
  if (!processResult || requestClosed) {
    // Make sure to delete the process from the map.
    removeRenderProcess(options, style);

    // If the request was cancelled, it doesn't really matter what we respond with.
    // Just make it something sensible in case it failed for other reasons.
    ctx.status = 500;
    ctx.body = 'Failed or canceled.';
    return false;
  }

  const stream = get(processResult, 'outStream', null);
  const world = get(processResult, 'worldFile', null);

  // Promisify the stream state
  return new Promise((resolve, reject) => {
    stream
      .then((res) => {
        // Clean up the process from the map, we don't need these hanging around.
        removeRenderProcess(options, style);

        if (!requestClosed) {
          ctx.response.set('Access-Control-Expose-Headers', 'World-File');
          ctx.response.set('World-File', world);
          ctx.status = 200;
          ctx.type = 'image/png';
          ctx.body = res; // Send the PNG stream to the client.

          log.info('Done', result());
        } else {
          log.warn('Render finished but request was closed', result());
        }

        resolve(); // Resolve to tell Koa that you're done.
      })
      .catch((err) => {
        // Clean up the process from the map, we don't need these hanging around.
        removeRenderProcess(options, style);

        log.error('Could not send response', { error: err, ...result() });
        // Koa ignores an empty rejection and would leave the client waiting.
        reject(err);
      });
  });
});

router.get('/health', async (ctx) => {
  ctx.status = 200;
});

// Errors thrown outside the render itself, e.g. an invalid or too large request body.
app.on('error', (err, ctx) => {
  serverLog.error('Request failed', {
    method: ctx && ctx.method,
    path: ctx && ctx.path,
    status: err.status || 500,
    error: err,
    stack: err.status && err.status < 500 ? undefined : err.stack,
  });
});

app
  .use(cors({ origin: '*' }))
  .use(bodyParser({ jsonLimit: '50mb' }))
  .use(router.routes())
  .use(router.allowedMethods())
  .listen(PORT, () => serverLog.info('Listening', { port: PORT, version }));
