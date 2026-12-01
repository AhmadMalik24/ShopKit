import { draftJson, draftJsonError } from './src/api/middleware/draftBody.js';
// server.js
import express from 'express';
import { sequelize, connectDB } from './src/database/connection/index.js';
import cors from './src/config/cors.js'
import cookieParser from 'cookie-parser';
import routes from './src/api/routes/index.js';



import billingWebhook from './src/integrations/billing/webhook.js';
import stripeWebhook from './src/integrations/stripe/webhook.js';
import setupSwagger from './src/config/swagger.js';

const app = express();
app.set('trust proxy', 1);
app.use(cors);
// Signature verification requires the exact bytes, before JSON parsing.
app.post('/api/v1/stripe/webhook', express.raw({ type: 'application/json', limit: '1mb' }), stripeWebhook);
app.post('/api/v1/billing/webhook', express.raw({ type: 'application/json', limit: '1mb' }), billingWebhook);
app.use('/api/v1/blocks/draft', draftJson, draftJsonError);
app.use(express.json());
app.use(cookieParser());
setupSwagger(app);
app.use('/api', routes);

app.get('/health', async (req, res) => {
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

const start = async () => {
  await connectDB();

  app.listen(3000, () => {
    console.log('🚀 Server running on http://localhost:3000');
  });
};

start();

