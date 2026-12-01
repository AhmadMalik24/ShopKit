const id = value => typeof value === 'string' ? value : value?.id;
export function stripeInvoiceUrl(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port && (url.hostname === 'stripe.com' || url.hostname.endsWith('.stripe.com'))) return url.href;
  } catch { /* Invalid URLs are never returned or fetched. */ }
  return null;
}
export function createBillingInvoiceService({ tenantById, checkoutExists, stripe, fail }) {
  const missing = () => fail('Subscription invoice not found', 'invoice_not_found', 404);
  async function owned(invoice, tenant, cache = new Map()) {
    if (!tenant.stripe_customer_id || id(invoice.customer) !== tenant.stripe_customer_id || invoice.status !== 'paid') return false;
    const subId = id(invoice.parent?.subscription_details?.subscription || invoice.subscription);
    if (!subId) return false;
    if (!cache.has(subId)) {
      let sub;
      try { sub = await stripe().subscriptions.retrieve(subId); }
      catch (error) { if (error.code === 'resource_missing') { cache.set(subId, false); return false; } throw error; }
      const valid = id(sub.customer) === tenant.stripe_customer_id && sub.metadata?.shopkit_action === 'store_subscription'
        && sub.metadata?.tenant_id === tenant.id && !!sub.metadata?.billing_checkout_id
        && await checkoutExists(sub.metadata.billing_checkout_id, tenant.id, subId);
      cache.set(subId, !!valid);
    }
    return cache.get(subId);
  }
  function view(invoice, storeName) {
    return {
      id: invoice.id, number: invoice.number || invoice.id, description: invoice.description || invoice.lines?.data?.[0]?.description || 'Store subscription',
      status: invoice.status, currency: invoice.currency, amountPaidCents: invoice.amount_paid, totalCents: invoice.total,
      subtotalCents: invoice.subtotal, createdAt: new Date(invoice.created * 1000).toISOString(),
      paidAt: invoice.status_transitions?.paid_at ? new Date(invoice.status_transitions.paid_at * 1000).toISOString() : null,
      storeName, customerName: invoice.customer_name || null, customerEmail: invoice.customer_email || null,
      hostedInvoiceUrl: stripeInvoiceUrl(invoice.hosted_invoice_url), hasPdf: !!stripeInvoiceUrl(invoice.invoice_pdf),
      lines: (invoice.lines?.data || []).map(line => ({ description: line.description || 'Subscription', quantity: line.quantity ?? 1, amountCents: line.amount })),
      linesHasMore: !!invoice.lines?.has_more,
    };
  }
  async function tenant(id) { const value = await tenantById(id); if (!value) throw missing(); return value; }
  async function load(tenantId, invoiceId) {
    if (!/^in_[a-zA-Z0-9]+$/.test(invoiceId)) throw missing();
    const owner = await tenant(tenantId);
    if (!owner.stripe_customer_id) throw missing();
    let invoice;
    try { invoice = await stripe().invoices.retrieve(invoiceId); }
    catch (error) { if (error.code === 'resource_missing') throw missing(); throw error; }
    if (!await owned(invoice, owner)) throw missing();
    return { invoice, owner };
  }
  return {
    async list(tenantId, cursor) {
      if (cursor && !/^in_[a-zA-Z0-9]+$/.test(cursor)) throw fail('Invalid invoice cursor', 'invalid_invoice_cursor', 400);
      const owner = await tenant(tenantId);
      if (!owner.stripe_customer_id) return { invoices: [], nextCursor: null };
      // Validate a supplied cursor belongs to this customer before using it.
      if (cursor) await load(tenantId, cursor);
      const invoices = []; const cache = new Map(); let after = cursor;
      // Skip unrelated invoices without returning their private IDs as cursors.
      for (let scan = 0; scan < 10; scan++) {
        const page = await stripe().invoices.list({ customer: owner.stripe_customer_id, status: 'paid', limit: 20, ...(after ? { starting_after: after } : {}) });
        for (const invoice of page.data) if (await owned(invoice, owner, cache)) invoices.push(view(invoice, owner.name));
        if (invoices.length || !page.has_more) return { invoices, nextCursor: page.has_more ? invoices.at(-1)?.id || null : null };
        after = page.data.at(-1)?.id;
        if (!after) return { invoices: [], nextCursor: null };
      }
      throw fail('Invoice history is taking longer to load. Please retry.', 'invoice_history_unavailable', 503);
    },
    async detail(tenantId, invoiceId) {
      const { invoice, owner } = await load(tenantId, invoiceId);
      if (invoice.lines?.has_more) invoice.lines = await stripe().invoices.listLineItems(invoice.id, { limit: 100 });
      return view(invoice, owner.name);
    },
  };
}
