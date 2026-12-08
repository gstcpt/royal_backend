import { BadRequestException } from '@nestjs/common';
import { CouponType } from '@prisma/client';
import { Decimal } from 'decimal.js';
import { CouponsService } from './coupons.service';

describe('CouponsService.validate', () => {
  const activeCoupon = {
    id: 'coupon-1',
    code: 'TENOFF',
    type: CouponType.PERCENTAGE,
    value: new Decimal(10),
    description: 'Ten percent off',
    minOrderAmount: null,
    maxDiscount: null,
    usageLimit: null,
    usageCount: 0,
    startsAt: null,
    expiresAt: null,
    isActive: true,
    targetType: 'ALL',
    targetIds: null,
    minQuantity: null,
    perUserLimit: null,
  };

  function createService() {
    const prisma = {
      coupon: {
        findUnique: jest.fn().mockResolvedValue(activeCoupon),
      },
      productVariant: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'variant-1',
            productId: 'product-1',
            sellingPrice: null,
            product: {
              id: 'product-1',
              sku: 'SKU-1',
              name: 'Product',
              categoryId: 'category-1',
              brandId: null,
              sellingPrice: new Decimal(120),
              discountPrice: new Decimal(100),
              category: null,
              brand: null,
            },
          },
        ]),
      },
      product: { findMany: jest.fn().mockResolvedValue([]) },
      couponUsage: { count: jest.fn().mockResolvedValue(0) },
    };

    return new CouponsService(prisma as never);
  }

  it('calculates the discount from database prices, not submitted totals or unit prices', async () => {
    const service = createService();
    const result = await service.validate({
      code: 'TENOFF',
      orderAmount: 0.01,
      items: [
        {
          variantId: 'variant-1',
          productId: 'product-1',
          quantity: 2,
          unitPrice: 0.01,
        },
      ],
    });

    expect(result.discountAmount).toBe(20);
    expect(result.netTotal).toBe(180);
  });

  it('rejects coupon validation without server-verifiable cart items', async () => {
    const service = createService();

    await expect(
      service.validate({ code: 'TENOFF', orderAmount: 100 }),
    ).rejects.toThrow(BadRequestException);
  });
});
