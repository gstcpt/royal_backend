import * as crypto from 'node:crypto';
import { ParamBuilder } from 'capi-param-builder-nodejs';

export type MetaOrderStage = 'PENDING' | 'CONFIRMED' | 'DELIVERED' | 'CANCELLED';

export interface MetaCapiEventInput {
  eventName:
    | 'PageView'
    | 'ViewContent'
    | 'AddToCart'
    | 'AddToWishlist'
    | 'InitiateCheckout'
    | 'Purchase'
    | 'OrderPending'
    | 'OrderConfirmed'
    | 'OrderDelivered'
    | 'OrderCancelled'
    | string;
  eventId?: string;
  eventSourceUrl?: string;
  clientIp?: string;
  userAgent?: string;
  email?: string;
  phone?: string;
  firstName?: string;
  lastName?: string;
  value?: number;
  currency?: string;
  contentIds?: string[];
  contentName?: string;
  orderId?: string;
  testEventCodeOverride?: string;
  fbp?: string;
  fbc?: string;
  externalId?: string;
  city?: string;
  state?: string;
  zip?: string;
  country?: string;
  numItems?: number;
  contents?: Array<{ id: string; quantity: number; item_price?: number }>;
}

export interface MetaCapiDispatchResult {
  sent: boolean;
  skippedReason?: string;
  eventsReceived?: number;
  fbtraceId?: string;
  error?: string;
}

/**
 * Detects whether a verification field accidentally holds a Meta Graph / Conversions API
 * access token (starts with `EAA...` or unusually long opaque credential) rather than a short
 * DNS / HTML meta verification string.
 */
export function isLikelyMetaAccessToken(raw: unknown): boolean {
  const s = String(raw || '').trim();
  if (!s) return false;
  return /^EAA[A-Za-z0-9]{12,}/i.test(s) || s.length > 96;
}

/**
 * Produces a strictly public-safe snapshot of `sys.marketingPixels` for anonymous HTML/JSON endpoints:
 * omits CAPI secrets, test codes, and prevents accidental token exposure in verification meta tags.
 */
export function sanitizePublicMarketingPixelsConfig(raw: Record<string, any> | null | undefined) {
  const src = raw && typeof raw === 'object' ? { ...raw } : {};
  const rawVerification = String(src.facebookDomainVerification || '').trim();
  const safeVerification = isLikelyMetaAccessToken(rawVerification) ? '' : rawVerification;
  const metaCapiConfigured = Boolean(src.metaCapiEnabled && String(src.metaCapiAccessToken || '').trim());

  delete src.metaCapiAccessToken;
  delete src.metaTestEventCode;
  delete src.metaCatalogFeedToken;
  delete src.metaCatalogAccessToken;

  return {
    ...src,
    facebookDomainVerification: safeVerification,
    metaCapiEnabled: metaCapiConfigured,
    metaPurchaseTrigger:
      src.metaPurchaseTrigger === 'ON_CONFIRMED' ? 'ON_CONFIRMED' : 'ON_ORDER_SUBMIT',
  };
}

/**
 * Validates and preserves only authentic, unmodified Meta `_fbc` click cookies
 * (`fb.<version>.<creation_time_ms>.<mixed_case_fbclid>[.<param_builder_appendix>]`).
 * Rejects placeholder strings (`fbclid`), malformed tokens, or lowercased corruptions
 * so Meta CAPI never logs "Server sending modified fbclid value in fbc parameter".
 */
export function sanitizeValidMetaFbc(raw?: string | null): string | undefined {
  const val = String(raw || '').trim();
  if (!val) return undefined;
  const match = val.match(
    /^fb\.(\d+)\.(\d{10,16})\.([A-Za-z0-9_-]{8,512})(?:\.([A-Za-z0-9_-]{2,16}))?$/,
  );
  if (!match) return undefined;
  const clickId = match[3];
  if (/^(fbclid|clickid|null|undefined|test|testing|true|false)$/i.test(clickId)) {
    return undefined;
  }
  if (!/[A-Z]/.test(clickId) || !/[a-z]/.test(clickId)) {
    return undefined;
  }
  return val;
}

/**
 * Validates authentic Meta `_fbp` browser cookies (4-segment standard or 5-segment Parameter Builder).
 */
