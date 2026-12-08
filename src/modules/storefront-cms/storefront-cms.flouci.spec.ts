import { ForbiddenException } from '@nestjs/common';
import { StorefrontCmsService } from './storefront-cms.service';

describe('Flouci payment initialization', () => {
  it('requires the order proof token before making a payment request', async () => {
    const service = Object.assign(
      Object.create(StorefrontCmsService.prototype),
      {
        prisma: {
          order: {
            findFirst: jest.fn().mockResolvedValue({
              id: 'order-1',
              reference: 'CMD-1',
              totalAmount: 100,
            }),
          },
        },
        getSysConfig: jest.fn(),
      },
    ) as StorefrontCmsService;

    await expect(
      service.initFlouciPayment({
        orderReference: 'CMD-1',
        orderToken: 'invalid',
        amountTnd: 1,
      }),
    ).rejects.toThrow(ForbiddenException);
    expect(service['getSysConfig']).not.toHaveBeenCalled();
  });
});
