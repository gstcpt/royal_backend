import * as crypto from 'node:crypto';
import {
  dispatchConfirmedOrderMetaPurchase,
  dispatchOrderStageMetaEvent,
  extractMetaRequestContext,
  mapOrderStatusToMetaStage,
  sanitizeValidMetaFbc,
  sanitizeValidMetaFbp,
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
        fbc: 'fb.1.1700000000000.IwAR0abcDefGhiJklMnoPqRstUvWxYz123456',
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
    expect(ev.user_data.fbc).toBe('fb.1.1700000000000.IwAR0abcDefGhiJklMnoPqRstUvWxYz123456');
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
                metaPurchaseTrigger: 'ON_CONFIRMED',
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

  it('dispatches custom lifecycle stages OrderPending -> OrderConfirmed (+Purchase) -> OrderDelivered -> OrderCancelled idempotently', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ events_received: 1, fbtrace_id: 'trace-stage' }),
    })) as any;
    global.fetch = fetchMock;

    let orderState: any = {
      id: 'ord-stage-1',
      reference: 'CMD-202612-9002',
      status: 'PENDING',
      isDeleted: false,
      totalAmount: '220',
      guestName: 'Amine Ben Salem',
      guestPhone: '22998877',
      guestEmail: 'amine@test.tn',
      shippingAddressJson: { city: 'Tunis', state: 'Tunis', country: 'TN' },
      guestData: { metaCtx: { clientIp: '197.1.2.3', userAgent: 'UA' } },
      items: [{ productId: 'prod-2', quantity: 1, unitPrice: '220' }],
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
                metaPurchaseTrigger: 'ON_CONFIRMED',
              }),
            };
          }
          return null;
        }),
      },
      trafficEvent: { create: jest.fn(async () => ({})) },
    };

    const sentEventNames = () =>
      fetchMock.mock.calls.map((c: any[]) => {
        const body = JSON.parse(c[1].body);
        return { name: body.data[0].event_name, id: body.data[0].event_id };
      });

    // 1. Order created (PENDING) -> sends OrderPending only, NO Purchase
    await dispatchOrderStageMetaEvent(prismaMock, orderState.id, 'PENDING');
    expect(sentEventNames()).toEqual([
      { name: 'OrderPending', id: 'order_pending_CMD-202612-9002' },
    ]);
    expect(prismaMock.trafficEvent.create).not.toHaveBeenCalled();

    // 2. Repeating PENDING is idempotent
    await dispatchOrderStageMetaEvent(prismaMock, orderState.id, 'PENDING');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 3. Order CONFIRMED -> sends OrderConfirmed + standard Purchase (exactly once)
    orderState = { ...orderState, status: 'CONFIRMED' };
    await dispatchOrderStageMetaEvent(prismaMock, orderState.id, 'CONFIRMED');
    expect(sentEventNames()).toEqual([
      { name: 'OrderPending', id: 'order_pending_CMD-202612-9002' },
      { name: 'OrderConfirmed', id: 'order_confirmed_CMD-202612-9002' },
      { name: 'Purchase', id: 'purchase_CMD-202612-9002' },
    ]);
    expect(prismaMock.trafficEvent.create).toHaveBeenCalledTimes(1);

    // 4. Order DELIVERED -> sends OrderDelivered without duplicating OrderConfirmed or Purchase
    orderState = { ...orderState, status: 'DELIVERED' };
    await dispatchOrderStageMetaEvent(prismaMock, orderState.id, 'DELIVERED');
    expect(sentEventNames()).toEqual([
      { name: 'OrderPending', id: 'order_pending_CMD-202612-9002' },
      { name: 'OrderConfirmed', id: 'order_confirmed_CMD-202612-9002' },
      { name: 'Purchase', id: 'purchase_CMD-202612-9002' },
      { name: 'OrderDelivered', id: 'order_delivered_CMD-202612-9002' },
    ]);
    expect(prismaMock.trafficEvent.create).toHaveBeenCalledTimes(1);

    // 5. Direct PENDING -> DELIVERED jump triggers OrderConfirmed + Purchase + OrderDelivered
    const fetchJumpMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ events_received: 1, fbtrace_id: 'trace-jump' }),
    })) as any;
    global.fetch = fetchJumpMock;
    let jumpOrder: any = {
      ...orderState,
      id: 'ord-jump-1',
      reference: 'CMD-202612-9003',
      status: 'DELIVERED',
      guestData: { metaCtx: { clientIp: '197.1.2.3', userAgent: 'UA' } },
    };
    const jumpPrisma: any = {
      ...prismaMock,
      order: {
        findUnique: jest.fn(async () => jumpOrder),
        update: jest.fn(async ({ data }: any) => {
          jumpOrder = { ...jumpOrder, ...data };
          return jumpOrder;
        }),
      },
      trafficEvent: { create: jest.fn(async () => ({})) },
    };
    await dispatchOrderStageMetaEvent(jumpPrisma, jumpOrder.id, 'DELIVERED');
    const jumpEvents = fetchJumpMock.mock.calls.map((c: any[]) => JSON.parse(c[1].body).data[0].event_name);
    expect(jumpEvents).toEqual(['OrderConfirmed', 'Purchase', 'OrderDelivered']);

    // 6. Status mapping covers lifecycle & cancellations cleanly
    expect(mapOrderStatusToMetaStage('PENDING')).toBe('PENDING');
    expect(mapOrderStatusToMetaStage('CONFIRMED')).toBe('CONFIRMED');
    expect(mapOrderStatusToMetaStage('OUT_FOR_DELIVERY')).toBe('CONFIRMED');
    expect(mapOrderStatusToMetaStage('DELIVERED')).toBe('DELIVERED');
    expect(mapOrderStatusToMetaStage('CANCELLED')).toBe('CANCELLED');
    expect(mapOrderStatusToMetaStage('REFUNDED')).toBe('CANCELLED');

    // 7. Moving CONFIRMED -> PREPARING -> SHIPPED -> DELIVERED sends Purchase ONCE only on CONFIRMED, never on "en cours" or "livré"
    const fetchSeqMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ events_received: 1, fbtrace_id: 'trace-seq' }),
    })) as any;
    global.fetch = fetchSeqMock;
    let seqOrder: any = {
      ...orderState,
      id: 'ord-seq-99',
      reference: 'CMD-202612-9099',
      status: 'CONFIRMED',
      guestData: { metaCtx: { clientIp: '197.1.2.3', userAgent: 'UA' } },
    };
    const seqPrisma: any = {
      ...prismaMock,
      order: {
        findUnique: jest.fn(async () => seqOrder),
        update: jest.fn(async ({ data }: any) => {
          seqOrder = { ...seqOrder, ...data };
          return seqOrder;
        }),
      },
      trafficEvent: { create: jest.fn(async () => ({})) },
    };

    // Concurrent CONFIRMED calls serialize cleanly and send only 1 OrderConfirmed + 1 Purchase
    await Promise.all([
      dispatchOrderStageMetaEvent(seqPrisma, seqOrder.id, 'CONFIRMED', { oldStatus: 'PENDING', newStatus: 'CONFIRMED' }),
      dispatchOrderStageMetaEvent(seqPrisma, seqOrder.id, 'CONFIRMED', { oldStatus: 'PENDING', newStatus: 'CONFIRMED' }),
    ]);
    // Transition CONFIRMED -> PREPARING ("en cours") -> SHIPPED -> DELIVERED
    seqOrder = { ...seqOrder, status: 'PREPARING' };
    await dispatchOrderStageMetaEvent(seqPrisma, seqOrder.id, 'CONFIRMED', { oldStatus: 'CONFIRMED', newStatus: 'PREPARING' });
    seqOrder = { ...seqOrder, status: 'SHIPPED' };
    await dispatchOrderStageMetaEvent(seqPrisma, seqOrder.id, 'CONFIRMED', { oldStatus: 'PREPARING', newStatus: 'SHIPPED' });
    seqOrder = { ...seqOrder, status: 'DELIVERED' };
    await dispatchOrderStageMetaEvent(seqPrisma, seqOrder.id, 'DELIVERED', { oldStatus: 'SHIPPED', newStatus: 'DELIVERED' });

    const seqCalls = fetchSeqMock.mock.calls.map((c: any[]) => {
      const ev = JSON.parse(c[1].body).data[0];
      return { name: ev.event_name, id: ev.event_id };
    });
    expect(seqCalls).toEqual([
      { name: 'OrderConfirmed', id: 'order_confirmed_CMD-202612-9099' },
      { name: 'Purchase', id: 'purchase_CMD-202612-9099' },
      { name: 'OrderDelivered', id: 'order_delivered_CMD-202612-9099' },
    ]);
    expect(seqPrisma.trafficEvent.create).toHaveBeenCalledTimes(1);

    // 8. Non-order sendMetaCapiEvent always receives a unique event_id even when omitted
    const fetchAutoIdMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ events_received: 1 }),
    })) as any;
    global.fetch = fetchAutoIdMock;
    const pix = {
      metaPixelEnabled: true,
      metaPixelId: '1163262992987178',
      metaCapiEnabled: true,
      metaCapiAccessToken: 'EAATOKEN',
      canonicalBaseUrl: 'https://royalelectro.tn',
    };
    await sendMetaCapiEvent(pix, { eventName: 'PageView' });
    await sendMetaCapiEvent(pix, { eventName: 'PageView' });
    const id1 = JSON.parse(fetchAutoIdMock.mock.calls[0][1].body).data[0].event_id;
    const id2 = JSON.parse(fetchAutoIdMock.mock.calls[1][1].body).data[0].event_id;
    expect(id1).toBeTruthy();
    expect(id2).toBeTruthy();
    expect(id1).not.toBe(id2);

    // 9. Reject placeholder/lowercased/non-mixed fbc values ("fbclid", all-lowercase)
    const fetchFbcMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ events_received: 1 }),
    })) as any;
    global.fetch = fetchFbcMock;
    await sendMetaCapiEvent(pix, { eventName: 'PageView', fbc: 'fb.1.1797314061145.fbclid' });
    await sendMetaCapiEvent(pix, { eventName: 'PageView', fbc: 'fb.1.1797314061145.iwzxhtbga2fhbqewa2fkaqr7' });
    for (const call of fetchFbcMock.mock.calls) {
      const sentUserData = JSON.parse(call[1].body).data[0].user_data;
      expect(sentUserData.fbc).toBeUndefined();
    }

    // 10. Preserve 4-segment and 5-segment Parameter Builder fbc/fbp and extract fbclid verbatim via ParamBuilder
    expect(sanitizeValidMetaFbc('fb.1.1797375680767.thisIsATest123.AQ')).toBe(
      'fb.1.1797375680767.thisIsATest123.AQ',
    );
    expect(sanitizeValidMetaFbp('fb.1.1797375680767.123456789.BA')).toBe(
      'fb.1.1797375680767.123456789.BA',
    );
    const extractedFromUrl = extractMetaRequestContext({
      headers: {
        host: 'royalelectro.tn',
        referer: 'https://royalelectro.tn/?fbclid=IwY2xTestCaseSensitive123456',
        'x-forwarded-for': '197.20.10.5',
        'user-agent': 'Mozilla/5.0',
      },
      query: {},
    });
    expect(extractedFromUrl.fbc).toMatch(/^fb\.1\.\d+\.IwY2xTestCaseSensitive123456(?:\.[A-Za-z0-9_-]{2,16})?$/);

    const extractedPoisoned = extractMetaRequestContext({
      headers: {
        host: 'royalelectro.tn',
        cookie: '_fbc=fb.1.1797314061145.fbclid; _fbp=fb.1.1797314061145.987654321; _royal_xid=rx_testsession987',
        referer: 'https://royalelectro.tn/?fbclid=fbclid',
      },
      query: { fbclid: 'fbclid' },
    });
    expect(extractedPoisoned.fbc).toBeUndefined();
    expect(extractedPoisoned.fbp).toBeTruthy();
    expect(extractedPoisoned.externalId).toBe('rx_testsession987');
  });

  it('fires Purchase immediately on PENDING when metaPurchaseTrigger is ON_ORDER_SUBMIT and never duplicates on CONFIRMED/DELIVERED', async () => {
    const fetchMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ events_received: 1, fbtrace_id: 'trace-submit-1' }),
    })) as any;
    global.fetch = fetchMock;

    let orderState: any = {
      id: 'ord-instant-1',
      reference: 'CMD-202612-8888',
      status: 'PENDING',
      isDeleted: false,
      totalAmount: '299',
      guestName: 'Amine Gharbi',
      guestPhone: '22999888',
      guestEmail: null,
      shippingAddressJson: { city: 'Ariana', state: 'Ariana', country: 'TN' },
      guestData: { metaCtx: { clientIp: '197.5.6.7', userAgent: 'UA', externalId: 'rx_abc123' } },
      items: [{ productId: 'prod_dok_0010', quantity: 1, unitPrice: '299' }],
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
        findUnique: jest.fn(async ({ where }: any) =>
          where.key === 'sys.marketingPixels'
            ? {
                value: JSON.stringify({
                  metaPixelEnabled: true,
                  metaPixelId: '1163262992987178',
                  metaCapiEnabled: true,
                  metaCapiAccessToken: 'EAATOKEN',
                  metaPurchaseTrigger: 'ON_ORDER_SUBMIT',
                  canonicalBaseUrl: 'https://royalelectro.tn',
                }),
              }
            : null,
        ),
      },
      trafficEvent: { create: jest.fn(async () => ({ id: 'te-1' })) },
    };

    await dispatchOrderStageMetaEvent(prismaMock, 'ord-instant-1', 'PENDING');
    orderState = { ...orderState, status: 'CONFIRMED' };
    await dispatchOrderStageMetaEvent(prismaMock, 'ord-instant-1', 'CONFIRMED', {
      oldStatus: 'PENDING',
      newStatus: 'CONFIRMED',
    });
    orderState = { ...orderState, status: 'DELIVERED' };
    await dispatchOrderStageMetaEvent(prismaMock, 'ord-instant-1', 'DELIVERED', {
      oldStatus: 'CONFIRMED',
      newStatus: 'DELIVERED',
    });

    const sentEvents = fetchMock.mock.calls.map((c: any) => JSON.parse(c[1].body).data[0]);
    const purchases = sentEvents.filter((e: any) => e.event_name === 'Purchase');
    expect(purchases).toHaveLength(1);
    expect(purchases[0].event_id).toBe('purchase_CMD-202612-8888');
    expect(purchases[0].user_data.external_id).toEqual([
      crypto.createHash('sha256').update('rx_abc123').digest('hex'),
    ]);
    expect(sentEvents.map((e: any) => e.event_name)).toEqual([
      'OrderPending',
      'Purchase',
      'OrderConfirmed',
      'OrderDelivered',
    ]);
  });
});
