import databaseConfig from '../options.cjs';
const { databaseOptions } = databaseConfig;
// src/database/connection/index.js
import pkg from 'sequelize';
const { Sequelize } = pkg;
import dotenv from 'dotenv';

dotenv.config();

const sequelize = new Sequelize(process.env.DATABASE_URL, {
  ...databaseOptions(),
  pool: {
    max: 5,
    min: 0,
    acquire: 30000,
    idle: 10000,
  },
});

const connectDB = async () => {
  try {
    await sequelize.authenticate();
    console.log('✅ Connected to the database via Sequelize');
  } catch (error) {
    console.error('Database connection failed', { type: error.name });
    throw error;
  }
};

export { sequelize, connectDB };
export default sequelize;