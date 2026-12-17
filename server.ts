import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  createApiApp,
  hasStandaloneCatalogConfig,
  warmUpstreamCatalogOnBoot,
} from './server-core.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT) || 3000;

async function startServer(): Promise<void> {
  const app = createApiApp({ port: PORT });

  // Frontend Vite middleware (dev) or built dist static files (unified production)
  const isProd = process.env.NODE_ENV === 'production';
  const distDir = path.resolve(__dirname, 'dist');
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`[FlixBox] Unified Dev/Web Server listening on http://0.0.0.0:${PORT}`);
    if (!hasStandaloneCatalogConfig()) {
      warmUpstreamCatalogOnBoot();
    } else {
      const warmUrls = [
        '/api/live-tv/channels',
        '/api/catalog/category?type=movie&brand=all&tab=All&region=WORLD',
        '/api/catalog/category?type=series&brand=all&tab=All&region=WORLD',
        '/api/catalog/category?type=movie&brand=all&tab=All&language=hi&region=IN',
        '/api/catalog/category?type=series&brand=all&tab=All&language=hi&region=IN',
        '/api/catalog/category?type=movie&brand=netflix&tab=All&region=WORLD',
        '/api/catalog/category?type=series&brand=netflix&tab=All&region=WORLD',
        '/api/catalog/category?type=movie&brand=netflix&tab=All&language=hi&region=IN',
        '/api/catalog/category?type=series&brand=netflix&tab=All&language=hi&region=IN',
        '/api/catalog/category?type=movie&brand=prime&tab=All&region=WORLD',
        '/api/catalog/category?type=series&brand=prime&tab=All&region=WORLD',
      ];
      setTimeout(() => {
        void (async () => {
          for (let i = 0; i < warmUrls.length; i += 2) {
            await Promise.allSettled(
              warmUrls.slice(i, i + 2).map((u) =>
                fetch(`http://127.0.0.1:${PORT}${u}`, {
                  signal: AbortSignal.timeout(8000),
                }).catch(() => {}),
              ),
            );
          }
        })();
      }, 600).unref();
    }
  });
}

void startServer();
