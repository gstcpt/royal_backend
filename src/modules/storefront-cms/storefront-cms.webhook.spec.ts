import { ForbiddenException } from '@nestjs/common';
import { StorefrontCmsService } from './storefront-cms.service';

describe('carrier webhook authentication', () => {
  it.each([
    { isActive: true, webhookSecret: '' },
    { isActive: false, webhookSecret: 'configured-secret' },
  ])(
    'rejects external webhooks that are not configured and active',
    async (carrierConfig) => {
    const service = Object.assign(
      Object.create(StorefrontCmsService.prototype),
      {
        getSysConfig: jest.fn().mockResolvedValue({
          value: [{ code: 'carrier-x', ...carrierConfig }],
        }),
      },
    ) as StorefrontCmsService;

    await expect(
      service.processCarrierWebhook(
        'carrier-x',
        { status: 'DELIVERED' },
        false,
        { rawBody: Buffer.from('{"status":"DELIVERED"}'), headers: {} },
      ),
    ).rejects.toThrow(ForbiddenException);
    },
  );
});