export function sanitizeValidMetaFbp(raw?: string | null): string | undefined {
  const val = String(raw || '').trim();
  if (!val) return undefined;
  return /^fb\.\d+\.\d{10,16}\.\d{5,}(?:\.[A-Za-z0-9_-]{2,16})?$/.test(val)
    ? val
    : undefined;
}

function isPlaceholderClickId(raw?: string | null): boolean {
  const s = String(raw || '').trim();
  return !s || /^(fbclid|clickid|null|undefined|test|testing|true|false)$/i.test(s);
}

export function parseCookieHeader(cookieHeader?: string | null): Record<string, string> {
  const cookies: Record<string, string> = {};
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    if (!key || !rawVal) continue;
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

/**
 * Extracts validated `fbc`, `fbp`, IP, UA, and referer using Meta's official
 * `capi-param-builder-nodejs` SDK without altering case or truncating `fbclid`.
 */
export function extractMetaRequestContext(
  req: any,
  canonicalOrigin = 'https://royalelectro.tn',
): {
  clientIp: string;
  userAgent: string;
  refererUrl: string;
  fbp?: string;
  fbc?: string;
  externalId?: string;
} {
  const forwarded = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  const clientIp = String(
    req?.headers?.['cf-connecting-ip'] ||
      forwarded ||
      req?.headers?.['x-real-ip'] ||
      req?.ip ||
      '',
  ).trim();
  const userAgent = String(req?.headers?.['user-agent'] || '');
  const refererUrl = String(req?.headers?.referer || req?.headers?.origin || '');
  const cookies = parseCookieHeader(req?.headers?.cookie);

  if (cookies._fbc && !sanitizeValidMetaFbc(cookies._fbc)) {
    delete cookies._fbc;
  }

  const queryObj: Record<string, string> = {};
  if (req?.query && typeof req.query === 'object') {
    for (const [k, v] of Object.entries(req.query)) {
      if (typeof v === 'string' && v.trim()) {
        queryObj[k] = v;
      }
    }
  }
  if (queryObj.fbclid && isPlaceholderClickId(queryObj.fbclid)) {
    delete queryObj.fbclid;
  }

  let domain = 'royalelectro.tn';
  try {
    domain = new URL(canonicalOrigin).hostname.replace(/^www\./, '') || domain;
  } catch {
    // Keep default domain
  }
  let host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').trim();
  if (!host || /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host)) {
    host = domain;
  }

  let safeReferer: string | null = refererUrl || null;
  if (safeReferer) {
    try {
      const refUrl = new URL(safeReferer);
      const refFbclid = refUrl.searchParams.get('fbclid');
      if (refFbclid && isPlaceholderClickId(refFbclid)) {
        refUrl.searchParams.delete('fbclid');
        safeReferer = refUrl.toString();
      }
    } catch {
      // Keep original referer string
    }
  }

  let fbc = sanitizeValidMetaFbc(cookies._fbc);
  let fbp = sanitizeValidMetaFbp(cookies._fbp);
  const externalId = String(cookies._royal_xid || '').trim() || undefined;
  try {
    const builder = new ParamBuilder([domain]);
    builder.processRequest(
      host,
      queryObj,
      cookies,
      safeReferer,
      forwarded || clientIp || null,
      req?.ip || null,
    );
    fbc = sanitizeValidMetaFbc(builder.getFbc()) || fbc;
    fbp = sanitizeValidMetaFbp(builder.getFbp()) || fbp;
  } catch {
    // Non-blocking ParamBuilder fallback
  }

  return {
    clientIp,
    userAgent,
    refererUrl,
    ...(fbp ? { fbp } : {}),
    ...(fbc ? { fbc } : {}),
    ...(externalId ? { externalId } : {}),
  };
}

function sha256Normalized(value?: string | null): string | undefined {
  const clean = String(value || '').trim().toLowerCase();
  if (!clean) return undefined;
  return crypto.createHash('sha256').update(clean).digest('hex');
}

function normalizePhoneHash(phone?: string | null): string | undefined {
  let digits = String(phone || '').replace(/\D+/g, '');
  if (!digits) return undefined;
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  }
  const withCountry = digits.length === 8 ? `216${digits}` : digits;
  return crypto.createHash('sha256').update(withCountry).digest('hex');
}

/**
 * Sends a server-side event to Meta Conversions API (Graph API v21.0) with hashed PII
 * and browser `event_id` deduplication. Never throws; returns diagnostic status.
 */
