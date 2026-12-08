import { createServer } from 'node:http';
import { clientIdentity } from './src/api/middleware/clientIdentity.js';
import { listen, shutdownServer, serverPort } from './src/utils/serverLifecycle.js';
import { draftJson, draftJsonError } from './src/api/middleware/draftBody.js';
// server.js
import express from 'express';
import security from './src/config/security.js';
import { sequelize, connectDB } from './src/database/connection/index.js';
import cors from './src/config/cors.js'
import cookieParser from 'cookie-parser';
import routes from './src/api/routes/index.js';



import billingWebhook from './src/integrations/billing/webhook.js';
import stripeWebhook from './src/integrations/stripe/webhook.js';
import setupSwagger from './src/config/swagger.js';

const app = express();
let shuttingDown = false;
app.set('trust proxy', 1);
app.use(security);
app.use(cors);
app.use(clientIdentity);
// Signature verification requires the exact bytes, before JSON parsing.
app.post('/api/v1/stripe/webhook', express.raw({ type: 'application/json', limit: '1mb' }), stripeWebhook);
app.post('/api/v1/billing/webhook', express.raw({ type: 'application/json', limit: '1mb' }), billingWebhook);
app.use('/api/v1/blocks/draft', draftJson, draftJsonError);
app.use(express.json());
app.use(cookieParser());
setupSwagger(app);
app.use('/api', routes);

app.get('/health', async (req, res) => {
  if (shuttingDown) return res.status(503).json({ status: 'draining' });
  const health = {
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    checks: {},
  };

  try {
    await sequelize.authenticate();
    health.checks.database = 'ok';
  } catch (err) {
    health.checks.database = 'error';
    health.status = 'degraded';
  }

  const statusCode = health.status === 'ok' ? 200 : 503;
  res.status(statusCode).json(health);
});

let server;
let stopping;
async function stop(signal) {
  if (stopping) return stopping;
  shuttingDown = true;
  console.log('Server draining', { signal });
  stopping = shutdownServer(server, () => sequelize.close()).then(() => {
    console.log('Server stopped');
    process.exitCode = 0;
  }).catch(error => {
    console.error('Server shutdown failed', { type: error.name });
    process.exit(1);
  });
  return stopping;
}

try {
  const port = serverPort();
  await connectDB();
  server = createServer(app);
  await listen(server, port);
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  console.log(`Server running on port ${port}`);
} catch (error) {
  console.error('Server startup failed', { type: error.name });
  await sequelize.close();
  process.exitCode = 1;
}
