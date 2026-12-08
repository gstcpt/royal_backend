import { Test } from '@nestjs/testing';
import { PrismaService } from '../../database/prisma.service';
import { generateOrderProofToken } from '../../common/utils/security.util';
import { StorefrontCmsService } from './storefront-cms.service';

describe('StorefrontCmsService Flouci verification', () => {
  const order = { id: 'order-1', reference: 'CMD-1', totalAmount: 12.5 };
  const payment = {
    id: 'payment-1',
    status: 'PENDING',
    provider: 'FLOUCI',
    providerRef: null,
    providerResponse: { state: 'INITIATED', paymentId: 'flouci-pay-1' },
  };
  const gatewayConfig = {
    flouci: {
      enabled: true,
      appToken: 'test-app-token',
      appSecret: 'test-app-secret',
      verification: {
        enabled: true,
        endpointPath: '/api/payment/{paymentId}',
        method: 'GET',
        headersTemplate: '{"Authorization":"Bearer {appToken}"}',
        bodyTemplate: '{}',
        statusPath: 'result.status',
        successStatuses: 'PAID',
        paymentIdPath: 'result.payment_id',
        transactionIdPath: 'result.transaction_id',
        amountPath: 'result.amount',
        currencyPath: 'result.currency',
        amountUnit: 'MILLIMES',
        returnPaymentIdQueryParam: 'payment_id',
      },
    },
  };

  async function createService() {
    const prisma = {
      order: { findFirst: jest.fn().mockResolvedValue(order) },
      payment: {
        findFirst: jest.fn().mockResolvedValue(payment),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      settings: {
        findUnique: jest.fn().mockResolvedValue({
          value: JSON.stringify(gatewayConfig),
          updatedAt: new Date(),
        }),
      },
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        StorefrontCmsService,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();
    return {
      service: moduleRef.get(StorefrontCmsService),
      prisma,
      moduleRef,
    };
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('marks a payment complete only after authoritative Flouci response validation', async () => {
    const { service, prisma, moduleRef } = await createService();
    jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          result: {
            status: 'PAID',
            payment_id: 'flouci-pay-1',
            transaction_id: 'flouci-txn-1',
            amount: 12500,
            currency: 'TND',
          },
        }),
        { status: 200 },
      ),
    );

    await expect(
      service.verifyFlouciPayment({
        orderReference: order.reference,
        orderToken: generateOrderProofToken(order.id, order.reference),
        paymentId: 'flouci-pay-1',
      }),
    ).resolves.toEqual({ verified: true, status: 'COMPLETED' });

    expect(prisma.payment.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: payment.id,
          status: { in: ['PENDING', 'PROCESSING'] },
          providerRef: null,
        }),
        data: expect.objectContaining({
          status: 'COMPLETED',
          provider: 'FLOUCI',
          providerRef: 'flouci-txn-1',
          paidAt: expect.any(Date),
        }),
      }),
    );
    await moduleRef.close();
  });

  it('leaves payment pending when Flouci has not returned a configured paid status', async () => {
    const { service, prisma, moduleRef } = await createService();
    jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({ result: { status: 'PENDING' } }),
        { status: 200 },
      ),
    );

    await expect(
      service.verifyFlouciPayment({
        orderReference: order.reference,
        orderToken: generateOrderProofToken(order.id, order.reference),
        paymentId: 'flouci-pay-1',
      }),
    ).resolves.toEqual({ verified: false, status: 'PENDING' });
    expect(prisma.payment.updateMany).not.toHaveBeenCalled();
    await moduleRef.close();
  });

  it('rejects a payment ID not issued for this order before contacting Flouci', async () => {
    const { service, moduleRef } = await createService();
    const fetchSpy = jest.spyOn(global, 'fetch');

    await expect(
      service.verifyFlouciPayment({
        orderReference: order.reference,
        orderToken: generateOrderProofToken(order.id, order.reference),
        paymentId: 'payment-from-another-order',
      }),
    ).rejects.toThrow('ne correspond pas à une session initialisée');
    expect(fetchSpy).not.toHaveBeenCalled();
    await moduleRef.close();
  });
});
