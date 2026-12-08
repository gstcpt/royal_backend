import { BadRequestException } from '@nestjs/common';
import { StorefrontCmsService } from './storefront-cms.service';

function createService(transaction: Record<string, any>) {
  const prisma = {
    warehouse: {
      findUnique: jest.fn().mockResolvedValue({ id: 'warehouse-1', isDeleted: false }),
    },
    productVariant: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'variant-1',
        sku: 'SKU-1',
        isDeleted: false,
        product: { id: 'product-1', isDeleted: false, dimensionsJson: {} },
      }),
    },
    $transaction: jest.fn((callback: (tx: Record<string, any>) => unknown) =>
      callback(transaction),
    ),
  };
  return Object.assign(Object.create(StorefrontCmsService.prototype), {
    prisma,
  }) as StorefrontCmsService;
}

describe('StorefrontCmsService.applyStockLifecycle', () => {
  const document = {
    docType: 'BE' as const,
    docReference: 'BE-001',
    warehouseId: 'warehouse-1',
    restore: false,
    items: [{ variantId: 'variant-1', quantity: 4 }],
  };

  it('refuses an outbound movement when no stock row exists', async () => {
    const tx = {
      stockMovement: { findUnique: jest.fn().mockResolvedValue(null) },
      stock: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
      },
    };
    const service = createService(tx);

    await expect(
      service.applyStockLifecycle(
        { ...document, docType: 'BS' },
        'operator-1',
      ),
    ).rejects.toThrow(BadRequestException);
    expect(tx.stock.create).not.toHaveBeenCalled();
  });

  it('starts a new inbound stock row at zero and applies the received quantity once', async () => {
    const tx = {
      stockMovement: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
      },
      stock: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 'stock-1',
          physicalQty: 0,
          reservedQty: 0,
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        aggregate: jest.fn().mockResolvedValue({ _sum: { physicalQty: 4 } }),
      },
      product: { update: jest.fn() },
    };
    const service = createService(tx);

    await service.applyStockLifecycle(document, 'operator-1');

    expect(tx.stock.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ physicalQty: 0, reservedQty: 0 }),
      }),
    );
    expect(tx.stock.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { physicalQty: 4 },
      }),
    );
    expect(tx.stockMovement.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          quantityDelta: 4,
          quantityBefore: 0,
          quantityAfter: 4,
          idempotencyKey: expect.any(String),
        }),
      }),
    );
  });

  it('does not reapply a movement that already has the same document key', async () => {
    const tx = {
      stockMovement: {
        findUnique: jest.fn().mockResolvedValue({
          quantityDelta: 4,
          quantityBefore: 0,
          quantityAfter: 4,
        }),
        create: jest.fn(),
      },
      stock: {
        findUnique: jest.fn(),
        create: jest.fn(),
        updateMany: jest.fn(),
      },
    };
    const service = createService(tx);

    const result = await service.applyStockLifecycle(document, 'operator-1');

    expect(result.updatedCount).toBe(1);
    expect(tx.stock.findUnique).not.toHaveBeenCalled();
    expect(tx.stock.updateMany).not.toHaveBeenCalled();
    expect(tx.stockMovement.create).not.toHaveBeenCalled();
  });
});
