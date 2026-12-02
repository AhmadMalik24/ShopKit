// Shared by Sequelize runtime (ESM) and migration CLI (CommonJS).
const { readFileSync } = require('node:fs');
function databaseOptions(env = process.env) {
  const flag = env.DB_SSL?.trim();
  if (flag && !['true', 'false'].includes(flag)) throw new Error('DB_SSL must be true or false');
  const sslEnabled = flag ? flag === 'true' : env.NODE_ENV === 'production';
  // pg connection-string SSL options can overwrite our verified TLS configuration.
  if (env.DATABASE_URL) {
    const url = new URL(env.DATABASE_URL);
    if (['sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'ssl'].some(key => url.searchParams.has(key))) {
      throw new Error('Remove SSL query parameters from DATABASE_URL; use DB_SSL and DB_SSL_CA_FILE instead');
    }
  }
  const ssl = sslEnabled ? { rejectUnauthorized: true } : undefined;
  if (ssl && env.DB_SSL_CA_FILE?.trim()) ssl.ca = readFileSync(env.DB_SSL_CA_FILE.trim(), 'utf8');
  return {
    dialect: 'postgres',
    logging: env.NODE_ENV === 'production' ? false : console.log,
    dialectOptions: ssl ? { ssl } : {},
  };
}
module.exports = { databaseOptions };