export async function sendMetaCapiEvent(
  pixelsCfg: Record<string, any> | null | undefined,
  input: MetaCapiEventInput,
): Promise<MetaCapiDispatchResult> {
  const cfg = pixelsCfg && typeof pixelsCfg === 'object' ? pixelsCfg : {};
  if (!cfg.metaPixelEnabled || !cfg.metaCapiEnabled) {
    return { sent: false, skippedReason: 'CAPI_DISABLED' };
  }

  const pixelId = String(cfg.metaPixelId || '').trim();
  const accessToken = String(cfg.metaCapiAccessToken || '').trim();
  if (!pixelId || !accessToken) {
    return { sent: false, skippedReason: 'MISSING_PIXEL_OR_TOKEN' };
  }

  const userData: Record<string, any> = {};
  const em = sha256Normalized(input.email);
  const ph = normalizePhoneHash(input.phone);
  const fn = sha256Normalized(input.firstName);
  const ln = sha256Normalized(input.lastName);
  if (em) userData.em = [em];
  if (ph) userData.ph = [ph];
  if (fn) userData.fn = [fn];
  if (ln) userData.ln = [ln];
  if (input.clientIp && !/^(127\.|::1|::ffff:127\.)/.test(input.clientIp)) {
    userData.client_ip_address = input.clientIp.split(',')[0].trim();
  }
  if (input.userAgent) {
    userData.client_user_agent = input.userAgent.slice(0, 500);
  }
  const normGeo = (v?: string) => String(v || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
  const ct = normGeo(input.city);
  const st = normGeo(input.state);
  const zp = String(input.zip || '').replace(/\s+/g, '').toLowerCase();
  const country = normGeo(input.country || 'tn').slice(0, 2) || 'tn';
  if (ct) userData.ct = [crypto.createHash('sha256').update(ct).digest('hex')];
  if (st) userData.st = [crypto.createHash('sha256').update(st).digest('hex')];
  if (zp) userData.zp = [crypto.createHash('sha256').update(zp).digest('hex')];
  userData.country = [crypto.createHash('sha256').update(country).digest('hex')];
  const xid = sha256Normalized(input.externalId);
  if (xid) userData.external_id = [xid];
  const validFbp = sanitizeValidMetaFbp(input.fbp);
  if (validFbp) userData.fbp = validFbp;
  const validFbc = sanitizeValidMetaFbc(input.fbc);
  if (validFbc) userData.fbc = validFbc;

  const customData: Record<string, any> = {};
  if (input.value !== undefined && Number.isFinite(Number(input.value))) {
    customData.value = Number(input.value);
    customData.currency = input.currency || 'TND';
  }
  if (Array.isArray(input.contentIds) && input.contentIds.length > 0) {
    customData.content_ids = input.contentIds.map(String).slice(0, 50);
    customData.content_type = 'product';
  }
  if (input.contentName) {
    customData.content_name = String(input.contentName).slice(0, 200);
  }
  if (input.orderId) {
    customData.order_id = String(input.orderId);
  }
  if (Array.isArray(input.contents) && input.contents.length > 0) {
    customData.contents = input.contents.slice(0, 50);
    customData.num_items = input.numItems ?? input.contents.reduce((s, c) => s + Number(c.quantity || 0), 0);
  }

  // event_source_url must ALWAYS be on the shop domain (never fb.com / l.facebook.com referers)
  const fallbackOrigin = String(cfg.canonicalBaseUrl || 'https://royalelectro.tn').trim().replace(/\/+$/, '');
  let eventSourceUrl: string | undefined = fallbackOrigin || undefined;
  if (input.eventSourceUrl && /^https?:\/\//i.test(input.eventSourceUrl)) {
    try {
      const u = new URL(input.eventSourceUrl);
      const shopHost = new URL(fallbackOrigin).host.replace(/^www\./, '');
      if (u.host.replace(/^www\./, '') === shopHost) eventSourceUrl = u.toString();
      else eventSourceUrl = `${fallbackOrigin}${u.pathname.startsWith('/articles') || u.pathname.startsWith('/checkout') ? u.pathname : '/'}`;
    } catch {
      // keep fallback origin
    }
  }

  const resolvedEventId = String(
    input.eventId ||
      `royal_${String(input.eventName || 'event')
        .toLowerCase()
        .replace(/[^a-z0-9]/g, '')}_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`,
  ).slice(0, 128);

  const eventPayload: Record<string, any> = {
    event_name: input.eventName,
    event_time: Math.floor(Date.now() / 1000),
    action_source: 'website',
    event_id: resolvedEventId,
    ...(eventSourceUrl ? { event_source_url: eventSourceUrl } : {}),
    user_data: userData,
    ...(Object.keys(customData).length > 0 ? { custom_data: customData } : {}),
  };

  const testCode = String(input.testEventCodeOverride || cfg.metaTestEventCode || '').trim();
  const body: Record<string, any> = {
    data: [eventPayload],
    ...(testCode ? { test_event_code: testCode } : {}),
  };

  try {
    const endpoint = `https://graph.facebook.com/v21.0/${encodeURIComponent(pixelId)}/events?access_token=${encodeURIComponent(accessToken)}`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok || json?.error) {
      return {
        sent: false,
        error: json?.error?.message || `Meta Graph API HTTP ${res.status}`,
      };
    }
    return {
      sent: true,
      eventsReceived: Number(json?.events_received ?? 1),
      fbtraceId: json?.fbtrace_id ? String(json.fbtrace_id) : undefined,
    };
  } catch (err: any) {
    return {
      sent: false,
      error: err?.message || 'Meta CAPI network timeout',
    };
  }
}

