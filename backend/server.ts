import 'dotenv/config';
import {
  createApiApp,
  hasStandaloneCatalogConfig,
  warmUpstreamCatalogOnBoot,
} from '../server-core.js';

const BACKEND_PORT = Number(process.env.BACKEND_PORT || process.env.PORT) || 3001;

const app = createApiApp({ port: BACKEND_PORT });

app.listen(BACKEND_PORT, '0.0.0.0', () => {
  console.log(`[FlixBox] Standalone Backend API listening on http://0.0.0.0:${BACKEND_PORT}`);
  if (!hasStandaloneCatalogConfig()) {
    warmUpstreamCatalogOnBoot();
  }
});
