import { StorefrontCmsService } from './storefront-cms.service';

describe('StorefrontCmsService.getSectionDashboard (soft-deleted orders exclusion)', () => {
  it('filters out soft-deleted orders (isDeleted: false) across pos and sales overviews', async () => {
    const orderCountCalls: any[] = [];
    const orderAggCalls: any[] = [];
    const orderFindManyCalls: any[] = [];
    const orderGroupByCalls: any[] = [];

    const prismaMock: any = {
      pointOfSale: {
        count: jest.fn(async () => 1),
        findMany: jest.fn(async () => []),
      },
      cashRegister: {
        count: jest.fn(async () => 1),
      },
      cashRegisterSession: {
        count: jest.fn(async () => 1),
      },
      order: {
        count: jest.fn(async (arg?: any) => {
          orderCountCalls.push(arg);
          return 0;
        }),
        aggregate: jest.fn(async (arg?: any) => {
          orderAggCalls.push(arg);
          return { _sum: { totalAmount: 0 } };
        }),
        findMany: jest.fn(async (arg?: any) => {
          orderFindManyCalls.push(arg);
          return [];
        }),
        groupBy: jest.fn(async (arg?: any) => {
          orderGroupByCalls.push(arg);
          return [];
        }),
      },
      coupon: { count: jest.fn(async () => 0) },
      customer: { count: jest.fn(async () => 0) },
      product: { count: jest.fn(async () => 0) },
      settings: { findUnique: jest.fn(async () => null) },
    };

    const service = new StorefrontCmsService(prismaMock);

    const posRes = await service.getSectionDashboard('pos');
    expect(posRes.kpis.posOrdersCount).toBe(0);
    expect(posRes.kpis.posRevenue).toBe(0);

    await service.getSectionDashboard('sales');

    for (const c of orderCountCalls) {
      expect(c?.where?.isDeleted).toBe(false);
    }
    for (const a of orderAggCalls) {
      expect(a?.where?.isDeleted).toBe(false);
    }
    for (const f of orderFindManyCalls) {
      expect(f?.where?.isDeleted).toBe(false);
    }
    for (const g of orderGroupByCalls) {
      expect(g?.where?.isDeleted).toBe(false);
    }
  });

  it('computes real HT/TTC sales split, respects confirmed scope, and excludes soft-deleted movements/payments in treasury', async () => {
    const prismaMock: any = {
      orderItem: {
        findMany: jest.fn(async () => [
          {
            productId: 'p1',
            productName: 'Fer Florence',
            quantity: 1,
            unitPrice: 119,
            totalPrice: 119,
            order: { id: 'o1', createdAt: new Date(), totalAmount: 127, shippingAmount: 8 },
            product: { id: 'p1', name: 'Fer Florence', basePrice: 80, sellingPrice: 119, discountPrice: null, taxRate: 0.19, category: { name: 'Maison' } },
          },
        ]),
      },
      order: {
        findMany: jest.fn(async ({ where }: any) => {
          if (where?.isDeleted === true) return [{ id: 'del-1', reference: 'POS-20261203-1998' }];
          return [{ id: 'o1', totalAmount: 127, shippingAmount: 8, createdAt: new Date() }];
        }),
        aggregate: jest.fn(async () => ({ _sum: { totalAmount: 127 }, _count: 1 })),
      },
      cashRegister: {
        findMany: jest.fn(async () => [
          {
            name: 'Caisse Tactile Principale',
            pos: { name: 'Boutique Royal La Marsa' },
            sessions: [
              {
                closedAt: null,
                openingBalance: 100,
                movements: [
                  { type: 'OPENING', amount: 100, referenceId: null, createdAt: new Date() },
                  { type: 'SALE', amount: 632, referenceId: 'POS-20261203-1998', createdAt: new Date() },
                ],
              },
            ],
          },
        ]),
      },
      payment: {
        findMany: jest.fn(async () => [
          { id: 'pay1', method: 'CASH_ON_DELIVERY', status: 'COMPLETED', amount: 87, paidAt: new Date(), createdAt: new Date(), order: { status: 'CONFIRMED', createdAt: new Date() } },
          { id: 'pay2', method: 'CASH_ON_DELIVERY', status: 'PENDING', amount: 127, paidAt: null, createdAt: new Date(), order: { status: 'DELIVERED', createdAt: new Date() } },
        ]),
      },
      settings: { findUnique: jest.fn(async () => null) },
    };

    const service = new StorefrontCmsService(prismaMock);
    const sales = await service.getSalesReport('confirmed');
    expect(sales.summary.totalHt).toBe(100);
    expect(sales.summary.totalVat).toBe(19);
    expect(sales.summary.totalArticlesTtc).toBe(119);
    expect(sales.summary.shippingTotal).toBe(8);
    expect(sales.summary.grandTotalTtc).toBe(127);

    const treasury = await service.getTreasuryReport();
    const posRow = treasury.caissesStats.find((c: any) => c.name.includes('Caisse Tactile'));
    expect(posRow?.encaissements).toBe(0);
    expect(posRow?.fondsOuverture).toBe(100);
    expect(treasury.totalEncaissements).toBe(87);
    expect(treasury.totalAEncaisserCod).toBe(127);
  });
});