const REAL_CONFIRMED_SALE_STATUSES = new Set<string>([
  'CONFIRMED',
  'PROCESSING',
  'PREPARING',
  'READY_FOR_SHIPMENT',
  'SHIPPED',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
]);

const STAGE_CUSTOM_EVENT_CONFIG: Record<
  MetaOrderStage,
  { eventName: 'OrderPending' | 'OrderConfirmed' | 'OrderDelivered' | 'OrderCancelled'; prefix: string }
> = {
  PENDING: { eventName: 'OrderPending', prefix: 'order_pending' },
  CONFIRMED: { eventName: 'OrderConfirmed', prefix: 'order_confirmed' },
  DELIVERED: { eventName: 'OrderDelivered', prefix: 'order_delivered' },
  CANCELLED: { eventName: 'OrderCancelled', prefix: 'order_cancelled' },
};

/**
 * Maps an internal OrderStatus string to its Meta lifecycle stage milestone.
 */
export function mapOrderStatusToMetaStage(status?: string | null): MetaOrderStage | null {
  const s = String(status || '').trim().toUpperCase();
  if (!s) return null;
  if (s === 'PENDING') return 'PENDING';
  if (s === 'DELIVERED') return 'DELIVERED';
  if (s === 'CANCELLED' || s === 'REFUNDED') return 'CANCELLED';
  if (REAL_CONFIRMED_SALE_STATUSES.has(s)) return 'CONFIRMED';
  return null;
}

async function loadMetaDispatchContext(prisma: any): Promise<{
  blockedByConsent: boolean;
  pixCfg: Record<string, any> | null;
}> {
  const [consentRow, pixSetting] = await Promise.all([
    prisma.settings.findUnique({ where: { key: 'sys.consentSettings' } }),
    prisma.settings.findUnique({ where: { key: 'sys.marketingPixels' } }),
  ]);

  let consentCfg: Record<string, any> = {};
  try {
    consentCfg = consentRow?.value ? JSON.parse(consentRow.value) : {};
  } catch {
    consentCfg = {};
  }
  const bannerActive =
    consentCfg?.enabled !== false &&
    consentCfg?.functions?.blockPixelsUntilConsent !== false;

  let pixCfg: Record<string, any> | null = null;
  try {
    pixCfg = pixSetting?.value ? JSON.parse(pixSetting.value) : null;
  } catch {
    pixCfg = null;
  }

  return { blockedByConsent: bannerActive, pixCfg };
}

