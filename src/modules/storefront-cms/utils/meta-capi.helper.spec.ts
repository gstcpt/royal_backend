import * as crypto from 'node:crypto';
import {
  dispatchConfirmedOrderMetaPurchase,
  sendMetaCapiEvent,
} from './meta-capi.helper';

describe('Meta CAPI Helper (Data Quality, Deduplication, Real Confirmed Sales)', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('clamps non-shop event_source_url (like fb.com/canvas) to canonical shop origin and hashes full PII', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ events_received: 1, fbtrace_id: 'fb-trace-1' }),
    })) as any;
    global.fetch = fetchMock;

    const result = await sendMetaCapiEvent(
      {
        metaPixelEnabled: true,
        metaPixelId: '1163262992987178',
        metaCapiEnabled: true,
        metaCapiAccessToken: 'EAATESTTOKEN123456',
        canonicalBaseUrl: 'https://royalelectro.tn',
      },
      {
        eventName: 'Purchase',
        eventId: 'purchase_CMD-202612-0009',
        eventSourceUrl: 'https://fb.com/canvas_doc/123456',
        clientIp: '197.20.10.5, 10.0.0.1',
        userAgent: 'Mozilla/5.0',
        phone: '00216 22 333 444',
        email: 'Client@Example.TN',
        firstName: 'Sami',
        lastName: 'Trabelsi',
        city: 'La Marsa',
        state: 'Tunis',
        country: 'TN',
        fbp: 'fb.1.1700000000000.123456',
        fbc: 'fb.1.1700000000000.IwAR0abc',
        value: 299,
        currency: 'TND',
        orderId: 'CMD-202612-0009',
      },
    );

    expect(result.sent).toBe(true);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    const ev = body.data[0];

    expect(ev.event_id).toBe('purchase_CMD-202612-0009');
    expect(ev.event_source_url).toBe('https://royalelectro.tn/canvas_doc/123456'.replace('/canvas_doc/123456', '/'));
    const expectedPhoneHash = crypto.createHash('sha256').update('21622333444').digest('hex');
    const expectedCountryHash = crypto.createHash('sha256').update('tn').digest('hex');
    expect(ev.user_data.ph).toEqual([expectedPhoneHash]);
    expect(ev.user_data.country).toEqual([expectedCountryHash]);
    expect(ev.user_data.fbp).toBe('fb.1.1700000000000.123456');
    expect(ev.user_data.fbc).toBe('fb.1.1700000000000.IwAR0abc');
    expect(ev.user_data.client_ip_address).toBe('197.20.10.5');
    expect(ev.custom_data.order_id).toBe('CMD-202612-0009');
  });

  it('does NOT send Meta Purchase while order is PENDING, and sends exactly once when CONFIRMED', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ events_received: 1, fbtrace_id: 'trace-ok' }),
    })) as any;
    global.fetch = fetchMock;

    let orderState: any = {
      id: 'ord-meta-1',
      reference: 'CMD-202612-9001',
      status: 'PENDING',
      isDeleted: false,
      totalAmount: '150',
      guestName: 'Nour Ben Ali',
      guestPhone: '55112233',
      guestEmail: null,
      shippingAddressJson: { city: 'Sousse', state: 'Sousse', country: 'TN' },
      guestData: { metaCtx: { clientIp: '197.1.2.3', userAgent: 'UA' } },
      items: [{ productId: 'prod-1', quantity: 1, unitPrice: '150' }],
      customer: null,
    };

    const prismaMock: any = {
      order: {
        findUnique: jest.fn(async () => orderState),
        update: jest.fn(async ({ data }: any) => {
          orderState = { ...orderState, ...data };
          return orderState;
        }),
      },
      settings: {
        findUnique: jest.fn(async ({ where }: any) => {
          if (where.key === 'sys.consentSettings') return { value: JSON.stringify({ enabled: false }) };
          if (where.key === 'sys.marketingPixels') {
            return {
              value: JSON.stringify({
                metaPixelEnabled: true,
                metaPixelId: '1163262992987178',
                metaCapiEnabled: true,
                metaCapiAccessToken: 'EAATOKEN',
                canonicalBaseUrl: 'https://royalelectro.tn',
                trackPurchase: true,
              }),
            };
          }
          return null;
        }),
      },
      trafficEvent: { create: jest.fn(async () => ({})) },
    };

    // 1. PENDING order must NOT trigger Meta Purchase
    const pendingRes = await dispatchConfirmedOrderMetaPurchase(prismaMock, orderState.id);
    expect(pendingRes).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. CONFIRMED triggers exactly one Purchase
    orderState = { ...orderState, status: 'CONFIRMED' };
    const confirmedRes = await dispatchConfirmedOrderMetaPurchase(prismaMock, orderState.id);
    expect(confirmedRes?.sent).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(prismaMock.trafficEvent.create).toHaveBeenCalledTimes(1);

    // 3. Re-running on DELIVERED must NOT resend Purchase
    orderState = { ...orderState, status: 'DELIVERED' };
    const repeatRes = await dispatchConfirmedOrderMetaPurchase(prismaMock, orderState.id);
    expect(repeatRes).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
