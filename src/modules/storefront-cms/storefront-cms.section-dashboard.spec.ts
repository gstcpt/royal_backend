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
});
