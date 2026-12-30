import { DeliveryStatus, OrderStatus, PaymentStatus } from '@prisma/client';
import { syncOrderErpDocuments } from './order-erp-cascade.helper';

describe('syncOrderErpDocuments (Order -> Facture PAID + BS DISPATCHED + Caisse + BL DELIVERED)', () => {
  function createMockPrisma(initialOrder: any, initialSettings: Record<string, any> = {}) {
    const settingsStore = new Map<string, string>();
    for (const [k, v] of Object.entries(initialSettings)) {
      settingsStore.set(k, JSON.stringify(v));
    }

    let order = JSON.parse(JSON.stringify(initialOrder));
    const invoices: any[] = [];
    const stockMovements: any[] = [];
    let payments = [...(initialOrder.payments || [])];
    let delivery = initialOrder.delivery ? { ...initialOrder.delivery } : null;

    const tx: any = {
      order: {
        findUnique: jest.fn(async () => ({
          ...order,
          payments,
          delivery,
          invoices,
        })),
      },
      settings: {
        findUnique: jest.fn(async ({ where }: any) => {
          const val = settingsStore.get(where.key);
          return val !== undefined ? { key: where.key, value: val } : null;
        }),
        upsert: jest.fn(async ({ where, update, create }: any) => {
          const val = settingsStore.has(where.key) ? update.value : create.value;
          settingsStore.set(where.key, val);
          return { key: where.key, value: val };
        }),
      },
      warehouse: {
        findFirst: jest.fn(async () => ({ id: 'wh-1', name: 'Dépôt Principal', code: 'WH-01' })),
      },
      stockMovement: {
        findFirst: jest.fn(async () => stockMovements[0] || null),
        create: jest.fn(async ({ data }: any) => {
          stockMovements.push(data);
          return data;
        }),
      },
      stock: {
        findUnique: jest.fn(async () => ({ id: 'stk-1', physicalQty: 10, reservedQty: 0 })),
        update: jest.fn(async () => ({})),
      },
      invoice: {
        findMany: jest.fn(async () => invoices),
        upsert: jest.fn(async ({ create }: any) => {
          invoices.push({ id: `db-inv-${invoices.length + 1}`, ...create });
          return invoices[invoices.length - 1];
        }),
        update: jest.fn(async () => ({})),
      },
      payment: {
        updateMany: jest.fn(async ({ data }: any) => {
          payments = payments.map((p) => ({ ...p, ...data }));
          return { count: payments.length };
        }),
        create: jest.fn(async ({ data }: any) => {
          payments.push(data);
          return data;
        }),
      },
      delivery: {
        update: jest.fn(async ({ data }: any) => {
          delivery = { ...(delivery || {}), ...data };
          return delivery;
        }),
        create: jest.fn(async ({ data }: any) => {
          delivery = { id: 'del-created', ...data };
          return delivery;
        }),
      },
      cashRegister: {
        findFirst: jest.fn(async () => ({
          id: 'reg-1',
          name: 'Caisse Principale Royal',
          pos: { name: 'Showroom Principal' },
        })),
      },
      $transaction: jest.fn(async (fn: any) => fn(tx)),
    };

    return {
      tx,
      getSetting: (k: string) => {
        const raw = settingsStore.get(k);
        return raw ? JSON.parse(raw) : undefined;
      },
      getPayments: () => payments,
      getDelivery: () => delivery,
      getStockMovements: () => stockMovements,
      setOrderStatus: (s: OrderStatus) => {
        order = { ...order, status: s };
      },
      markOnlineSaleAlreadyDeducted: () => {
        stockMovements.push({ id: 'sm-create', type: 'SALE_OUT', referenceId: order.reference });
      },
    };
  }

  const baseOrder = {
    id: 'ord-1',
    reference: 'CMD-202612-0001',
    status: OrderStatus.CONFIRMED,
    fulfillmentType: 'DELIVERY',
    deliveryCompanyId: 'comp-1',
    subtotalAmount: '199',
    discountAmount: '0',
    shippingAmount: '8',
    totalAmount: '207',
    guestName: 'Amine Ben Salah',
    guestPhone: '+216 22 111 333',
    guestEmail: 'amine@example.tn',
    shippingAddressJson: { street: 'Av Habib Bourguiba', city: 'Tunis', state: 'Tunis', postalCode: '1000' },
    items: [
      {
        id: 'oi-1',
        variantId: 'var-1',
        productName: 'Robot Pétrin Florence',
        sku: 'FP-2000',
        quantity: 1,
        unitPrice: '199',
        totalPrice: '199',
        taxRate: '0.19',
      },
    ],
    payments: [{ id: 'pay-1', method: 'CASH_ON_DELIVERY', status: PaymentStatus.PENDING }],
    delivery: {
      id: 'del-1',
      trackingNumber: 'BL-2612-0001',
      status: DeliveryStatus.ASSIGNED,
      company: { name: 'Royal Delivery' },
    },
    deliveryCompany: { id: 'comp-1', name: 'Royal Delivery' },
    customer: null,
  };

  it('creates UNPAID Facture, PACKED BS, PREPARING BL and 0 Caisse inflow on COD CONFIRMED, then settles PAID + Caisse on DELIVERED', async () => {
    const env = createMockPrisma(baseOrder);
    env.markOnlineSaleAlreadyDeducted();

    await syncOrderErpDocuments(env.tx, 'ord-1', {
      newStatus: OrderStatus.CONFIRMED,
      operatorName: 'root@royal.tn',
    });

    // Idempotent second call must NOT duplicate documents or credit caisse prematurely
    await syncOrderErpDocuments(env.tx, 'ord-1', {
      newStatus: OrderStatus.CONFIRMED,
      operatorName: 'root@royal.tn',
    });

    const invoicesAtConfirmed = env.getSetting('sys.invoicesList');
    const stockOutsAtConfirmed = env.getSetting('sys.stockOuts');
    const slipsAtConfirmed = env.getSetting('sys.deliverySlips');

    expect(invoicesAtConfirmed).toHaveLength(1);
    expect(invoicesAtConfirmed[0]).toMatchObject({
      orderReference: 'CMD-202612-0001',
      customerName: 'Amine Ben Salah',
      customerPhone: '+216 22 111 333',
      status: 'UNPAID',
      paidAt: null,
      stockApplied: true,
      totalTtc: 207,
    });
    expect(stockOutsAtConfirmed).toHaveLength(1);
    expect(stockOutsAtConfirmed[0]).toMatchObject({
      reference: 'BS-CMD-202612-0001',
      status: 'PACKED',
      stockApplied: true,
    });
    expect(slipsAtConfirmed).toHaveLength(1);
    expect(slipsAtConfirmed[0]).toMatchObject({
      trackingNumber: 'BL-2612-0001',
      status: 'PREPARING',
      isCodCollected: false,
    });
    expect(env.getPayments()[0].status).toBe(PaymentStatus.PENDING);
    expect(env.getSetting('sys.treasuryTransactions')).toBeUndefined();

    // Now transition to DELIVERED -> marks Facture PAID, Payment COMPLETED, Caisse inflow once, BS DISPATCHED, BL DELIVERED
    env.setOrderStatus(OrderStatus.DELIVERED);
    await syncOrderErpDocuments(env.tx, 'ord-1', {
      newStatus: OrderStatus.DELIVERED,
      operatorName: 'root@royal.tn',
    });

    const invoices = env.getSetting('sys.invoicesList');
    const stockOuts = env.getSetting('sys.stockOuts');
    const txs = env.getSetting('sys.treasuryTransactions');
    const accounts = env.getSetting('sys.treasuryAccounts');
    const slips = env.getSetting('sys.deliverySlips');

    expect(invoices[0].status).toBe('PAID');
    expect(invoices[0].paidAt).toBeTruthy();
    expect(stockOuts[0].status).toBe('DISPATCHED');
    expect(txs).toHaveLength(1);
    expect(txs[0]).toMatchObject({
      type: 'INFLOW',
      amount: 207,
      orderReference: 'CMD-202612-0001',
      invoiceNumber: invoices[0].invoiceNumber,
    });
    expect(accounts[0].currentBalanceTnd).toBe(207);
    expect(env.getPayments()[0].status).toBe(PaymentStatus.COMPLETED);
    expect(env.getDelivery().status).toBe(DeliveryStatus.DELIVERED);
    expect(slips[0]).toMatchObject({
      trackingNumber: 'BL-2612-0001',
      status: 'DELIVERED',
      isCodCollected: true,
      codAmountTnd: 207,
    });
    expect(env.getStockMovements()).toHaveLength(1); // No double deduction!
  });

  it('credits Caisse & marks Facture PAID immediately on CONFIRMED for online CARD orders without double-crediting on DELIVERED', async () => {
    const onlineOrder = {
      ...baseOrder,
      payments: [{ id: 'pay-card', method: 'CARD_ONLINE', status: PaymentStatus.PENDING }],
    };
    const env = createMockPrisma(onlineOrder);
    env.markOnlineSaleAlreadyDeducted();

    await syncOrderErpDocuments(env.tx, 'ord-1', { newStatus: OrderStatus.CONFIRMED });
    expect(env.getSetting('sys.invoicesList')[0].status).toBe('PAID');
    expect(env.getSetting('sys.treasuryTransactions')).toHaveLength(1);
    expect(env.getSetting('sys.treasuryAccounts')[0].currentBalanceTnd).toBe(207);

    env.setOrderStatus(OrderStatus.DELIVERED);
    await syncOrderErpDocuments(env.tx, 'ord-1', { newStatus: OrderStatus.DELIVERED });

    expect(env.getSetting('sys.treasuryTransactions')).toHaveLength(1);
    expect(env.getSetting('sys.treasuryAccounts')[0].currentBalanceTnd).toBe(207);
    expect(env.getDelivery().status).toBe(DeliveryStatus.DELIVERED);
  });

  it('does NOT create delivery slip for SHOWROOM_PICKUP orders when DELIVERED', async () => {
    const pickupOrder = {
      ...baseOrder,
      fulfillmentType: 'SHOWROOM_PICKUP',
      deliveryCompanyId: null,
      delivery: null,
      shippingAmount: '0',
      totalAmount: '199',
    };
    const env = createMockPrisma(pickupOrder);
    await syncOrderErpDocuments(env.tx, 'ord-1', { newStatus: OrderStatus.DELIVERED });

    expect(env.getSetting('sys.invoicesList')).toHaveLength(1);
    expect(env.getSetting('sys.stockOuts')).toHaveLength(1);
    expect(env.getSetting('sys.deliverySlips')).toBeUndefined();
    expect(env.getDelivery()).toBeNull();
  });
});
