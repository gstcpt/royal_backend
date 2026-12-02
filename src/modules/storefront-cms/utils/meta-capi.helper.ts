import * as crypto from 'node:crypto';

export interface MetaCapiEventInput {
  eventName: 'PageView' | 'ViewContent' | 'AddToCart' | 'AddToWishlist' | 'InitiateCheckout' | 'Purchase';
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

  return {
    ...src,
    facebookDomainVerification: safeVerification,
    metaCapiEnabled: metaCapiConfigured,
  };
}

function sha256Normalized(value?: string | null): string | undefined {
  const clean = String(value || '').trim().toLowerCase();
  if (!clean) return undefined;
  return crypto.createHash('sha256').update(clean).digest('hex');
}

function normalizePhoneHash(phone?: string | null): string | undefined {
  const digits = String(phone || '').replace(/\D+/g, '');
  if (!digits) return undefined;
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

  const fallbackOrigin = String(cfg.canonicalBaseUrl || '').trim().replace(/\/+$/, '');
  const eventSourceUrl =
    input.eventSourceUrl && /^https?:\/\//i.test(input.eventSourceUrl)
      ? input.eventSourceUrl
      : fallbackOrigin || undefined;

  const eventPayload: Record<string, any> = {
    event_name: input.eventName,
    event_time: Math.floor(Date.now() / 1000),
    action_source: 'website',
    ...(input.eventId ? { event_id: String(input.eventId).slice(0, 128) } : {}),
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
