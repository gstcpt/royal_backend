import { DeliveryCalculationMethod, OrderChannel, PaymentMethod, ProductStatus } from '@prisma/client';
import { OrdersService } from './orders.service';

describe('OrdersService.create (orders_guestEmail_fkey regression)', () => {
  it('upserts guestEmail customer even when userId is already authenticated so orders_guestEmail_fkey never fails', async () => {
    const upsertedEmails: string[] = [];
    let createdOrderPayload: any = null;

    const prismaMock: any = {
      warehouse: {
        findFirst: jest.fn(async () => ({ id: 'wh-1', name: 'Dépôt', code: 'WH1', isDefault: true, isActive: true })),
      },
      user: {
        findUnique: jest.fn(async () => ({
          id: 'usr-admin-1',
          email: 'root@royalelectro.tn',
          firstName: 'Master',
          lastName: 'Root',
          phone: '48091914',
          customer: { id: 'cust-root-1', email: 'root@royalelectro.tn' },
        })),
      },
      customer: {
        upsert: jest.fn(async ({ where }: any) => {
          upsertedEmails.push(where.email);
          return { id: 'cust-guest-new', email: where.email };
        }),
      },
      productVariant: {
        findUnique: jest.fn(async () => ({
          id: 'var-1',
          sku: 'SKU-1',
          name: 'Standard',
          isActive: true,
          sellingPrice: 120,
          imageUrl: '/img.jpg',
          product: {
            id: 'prod-1',
            name: 'Article Test',
            status: ProductStatus.ACTIVE,
            deletedAt: null,
            sellingPrice: 120,
            discountPrice: null,
            taxRate: 0.19,
            images: [],
            dimensionsJson: {},
          },
        })),
      },
      settings: {
        findUnique: jest.fn(async () => null),
      },
      order: {
        create: jest.fn(async ({ data }: any) => {
          createdOrderPayload = data;
          return { id: 'ord-new-1', reference: data.reference, totalAmount: data.totalAmount, customerId: data.customerId, guestData: data.guestData };
        }),
        update: jest.fn(async () => ({})),
      },
      stock: {
        findUnique: jest.fn(async () => ({ id: 'stk-1', physicalQty: 10, reservedQty: 0 })),
      },
      delivery: { create: jest.fn(async () => ({})) },
      payment: { create: jest.fn(async () => ({})) },
      $transaction: jest.fn(async (fn: any) => fn(prismaMock)),
    };

    const inventoryMock: any = { deductStock: jest.fn(async () => ({})) };
    const couponsMock: any = {};
    const deliveriesMock: any = {
      calculateDeliveryQuotes: jest.fn(async () => ({
        quotes: [
          {
            companyId: 'comp-1',
            code: 'ROYAL-EXPRESS',
            name: 'Royal Delivery',
            method: DeliveryCalculationMethod.FIXED,
            available: true,
            feeTnd: 8,
          },
        ],
      })),
    };

    const service = new OrdersService(prismaMock, inventoryMock, couponsMock, deliveriesMock);

    const res = await service.create(
      {
        items: [{ variantId: 'var-1', quantity: 1 }],
        guestInfo: {
          email: 'FreshBuyer@Gmail.com',
          firstName: 'Ali',
          lastName: 'Ben',
          phone: '22334455',
        },
        shippingAddress: {
          firstName: 'Ali',
          lastName: 'Ben',
          phone: '22334455',
          street: 'Rue 1',
          city: 'Tunis',
          state: 'Tunis',
          country: 'TN',
        },
        paymentMethod: PaymentMethod.CASH_ON_DELIVERY,
        deliveryCompanyId: 'comp-1',
        channel: OrderChannel.ONLINE,
      } as any,
      'usr-admin-1',
    );

    expect(upsertedEmails).toEqual(['freshbuyer@gmail.com']);
    expect(createdOrderPayload.guestEmail).toBe('freshbuyer@gmail.com');
    expect(res.reference).toBeTruthy();
  });
});
