require('dotenv').config();
const { databaseOptions } = require('./options.cjs');
const baseConfig = { url: process.env.DATABASE_URL, ...databaseOptions() };
module.exports = { development: baseConfig, production: baseConfig, test: baseConfig };
