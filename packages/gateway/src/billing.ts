import Stripe from 'stripe';

/**
 * Billing and entitlement layer for GRC_Claw gateway.
 *
 * Design principles:
 * - Backward compatible: when STRIPE_SECRET_KEY is unset, runs in demo mode
 *   where all entitlements are granted (existing deployments keep working).
 * - Multi-tenant: each tenant maps to one Stripe customer + subscription.
 * - Feature-gated: entitlements are checked per-tenant, per-feature.
 * - Webhook-driven: Stripe events update local subscription state.
 */

export type SubscriptionTier = 'free' | 'pro' | 'enterprise';

export interface SubscriptionRecord {
  tenantId: string;
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  tier: SubscriptionTier;
  status: 'active' | 'past_due' | 'canceled' | 'incomplete' | 'incomplete_expired' | 'trialing';
  currentPeriodEnd?: string;
  cancelAtPeriodEnd: boolean;
  updatedAt: string;
}

export interface EntitlementCheck {
  feature: string;
  allowed: boolean;
  tier: SubscriptionTier;
  reason?: string;
}

export interface BillingConfig {
  stripeSecretKey?: string;
  webhookSecret?: string;
  successUrl?: string;
  cancelUrl?: string;
  baseUrl: string;
}

// ┌─────────────────────────────────────────────────────────────────────┐
// │ Tier / feature definitions                                          │
// └─────────────────────────────────────────────────────────────────────┘

const TIER_FEATURES: Record<SubscriptionTier, string[]> = {
  free: [
    'frameworks:read',
    'evidence:read',
    'policies:read',
    'controls:read',
    'dashboard:realtime',
    'agent:invoke:read',
  ],
  pro: [
    'frameworks:read',
    'frameworks:write',
    'evidence:read',
    'evidence:write',
    'policies:read',
    'policies:write',
    'policies:approve',
    'controls:read',
    'controls:write',
    'dashboard:realtime',
    'dashboard:alerts',
    'agent:invoke:read',
    'agent:invoke:write',
    'agent:policy-firewall',
    'audit:trail',
    'integrations:connect',
    'marketplace:packs',
  ],
  enterprise: [
    '*', // all features
  ],
};

const TIER_LIMITS: Record<SubscriptionTier, { apiRatePerMinute: number; maxTenants: number; maxAgents: number }> = {
  free: { apiRatePerMinute: 60, maxTenants: 1, maxAgents: 5 },
  pro: { apiRatePerMinute: 600, maxTenants: 5, maxAgents: 50 },
  enterprise: { apiRatePerMinute: 6000, maxTenants: 50, maxAgents: 500 },
};

export { TIER_LIMITS, TIER_FEATURES };

// ┌─────────────────────────────────────────────────────────────────────┐
// │ Stripe client                                                       │
// └─────────────────────────────────────────────────────────────────────┘

let stripeClient: Stripe | null = null;
let stripeConfig: BillingConfig | null = null;

export function initBilling(config: BillingConfig): void {
  stripeConfig = config;
  if (config.stripeSecretKey) {
    stripeClient = new Stripe(config.stripeSecretKey, {
      apiVersion: '2025-02-24.acacia',
      typescript: true,
    });
  } else {
    stripeClient = null;
  }
}

export function getStripe(): Stripe | null {
  return stripeClient;
}

export function isBillingEnabled(): boolean {
  return stripeClient !== null && stripeConfig !== null;
}

// ┌─────────────────────────────────────────────────────────────────────┐
// │ In-memory subscription store                                        │
// │ (falls back to PostgreSQL when available in future iterations)      │
// └─────────────────────────────────────────────────────────────────────┘

const subscriptions = new Map<string, SubscriptionRecord>();
const customers = new Map<string, string>(); // tenantId -> stripeCustomerId

function emptySubscription(tenantId: string): SubscriptionRecord {
  return {
    tenantId,
    tier: 'free',
    status: 'active',
    cancelAtPeriodEnd: false,
    updatedAt: new Date().toISOString(),
  };
}

export function getSubscription(tenantId: string): SubscriptionRecord {
  const existing = subscriptions.get(tenantId);
  if (existing) return existing;
  const fresh = emptySubscription(tenantId);
  subscriptions.set(tenantId, fresh);
  return fresh;
}

