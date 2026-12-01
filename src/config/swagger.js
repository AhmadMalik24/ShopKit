import swaggerUi from 'swagger-ui-express';
import openapi from './openapi.js';

export default function setupSwagger(app) {
  app.get('/api-docs/openapi.json', (req, res) => res.json(openapi));
  app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(openapi, {
    customSiteTitle: 'ShopKit API documentation',
    swaggerOptions: {
      withCredentials: true,
      persistAuthorization: false,
      validatorUrl: null,
      displayRequestDuration: true,
    },
  }));
}
