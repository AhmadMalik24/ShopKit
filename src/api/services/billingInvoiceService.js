import models from '../../database/models/index.js';
import { getStripe } from '../../config/stripe.js';
import { billingError } from '../../config/billing.js';
import { createBillingInvoiceService } from './billingInvoiceCore.js';
const service = createBillingInvoiceService({
  tenantById: id => models.Tenant.findByPk(id),
  checkoutExists: async (id, tenant_id, stripe_subscription_id) => !!await models.BillingCheckout.findOne({ where: { id, tenant_id, stripe_subscription_id }, attributes: ['id'] }),
  stripe: getStripe, fail: billingError,
});
export const listInvoices = (tenantId, cursor) => service.list(tenantId, cursor);
export const getInvoice = (tenantId, invoiceId) => service.detail(tenantId, invoiceId);
