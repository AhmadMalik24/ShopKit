import dashboardRoutes from './dashboardRoutes.js';
// src/api/routes/v1/index.js
import express from 'express';
import authRoutes from './authRoutes.js';
import templateRoutes from './templateRoutes.js';
import tenantRoutes from './tenantRoutes.js';
import blockRoutes from './blockRoutes.js';
import publicRoutes from './publicRoutes.js';
import productRoutes from './productRoutes.js';
import orderRoutes from './orderRoutes.js';
import uploadRoutes from './uploadRoutes.js';
import oauthRoutes from './oauthRoutes.js';

import stripeRoutes from './stripeRoutes.js';

import billingRoutes from './billingRoutes.js';
const router = express.Router();
router.use('/dashboard', dashboardRoutes);
router.use('/billing', billingRoutes);
router.use('/stripe', stripeRoutes);

router.use('/auth', authRoutes);
router.use('/auth', oauthRoutes);
router.use('/templates', templateRoutes);
router.use('/tenants', tenantRoutes);
router.use('/blocks', blockRoutes);
router.use('/public', publicRoutes);
router.use('/products', productRoutes);
router.use('/orders', orderRoutes);
router.use('/tenants', tenantRoutes);
router.use('/uploads', uploadRoutes);
export default router;