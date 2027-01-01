import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { OrderStatus } from '@prisma/client';
import { OrdersService } from './orders.service';

describe('OrdersService.updateOrderDetails (ROOT & SUPER_ADMIN only)', () => {
  const baseOrder = {
    id: 'ord-1',
    reference: 'CMD-202701-0001',
    status: OrderStatus.PENDING,
    channel: 'ONLINE',
    fulfillmentType: 'DELIVERY',
    deliveryCompanyId: 'comp-1',
    deliveryMethodType: 'FIXED',
    pickupShowroomId: null,
    guestName: 'Ali Ben Salah',
    guestEmail: 'ali@example.tn',
    guestPhone: '22111333',
    shippingAddressJson: {
      firstName: 'Ali',
      lastName: 'Ben Salah',
      phone: '22111333',
      street: 'Rue Habib Bourguiba',
      city: 'Tunis',
      state: 'Tunis',
      postalCode: '1000',
      country: 'TN',
    },
    subtotalAmount: 100,
    discountAmount: 0,
    taxAmount: 15.9664,
    shippingAmount: 8,
    totalAmount: 108,
    notes: null,
    items: [
      {
        id: 'item-1',
        productId: 'prod-1',
        variantId: 'var-1',
        productName: 'Cafetière Florence',
        variantName: 'Noir',
        sku: 'CAF-01',
        imageUrl: null,
        unitPrice: 100,
        discountPrice: null,
        taxRate: 0.19,
        quantity: 1,
        totalPrice: 100,
      },
    ],
    customer: null,
    delivery: { id: 'del-1', companyId: 'comp-1' },
    payments: [{ id: 'pay-1', status: 'PENDING', amount: 108 }],
  };

  it('rejects non-ROOT and non-SUPER_ADMIN users with ForbiddenException', async () => {
    const prisma: any = { order: { findFirst: jest.fn() } };
    const service = new OrdersService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
    );

    await expect(
      service.updateOrderDetails(
        'ord-1',
        { shippingAmount: 0 },
        { id: 'u-sales', email: 'sales@royal.tn', roles: ['SALES_MANAGER'] },
      ),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      service.updateOrderDetails('ord-1', { shippingAmount: 0 }, null),
    ).rejects.toThrow(ForbiddenException);
  });

  it('allows ROOT to update delivery location, shipping fee, item prices, and totals', async () => {
    let savedOrderUpdate: any = null;
    const tx: any = {
      orderItem: {
        update: jest.fn().mockResolvedValue({}),
        create: jest.fn().mockResolvedValue({}),
        delete: jest.fn().mockResolvedValue({}),
      },
      order: {
        update: jest.fn().mockImplementation((args) => {
          savedOrderUpdate = args.data;
          return Promise.resolve({ ...baseOrder, ...args.data });
        }),
        findUnique: jest.fn().mockImplementation(() =>
          Promise.resolve({ ...baseOrder, ...savedOrderUpdate }),
        ),
      },
      delivery: { update: jest.fn().mockResolvedValue({}) },
      payment: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      orderStatusHistory: { create: jest.fn().mockResolvedValue({}) },
      settings: { findUnique: jest.fn().mockResolvedValue(null), upsert: jest.fn() },
    };

    const prisma: any = {
      order: { findFirst: jest.fn().mockResolvedValue(baseOrder) },
      deliveryCompany: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'comp-2',
          defaultMethod: 'DISTANCE',
        }),
      },
      $transaction: jest.fn().mockImplementation((cb) => cb(tx)),
    };

    const service = new OrdersService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
    );

    const updated: any = await service.updateOrderDetails(
      'ord-1',
      {
        shippingAddress: {
          street: 'Avenue de la Liberté 45',
          city: 'Sousse',
          state: 'Sousse',
        },
        deliveryCompanyId: 'comp-2',
        shippingAmount: 0,
        discountAmount: 10,
        items: [{ id: 'item-1', unitPrice: 120, quantity: 2 }],
        editReason: 'Ajustement client par ROOT',
      },
      { id: 'u-root', email: 'root@royalelectro.tn', roles: ['ROOT'] },
    );

    expect(tx.orderItem.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'item-1' },
        data: expect.objectContaining({ quantity: 2 }),
      }),
    );
    expect(Number(savedOrderUpdate.subtotalAmount)).toBe(240);
    expect(Number(savedOrderUpdate.discountAmount)).toBe(10);
    expect(Number(savedOrderUpdate.shippingAmount)).toBe(0);
    expect(Number(savedOrderUpdate.totalAmount)).toBe(230);
    expect(savedOrderUpdate.shippingAddressJson.city).toBe('Sousse');
    expect(savedOrderUpdate.shippingAddressJson.street).toBe('Avenue de la Liberté 45');
    expect(tx.delivery.update).toHaveBeenCalledWith({
      where: { id: 'del-1' },
      data: { companyId: 'comp-2' },
    });
    expect(tx.payment.updateMany).toHaveBeenCalled();
    expect(tx.orderStatusHistory.create).toHaveBeenCalled();
    expect(updated.shippingAddressJson.state).toBe('Sousse');
  });

  it('throws NotFoundException for non-existent order even for SUPER_ADMIN', async () => {
    const prisma: any = { order: { findFirst: jest.fn().mockResolvedValue(null) } };
    const service = new OrdersService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
    );

    await expect(
      service.updateOrderDetails(
        'missing',
        { shippingAmount: 5 },
        { id: 'u-sa', email: 'sa@royalelectro.tn', roles: ['SUPER_ADMIN'] },
      ),
    ).rejects.toThrow(NotFoundException);
  });
});
