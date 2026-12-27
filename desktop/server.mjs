import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, DESKTOP_DIR, checkProductionPlatform } from './lib/paths.mjs';
import { ensureDataDirWritable } from './lib/data-location.mjs';
import { startInstanceControl } from './lib/instance-control.mjs';
import { createStore } from './lib/store.mjs';
import { pickFolderNative } from './lib/folder-service.mjs';
import { createProxyFetch } from './lib/proxy-fetch.mjs';
import { createRouter } from './lib/http/router.mjs';
import { handleHttpError } from './lib/http/io.mjs';
import { createStaticHandler } from './lib/http/static.mjs';
import {
  applySecurityHeaders,
  assertLocalRequest,
} from './lib/http/security.mjs';
import { registerSystemRoutes } from './lib/http/routes/system.mjs';
import { registerFolderRoutes } from './lib/http/routes/folder.mjs';
import { registerRecordsRoutes } from './lib/http/routes/records.mjs';
import { registerExportRoutes } from './lib/http/routes/export.mjs';
import { registerDailyRoutes } from './lib/http/routes/daily.mjs';
import { registerEduOcrRoutes } from './lib/http/routes/eduocr.mjs';
import { createEduOcr } from './lib/eduocr.mjs';
import { registerTemplatesRoutes } from './lib/http/routes/templates.mjs';
import { registerSettingsRoutes } from './lib/http/routes/settings.mjs';
import { registerGradingRoutes } from './lib/http/routes/grading.mjs';
import { createTaskLimiter, normalizeConcurrency } from './public/shared/concurrency.js';

const PUBLIC_DIR = path.join(DESKTOP_DIR, 'public');

export function createDesktopServer({
  dataDir,
  fetcher,
  folderPicker = pickFolderNative,
  store: injectedStore = null,
  eduOcr = createEduOcr(),
} = {}) {
  const store = injectedStore || createStore({ dataDir });
  const effectiveFetcher =
    fetcher ||
    createProxyFetch({
      getProxyUrl: async () => (await store.loadConfig()).network?.proxyUrl || '',
    });

  const router = createRouter();
  // Batch layout detection and grading must share the question budget across
  // HTTP requests. Keep the limiter local to this service instance.
  const batchLimits = new Map();
  function getBatchLimiter(value) {
    const limit = normalizeConcurrency(value);
    if (!batchLimits.has(limit)) batchLimits.set(limit, createTaskLimiter(limit));
    return batchLimits.get(limit);
  }
  const routeDeps = { store, effectiveFetcher, folderPicker, getBatchLimiter };
  registerSystemRoutes(router, routeDeps);
  registerFolderRoutes(router, routeDeps);
  registerRecordsRoutes(router, routeDeps);
  registerExportRoutes(router, routeDeps);
  registerDailyRoutes(router, { ...routeDeps, dataDir: dataDir ?? DATA_DIR });
  registerEduOcrRoutes(router, { store, eduOcr });
  registerTemplatesRoutes(router, routeDeps);
  registerSettingsRoutes(router, routeDeps);
  registerGradingRoutes(router, routeDeps);

  const handleStatic = createStaticHandler({ publicDir: PUBLIC_DIR });

  const server = http.createServer(async (req, res) => {
    applySecurityHeaders(res);
    try {
      assertLocalRequest(req, server.address()?.port);
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/')) {
        await router.dispatch(req, res, url);
      } else {
        await handleStatic(res, url);
      }
    } catch (err) {
      handleHttpError(res, err);
    }
  });

  return {
    server,
    store,
    async listen(port = 4318, host = '127.0.0.1') {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
      });
      return server.address();
    },
    async close() {
      eduOcr.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// Run directly when executed as main module
const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  try {
    checkProductionPlatform(process.platform);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  (async () => {
    await ensureDataDirWritable(DATA_DIR);
    const app = createDesktopServer({ dataDir: DATA_DIR });
    // Fixed loopback origin preserves IndexedDB bindings and prevents PORT env hijack.
    const port = 4318;
    await app.listen(port, '127.0.0.1');
    const rootDir = path.resolve(DESKTOP_DIR, '..');
    let control = null;
    try {
      control = await startInstanceControl({
        installRoot: rootDir,
        serverApp: app,
        listenPort: port,
      });
    } catch (err) {
      console.error('Failed to start local instance control channel:', err?.message || err);
    }
    console.log(`Paper Grader Desktop running at http://127.0.0.1:${port}`);

    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      const finish = () => app.close().finally(() => process.exit(0));
      if (control) control.close().then(finish, finish);
      else finish();
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  })().catch((err) => {
    console.error(`Failed to start server: ${err?.message || err}`);
    process.exit(1);
  });
}