export function setSubscription(tenantId: string, partial: Partial<SubscriptionRecord>): SubscriptionRecord {
  const current = getSubscription(tenantId);
  const updated: SubscriptionRecord = {
    ...current,
    ...partial,
    tenantId,
    updatedAt: new Date().toISOString(),
  };
  subscriptions.set(tenantId, updated);
  return updated;
}

export function getCustomerId(tenantId: string): string | undefined {
  return customers.get(tenantId);
}

export function setCustomerId(tenantId: string, stripeCustomerId: string): void {
  customers.set(tenantId, stripeCustomerId);
}

// ┌─────────────────────────────────────────────────────────────────────┐
// │ Entitlement engine                                                  │
// └─────────────────────────────────────────────────────────────────────┘

function tierAllows(tier: SubscriptionTier, feature: string): boolean {
  const features = TIER_FEATURES[tier];
  if (features.includes('*')) return true;
  // Exact match or wildcard prefix match (e.g. "agent:invoke:*")
  if (features.includes(feature)) return true;
  const wildcard = feature.replace(/:.*$/, ':*');
  if (features.includes(wildcard)) return true;
  return false;
}

export function checkEntitlement(tenantId: string, feature: string): EntitlementCheck {
  const sub = getSubscription(tenantId);
  const allowed = isBillingEnabled()
    ? tierAllows(sub.tier, feature) && sub.status === 'active'
    : true; // demo mode: all features granted

  return {
    feature,
    allowed,
    tier: sub.tier,
    reason: allowed
      ? undefined
      : `Feature "${feature}" requires a paid plan. Current tier: ${sub.tier}.`,
  };
}

export function requireEntitlement(feature: string) {
  return function entitlementMiddleware(tenantId: string): EntitlementCheck {
    return checkEntitlement(tenantId, feature);
  };
}

export function getTierLimits(tier: SubscriptionTier) {
  return TIER_LIMITS[tier];
}

// ┌─────────────────────────────────────────────────────────────────────┐
// │ Stripe customer + subscription operations                           │
// └─────────────────────────────────────────────────────────────────────┘

export async function ensureStripeCustomer(tenantId: string, tenantEmail?: string): Promise<string> {
  const existing = getCustomerId(tenantId);
  if (existing && stripeClient) return existing;

  if (!stripeClient) {
    throw new Error('Billing not configured: STRIPE_SECRET_KEY is not set');
  }

  const customer = await stripeClient.customers.create({
    email: tenantEmail,
    metadata: { grc_claw_tenant_id: tenantId },
  });
  setCustomerId(tenantId, customer.id);
  return customer.id;
}