function buildOrderMetaCapiInput(
  o: any,
  eventName: string,
  eventId: string,
): MetaCapiEventInput {
  const gd = (o.guestData && typeof o.guestData === 'object' ? o.guestData : {}) as Record<string, any>;
  const ctx = gd.metaCtx || {};
  const addr = (o.shippingAddressJson && typeof o.shippingAddressJson === 'object'
    ? o.shippingAddressJson
    : {}) as Record<string, any>;
  const [gFirst, ...gRest] = String(o.guestName || '').trim().split(/\s+/);

  return {
    eventName,
    eventId,
    eventSourceUrl: ctx.sourceUrl || undefined,
    clientIp: ctx.clientIp || undefined,
    userAgent: ctx.userAgent || undefined,
    fbp: ctx.fbp || undefined,
    fbc: ctx.fbc || undefined,
    externalId: ctx.externalId || o.customerId || o.guestPhone || o.guestEmail || o.reference,
    email: o.guestEmail || o.customer?.email || addr.email,
    phone: o.guestPhone || o.customer?.phone || addr.phone,
    firstName: o.customer?.firstName || addr.firstName || gFirst,
    lastName: o.customer?.lastName || addr.lastName || gRest.join(' '),
    city: addr.city,
    state: addr.state,
    zip: addr.postalCode,
    country: addr.country || 'TN',
    value: Number(o.totalAmount),
    currency: 'TND',
    contentIds: (o.items || []).map((it: any) => it.productId).filter(Boolean),
    contents: (o.items || [])
      .filter((it: any) => it.productId)
      .map((it: any) => ({
        id: it.productId,
        quantity: Number(it.quantity || 1),
        item_price: Number(it.unitPrice || 0),
      })),
    orderId: o.reference,
  };
}

const orderMetaDispatchLocks = new Map<string, Promise<any>>();

async function withOrderMetaLock<T>(orderId: string, fn: () => Promise<T>): Promise<T> {
  const prev = orderMetaDispatchLocks.get(orderId) || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((res) => {
    release = res;
  });
  const chained = prev.catch(() => undefined).then(() => gate);
  orderMetaDispatchLocks.set(orderId, chained);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (orderMetaDispatchLocks.get(orderId) === chained) {
      orderMetaDispatchLocks.delete(orderId);
    }
  }
}

async function dispatchConfirmedOrderMetaPurchaseUnlocked(
  prisma: any,
  orderId: string,
  allowPendingStatus = false,
): Promise<MetaCapiDispatchResult | null> {
  if (!prisma?.order?.findUnique) return null;
  const o: any = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: true, customer: true },
  });
  if (!o || o.isDeleted) {
    return null;
  }
  const st = String(o.status || '').trim().toUpperCase();
  if (st === 'CANCELLED' || st === 'REFUNDED') {
    return null;
  }
  if (!allowPendingStatus && !REAL_CONFIRMED_SALE_STATUSES.has(st)) {
    return null;
  }

  const gd = (o.guestData && typeof o.guestData === 'object' ? o.guestData : {}) as Record<string, any>;
  if (gd.metaPurchaseSentAt) {
    return null;
  }

  const ctx = gd.metaCtx || {};
  const { blockedByConsent, pixCfg } = await loadMetaDispatchContext(prisma);
  if (blockedByConsent && ctx.marketingConsent === false) {
    return null;
  }
  if (pixCfg?.trackPurchase === false) {
    return null;
  }

  const eventId = `purchase_${o.reference}`;
  const res = await sendMetaCapiEvent(pixCfg, buildOrderMetaCapiInput(o, 'Purchase', eventId));

  if (res.sent) {
    await prisma.order
      .update({
        where: { id: o.id },
        data: {
          guestData: {
            ...gd,
            metaPurchaseSentAt: new Date().toISOString(),
            metaPurchaseFbtraceId: res.fbtraceId || null,
          } as any,
        },
      })
      .catch(() => null);

    // Record real internal PURCHASE telemetry exclusively on confirmed sales
    await prisma.trafficEvent
      .create({
        data: {
          sessionHash: `ord_${o.reference}`,
          eventType: 'PURCHASE',
          pagePath: '/checkout',
          deviceType: 'DESKTOP',
          browserFamily: 'Server',
          metadata: {
            orderReference: o.reference,
            value: Number(o.totalAmount),
            eventId,
            confirmed: true,
          },
        },
      })
      .catch(() => null);
  }

  return res;
}

/**
 * Idempotently dispatches a Meta CAPI "Purchase" event and internal PURCHASE TrafficEvent
 * ONLY once an order has reached CONFIRMED (or beyond), serialized per-order to prevent duplicates.
 */
export async function dispatchConfirmedOrderMetaPurchase(
  prisma: any,
  orderId: string,
): Promise<MetaCapiDispatchResult | null> {
  return withOrderMetaLock(orderId, () => dispatchConfirmedOrderMetaPurchaseUnlocked(prisma, orderId));
}

