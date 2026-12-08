import {
  buildFlouciVerificationRequest,
  validateFlouciVerificationResponse,
} from './flouci-verification';

describe('Flouci server-side verification helpers', () => {
  const contract = {
    statusPath: 'result.status',
    successStatuses: ['PAID'],
    paymentIdPath: 'result.payment_id',
    transactionIdPath: 'result.transaction_id',
    amountPath: 'result.amount',
    currencyPath: 'result.currency',
    amountUnit: 'MILLIMES' as const,
  };

  it('only accepts configured paid status with matching transaction, amount and currency', () => {
    expect(
      validateFlouciVerificationResponse({
        response: {
          result: {
            status: 'paid',
            payment_id: 'pay-1',
            transaction_id: 'txn-1',
            amount: 12500,
            currency: 'TND',
          },
        },
        contract,
        expectedPaymentId: 'pay-1',
        expectedAmountTnd: 12.5,
      }),
    ).toMatchObject({ isPaid: true, transactionId: 'txn-1', amountTnd: 12.5 });

    expect(
      validateFlouciVerificationResponse({
        response: { result: { status: 'PENDING' } },
        contract,
        expectedPaymentId: 'pay-1',
        expectedAmountTnd: 12.5,
      }),
    ).toEqual({ isPaid: false, status: 'PENDING' });
  });

  it.each([
    {
      result: {
        status: 'PAID',
        payment_id: 'other-payment',
        transaction_id: 'txn-1',
        amount: 12500,
        currency: 'TND',
      },
    },
    {
      result: {
        status: 'PAID',
        payment_id: 'pay-1',
        transaction_id: 'txn-1',
        amount: 12500,
        currency: 'EUR',
      },
    },
    {
      result: {
        status: 'PAID',
        payment_id: 'pay-1',
        transaction_id: 'txn-1',
        amount: 12499,
        currency: 'TND',
      },
    },
  ])('rejects mismatched payment identity, amount or currency', (response) => {
    expect(() =>
      validateFlouciVerificationResponse({
        response,
        contract,
        expectedPaymentId: 'pay-1',
        expectedAmountTnd: 12.5,
      }),
    ).toThrow();
  });

  it('builds a constrained HTTPS request and rejects untrusted host/path attempts', () => {
    expect(
      buildFlouciVerificationRequest({
        endpointPath: '/api/payment/{paymentId}',
        method: 'POST',
        headersTemplate: '{"Authorization":"Bearer {appToken}"}',
        bodyTemplate: '{"payment_id":"{paymentId}"}',
        values: { paymentId: 'pay-1', appToken: 'token' },
      }),
    ).toMatchObject({
      url: 'https://developers.flouci.com/api/payment/pay-1',
      method: 'POST',
      headers: { Authorization: 'Bearer token' },
      body: '{"payment_id":"pay-1"}',
    });

    expect(() =>
      buildFlouciVerificationRequest({
        endpointPath: '//attacker.example/steal',
        method: 'GET',
        headersTemplate: '{}',
        bodyTemplate: '',
        values: {},
      }),
    ).toThrow();
  });
});