export async function createCheckoutSession(
  tenantId: string,
  tier: SubscriptionTier,
  baseUrl: string,
): Promise<{ sessionId: string; url: string }> {
  if (!stripeClient || !stripeConfig) {
    throw new Error('Billing not configured: STRIPE_SECRET_KEY is not set');
  }

  const customerId = await ensureStripeCustomer(tenantId);

  const priceIds: Record<SubscriptionTier, string> = {
    free: process.env.STRIPE_PRICE_FREE || 'price_free_placeholder',
    pro: process.env.STRIPE_PRICE_PRO || 'price_pro_placeholder',
    enterprise: process.env.STRIPE_PRICE_ENTERPRISE || 'price_enterprise_placeholder',
  };

  const priceId = priceIds[tier];
  if (!priceId || priceId.endsWith('_placeholder')) {
    throw new Error(`No Stripe price configured for tier "${tier}". Set STRIPE_PRICE_${tier.toUpperCase()}.`);
  }

  const session = await stripeClient.checkout.sessions.create({
    customer: customerId,
    mode: 'subscription',
    payment_method_types: ['card'],
    line_items: [{ price: priceId, quantity: 1 }],
    success_url: stripeConfig.successUrl || `${baseUrl}/api/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: stripeConfig.cancelUrl || `${baseUrl}/api/billing/cancel`,
    metadata: { grc_claw_tenant_id: tenantId, tier },
    subscription_data: {
      metadata: { grc_claw_tenant_id: tenantId, tier },
    },
  });

  if (!session.url) {
    throw new Error('Stripe checkout session created without URL');
  }

  return { sessionId: session.id, url: session.url };
}

export async function createCustomerPortalSession(
  tenantId: string,
  baseUrl: string,
): Promise<{ url: string }> {
  if (!stripeClient) {
    throw new Error('Billing not configured: STRIPE_SECRET_KEY is not set');
  }

  const customerId = getCustomerId(tenantId);
  if (!customerId) {
    throw new Error('No Stripe customer found for tenant');
  }

  const session = await stripeClient.billingPortal.sessions.create({
    customer: customerId,
    return_url: `${baseUrl}/api/billing/portal-return`,
  });

  return { url: session.url };
}

// ┌─────────────────────────────────────────────────────────────────────┐
// │ Webhook handling                                                    │
// └─────────────────────────────────────────────────────────────────────┘

export interface WebhookEvent {
  type: string;
  tenantId?: string;
  tier?: SubscriptionTier;
  status?: SubscriptionRecord['status'];
}

export async function handleStripeWebhook(
  payload: string | Buffer,
  signature: string,
): Promise<WebhookEvent> {
  if (!stripeClient || !stripeConfig?.webhookSecret) {
    throw new Error('Billing not configured for webhooks');
  }

  const event = stripeClient.webhooks.constructEvent(payload, signature, stripeConfig.webhookSecret);

  let tenantId: string | undefined;
  let tier: SubscriptionTier | undefined;
  let status: SubscriptionRecord['status'] | undefined;

  // Extract tenant ID from event metadata
  const metadata = (event.data.object as unknown as Record<string, string | undefined>).metadata as
    | Record<string, string>
    | undefined;
  tenantId = metadata?.['grc_claw_tenant_id'];

  switch (event.type) {
    case 'checkout.session.completed': {
      const sessionObj = event.data.object as unknown as Record<string, string | undefined>;
      const subId = sessionObj.subscription;
      if (!subId) break;
      const subscription = await stripeClient.subscriptions.retrieve(subId);
      const subTier = (subscription.metadata.tier as SubscriptionTier) || 'free';
      const customerId = (subscription.customer as string | null) || metadata?.stripe_customer_id;
      if (!tenantId) break;
      if (customerId) setCustomerId(tenantId, customerId);
      setSubscription(tenantId, {
        stripeCustomerId: customerId ?? undefined,
        stripeSubscriptionId: subId,
        tier: subTier,
        status: subscription.status as SubscriptionRecord['status'],
        currentPeriodEnd: new Date(
          (subscription.current_period_end as number) * 1000,
        ).toISOString(),
        cancelAtPeriodEnd: subscription.cancel_at_period_end,
      });
      tier = subTier;
      status = subscription.status as SubscriptionRecord['status'];
      break;
    }
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      const subscription = event.data.object as unknown as Stripe.Subscription;
      const subTier = (subscription.metadata.tier as SubscriptionTier) || 'free';
      const customerId = subscription.customer as string | null;
      // Reverse-lookup tenant from customerId
      let foundTenantId = tenantId;
      if (!foundTenantId && customerId) {
        for (const [tid, cid] of customers.entries()) {
          if (cid === customerId) {
            foundTenantId = tid;
            break;
          }
        }
      }
      if (foundTenantId && customerId) {
        setSubscription(foundTenantId, {
          stripeCustomerId: customerId,
          stripeSubscriptionId: subscription.id,
          tier: subTier,
          status: subscription.status as SubscriptionRecord['status'],
          currentPeriodEnd: new Date(
            subscription.current_period_end * 1000,
          ).toISOString(),
          cancelAtPeriodEnd: subscription.cancel_at_period_end,
        });
        tenantId = foundTenantId;
        tier = subTier;
        status = subscription.status as SubscriptionRecord['status'];
      }
      break;
    }
    default:
      // Unhandled event types are acknowledged but not acted on
      break;
  }

  return { type: event.type, tenantId, tier, status };
}

// ┌─────────────────────────────────────────────────────────────────────┐
// │ Admin overrides (for support / direct management)                   │
// └─────────────────────────────────────────────────────────────────────┘

export function setSubscriptionTier(tenantId: string, tier: SubscriptionTier): SubscriptionRecord {
  return setSubscription(tenantId, { tier, status: 'active' });
}

export function listSubscriptions(): SubscriptionRecord[] {
  return Array.from(subscriptions.values());
}