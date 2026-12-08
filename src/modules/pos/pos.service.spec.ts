import { BadRequestException } from '@nestjs/common';
import { PosPaymentMethod } from './dto/pos-checkout.dto';
import { PosService } from './pos.service';

function createPosService(options?: { stock?: { physicalQty: number; reservedQty: number } | null }) {
  const tx = {
    stock: {
      findUnique: jest.fn().mockResolvedValue(options?.stock ?? null),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    stockMovement: { create: jest.fn() },
    order: {
      create: jest.fn().mockResolvedValue({ id: 'order-1', reference: 'POS-1' }),
    },
    coupon: { findUnique: jest.fn(), updateMany: jest.fn() },
    couponUsage: { count: jest.fn(), create: jest.fn() },
  };
  const prisma = {
    cashRegister: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'register-1',
        name: 'Main register',
        pos: { id: 'pos-1', name: 'Showroom', code: 'S1', warehouseId: 'warehouse-1' },
      }),
    },
    cashRegisterSession: { findFirst: jest.fn().mockResolvedValue(null) },
    user: { findUnique: jest.fn().mockResolvedValue(null) },
    productVariant: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'variant-1',
        productId: 'product-1',
        sku: 'SKU-1',
        name: 'Standard',
        sellingPrice: null,
        product: {
          id: 'product-1',
          name: 'Product',
          sellingPrice: 120,
          discountPrice: 100,
          taxRate: 0.19,
          images: [],
        },
      }),
    },
    settings: {
      findUnique: jest.fn().mockResolvedValue({
        value: JSON.stringify({ stockDeductionMode: options ? 'AUTO' : 'MANUAL' }),
      }),
      upsert: jest.fn(),
    },
    $transaction: jest.fn((callback: (transaction: typeof tx) => unknown) =>
      callback(tx),
    ),
  };
  const couponsService = { validate: jest.fn() };
  const service = new PosService(prisma as never, {} as never, couponsService as never);

  return { service, prisma, tx };
}

describe('PosService.checkout', () => {
  const baseDto = {
    registerId: 'register-1',
    items: [{ variantId: 'variant-1', quantity: 1, unitPrice: 0.01, discount: 99 }],
    payments: [{ method: PosPaymentMethod.CASH, amount: 100 }],
  };

  it('uses the catalog price and ignores submitted prices and line discounts', async () => {
    const { service, tx } = createPosService();

    const result = await service.checkout(baseDto, 'cashier-1');

    expect(tx.order.create).toHaveBeenCalledTimes(1);
    const orderData = tx.order.create.mock.calls[0][0].data;
    expect(Number(orderData.discountAmount)).toBe(0);
    expect(Number(orderData.subtotalAmount)).toBeCloseTo(84.0336, 4);
    expect(Number(orderData.taxAmount)).toBeCloseTo(15.9664, 4);
    expect(Number(orderData.totalAmount)).toBe(100);
    expect(result.totals.vatAmount).toBeCloseTo(15.9664, 4);
    expect(result.totals.netPayable).toBe(100);
  });

  it('does not create an order when required stock is missing', async () => {
    const { service, tx } = createPosService({ stock: null });
    const dto = {
      ...baseDto,
      payments: [{ method: PosPaymentMethod.CASH, amount: 100 }],
    };

    await expect(service.checkout(dto, 'cashier-1')).rejects.toThrow(
      BadRequestException,
    );
    expect(tx.order.create).not.toHaveBeenCalled();
  });

  it('does not create an order when available stock is insufficient', async () => {
    const { service, tx } = createPosService({
      stock: { physicalQty: 1, reservedQty: 1 },
    });

    await expect(service.checkout(baseDto, 'cashier-1')).rejects.toThrow(
      BadRequestException,
    );
    expect(tx.order.create).not.toHaveBeenCalled();
  });
});