/**
 * Dispatches Meta CAPI lifecycle stage events (`OrderPending`, `OrderConfirmed`,
 * `OrderDelivered`, `OrderCancelled`) idempotently for an order. Standard Meta `Purchase`
 * fires STRICTLY once when the order transitions into `CONFIRMED` — never duplicated on
 * intermediate statuses ("en cours" / preparing / shipped) or upon delivery (`DELIVERED`).
 */
export async function dispatchOrderStageMetaEvent(
  prisma: any,
  orderId: string,
  stage: MetaOrderStage,
  transition?: { oldStatus?: string | null; newStatus?: string | null },
): Promise<MetaCapiDispatchResult | null> {
  return withOrderMetaLock(orderId, async () => {
    if (!prisma?.order?.findUnique) return null;
    const o: any = await prisma.order.findUnique({
      where: { id: orderId },
      include: { items: true, customer: true },
    });
    if (!o || o.isDeleted) {
      return null;
    }

    let gd = (o.guestData && typeof o.guestData === 'object' ? o.guestData : {}) as Record<string, any>;
    const ctx = gd.metaCtx || {};
    const { blockedByConsent, pixCfg } = await loadMetaDispatchContext(prisma);
    if (blockedByConsent && ctx.marketingConsent === false) {
      return null;
    }
    if (pixCfg?.trackPurchase === false) {
      return null;
    }

    const wasAlreadyConfirmed = Boolean(
      transition?.oldStatus &&
        REAL_CONFIRMED_SALE_STATUSES.has(String(transition.oldStatus).trim().toUpperCase()),
    );

    let lastResult: MetaCapiDispatchResult | null = null;
    const sendSingleStage = async (targetStage: MetaOrderStage) => {
      const stagesSent =
        gd.metaStagesSent && typeof gd.metaStagesSent === 'object' ? { ...gd.metaStagesSent } : {};
      if (stagesSent[targetStage]) {
        return null;
      }
      const cfgStage = STAGE_CUSTOM_EVENT_CONFIG[targetStage];
      const eventId = `${cfgStage.prefix}_${o.reference}`;
      const res = await sendMetaCapiEvent(
        pixCfg,
        buildOrderMetaCapiInput(o, cfgStage.eventName, eventId),
      );
      if (res.sent) {
        gd = {
          ...gd,
          metaStagesSent: {
            ...stagesSent,
            [targetStage]: new Date().toISOString(),
          },
        };
        await prisma.order
          .update({
            where: { id: o.id },
            data: { guestData: gd as any },
          })
          .catch(() => null);
      }
      lastResult = res;
      return res;
    };

    if (stage === 'PENDING') {
      await sendSingleStage('PENDING');
      if (pixCfg?.metaPurchaseTrigger !== 'ON_CONFIRMED') {
        const purchaseRes = await dispatchConfirmedOrderMetaPurchaseUnlocked(prisma, orderId, true);
        if (purchaseRes) return purchaseRes;
      }
      return lastResult;
    }

    if (stage === 'CONFIRMED') {
      await sendSingleStage('CONFIRMED');
      // Only dispatch standard Meta Purchase on initial entry into confirmed status;
      // never duplicate or re-trigger on subsequent "en cours" / shipping status changes.
      if (!wasAlreadyConfirmed) {
        const purchaseRes = await dispatchConfirmedOrderMetaPurchaseUnlocked(prisma, orderId);
        return purchaseRes || lastResult;
      }
      return lastResult;
    }

    if (stage === 'DELIVERED') {
      // Only synthesize OrderConfirmed + Purchase if the order jumped straight from PENDING -> DELIVERED.
      // When coming from CONFIRMED / PREPARING / SHIPPED ("en cours"), never re-send Purchase.
      if (!wasAlreadyConfirmed) {
        await sendSingleStage('CONFIRMED');
        await dispatchConfirmedOrderMetaPurchaseUnlocked(prisma, orderId);
        const refreshed: any = await prisma.order
          .findUnique({ where: { id: orderId }, select: { guestData: true } })
          .catch(() => null);
        if (refreshed?.guestData && typeof refreshed.guestData === 'object') {
          gd = refreshed.guestData;
        }
      }
      await sendSingleStage('DELIVERED');
      return lastResult;
    }

    if (stage === 'CANCELLED') {
      await sendSingleStage('CANCELLED');
      return lastResult;
    }

    return lastResult;
  });
}
