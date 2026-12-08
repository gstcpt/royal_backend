import { createHmac } from 'node:crypto';
import {
  extractCarrierWebhookFields,
  verifyCarrierWebhookSignature,
} from './carrier-webhook-security';

describe('carrier webhook contract helpers', () => {
  const secret = 'local-test-carrier-secret';
  const timestamp = '1796583600';
  const rawBody = Buffer.from('{"event_id":"evt-1","status":"DELIVERED"}');
  const signature = createHmac('sha256', secret)
    .update(`${timestamp}.${rawBody.toString('utf8')}`)
    .digest('hex');

  it('verifies configured HMAC over timestamp and the exact raw body', () => {
    expect(
      verifyCarrierWebhookSignature({
        rawBody,
        headers: {
          'x-event-time': timestamp,
          'x-event-signature': `sha256=${signature}`,
        },
        config: {
          webhookSecret: secret,
          signatureHeader: 'x-event-signature',
          signaturePrefix: 'sha256=',
          signatureAlgorithm: 'sha256',
          signatureEncoding: 'hex',
          signedPayloadFormat: 'TIMESTAMP_DOT_BODY',
          timestampHeader: 'x-event-time',
          replayWindowSeconds: 300,
        },
        nowMs: Number(timestamp) * 1000,
      }),
    ).toBe(true);
  });

  it('rejects stale timestamps and signatures over a changed body', () => {
    expect(() =>
      verifyCarrierWebhookSignature({
        rawBody,
        headers: {
          'x-event-time': timestamp,
          'x-event-signature': `sha256=${signature}`,
        },
        config: {
          webhookSecret: secret,
          signatureHeader: 'x-event-signature',
          signaturePrefix: 'sha256=',
          signatureAlgorithm: 'sha256',
          signatureEncoding: 'hex',
          signedPayloadFormat: 'TIMESTAMP_DOT_BODY',
          timestampHeader: 'x-event-time',
          replayWindowSeconds: 300,
        },
        nowMs: Number(timestamp) * 1000 + 301_000,
      }),
    ).toThrow();

    expect(() =>
      verifyCarrierWebhookSignature({
        rawBody: Buffer.from('{"event_id":"evt-1","status":"FAILED"}'),
        headers: {
          'x-event-time': timestamp,
          'x-event-signature': `sha256=${signature}`,
        },
        config: {
          webhookSecret: secret,
          signatureHeader: 'x-event-signature',
          signaturePrefix: 'sha256=',
          signatureAlgorithm: 'sha256',
          signatureEncoding: 'hex',
          signedPayloadFormat: 'TIMESTAMP_DOT_BODY',
          timestampHeader: 'x-event-time',
          replayWindowSeconds: 300,
        },
        nowMs: Number(timestamp) * 1000,
      }),
    ).toThrow();
  });

  it('maps provider-specific JSON paths and statuses into the normalized delivery event', () => {
    expect(
      extractCarrierWebhookFields(
        {
          event: {
            id: 'evt-1',
            shipment: { tracking: 'TRK-1' },
            state: 'delivered_to_customer',
            order: { reference: 'CMD-1' },
          },
        },
        {
          eventIdPath: 'event.id',
          trackingNumberPath: 'event.shipment.tracking',
          orderReferencePath: 'event.order.reference',
          statusPath: 'event.state',
          statusMapping: { delivered_to_customer: 'DELIVERED' },
        },
      ),
    ).toEqual({
      eventId: 'evt-1',
      trackingNumber: 'TRK-1',
      orderReference: 'CMD-1',
      status: 'DELIVERED',
      note: undefined,
      codCollected: undefined,
    });
  });
});
