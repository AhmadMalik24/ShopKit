// src/database/models/index.js
import pkg from 'sequelize';
const { DataTypes } = pkg;
import sequelize from '../connection/index.js';

import User from './User.js';
import Tenant from './Tenant.js';
import RefreshToken from './RefreshToken.js';
import Template from './Template.js';
import Block from './Block.js';
import Product from './Product.js';
import Order from './Order.js';
import OrderItem from './OrderItem.js';
import StripeAccount from './StripeAccount.js';
import WalletPayment from './WalletPayment.js';
import BankAccount from './BankAccount.js';
import Withdrawal from './Withdrawal.js';
import WalletEntry from './WalletEntry.js';
import StripeEvent from './StripeEvent.js';
import Payment from './Payment.js';
import OrderPaymentAttempt from './OrderPaymentAttempt.js';
import BillingCheckout from './BillingCheckout.js';
import BillingEvent from './BillingEvent.js';
import BillingCheckoutKey from './BillingCheckoutKey.js';
import StoreDraft from './StoreDraft.js';
import StoreDraftSave from './StoreDraftSave.js';
import BillingWebhookDelivery from './BillingWebhookDelivery.js';
const models = {
  StoreDraft, StoreDraftSave, BillingWebhookDelivery,
  BillingCheckoutKey,
  BillingCheckout, BillingEvent,
  Payment, OrderPaymentAttempt,
  StripeAccount, WalletPayment, BankAccount, Withdrawal, WalletEntry, StripeEvent,
  User,
  Tenant,
  Template,
  Block,
  Product,
  Order,
  OrderItem,
  RefreshToken,
};

Object.keys(models).forEach((modelName) => {
  if (models[modelName].associate) {
    models[modelName].associate(models);
  }
});

export { sequelize, DataTypes };
export default models;