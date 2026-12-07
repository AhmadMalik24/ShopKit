import helmet from 'helmet';

const isProduction = process.env.NODE_ENV === 'production';

const security = helmet({
  strictTransportSecurity: isProduction
    ? {
        maxAge: 31536000,
        includeSubDomains: false,
        preload: false,
      }
    : false,

  contentSecurityPolicy: {
    directives: {
      'upgrade-insecure-requests': isProduction ? [] : null,
    },
  },
});

export default security;

