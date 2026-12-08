import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';

export type CarrierStatus =
  | 'PREPARING'
  | 'IN_TRANSIT'
  | 'DELIVERED'
  | 'FAILED_RETURN';

export interface CarrierWebhookContract {
  webhookSecret: string;
  signatureHeader: string;
  signaturePrefix: string;
  signatureAlgorithm: 'sha256' | 'sha512';
  signatureEncoding: 'hex' | 'base64';
  signedPayloadFormat:
    | 'RAW_BODY'
    | 'TIMESTAMP_DOT_BODY'
    | 'TIMESTAMP_NEWLINE_BODY';
  timestampHeader: string;
  timestampUnit?: 'SECONDS' | 'MILLISECONDS';
  replayWindowSeconds: number;
}

export interface CarrierPayloadMapping {
  eventIdPath: string;
  trackingNumberPath: string;
  orderReferencePath: string;
  statusPath: string;
  notePath?: string;
  codCollectedPath?: string;
  statusMapping: Record<string, CarrierStatus>;
}

export interface NormalizedCarrierEvent {
  eventId: string;
  trackingNumber?: string;
  orderReference?: string;
  status: CarrierStatus;
  note?: string;
  codCollected?: boolean;
}

function getHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string {
  const entry = Object.entries(headers).find(
    ([key]) => key.toLowerCase() === name.toLowerCase(),
  )?.[1];
  return Array.isArray(entry) ? String(entry[0] || '') : String(entry || '');
}

export function verifyCarrierWebhookSignature(input: {
  rawBody: Buffer;
  headers: Record<string, string | string[] | undefined>;
  config: CarrierWebhookContract;
  nowMs?: number;
}): boolean {
  const { config } = input;
  if (!Buffer.isBuffer(input.rawBody) || !config.webhookSecret?.trim()) {
    throw new ForbiddenException('Contrat HMAC du webhook transporteur incomplet.');
  }
  if (
    !['sha256', 'sha512'].includes(config.signatureAlgorithm) ||
    !['hex', 'base64'].includes(config.signatureEncoding) ||
    !['RAW_BODY', 'TIMESTAMP_DOT_BODY', 'TIMESTAMP_NEWLINE_BODY'].includes(
      config.signedPayloadFormat,
    ) ||
    !['SECONDS', 'MILLISECONDS', undefined].includes(config.timestampUnit)
  ) {
    throw new ForbiddenException('Paramètres HMAC du webhook invalides.');
  }

  const signatureHeader = config.signatureHeader?.trim();
  if (!signatureHeader || !config.timestampHeader?.trim()) {
    throw new ForbiddenException('En-têtes de signature HMAC non configurés.');
  }

  const supplied = getHeader(input.headers, signatureHeader);
  if (!supplied.startsWith(config.signaturePrefix || '')) {
    throw new ForbiddenException('Signature HMAC du webhook absente ou invalide.');
  }
  const encodedSignature = supplied.slice((config.signaturePrefix || '').length);
  const timestampValue = getHeader(input.headers, config.timestampHeader);
  const parsedTimestamp = Number(timestampValue);
  if (!Number.isFinite(parsedTimestamp) || parsedTimestamp <= 0) {
    throw new ForbiddenException('Horodatage du webhook invalide.');
  }
  const timestampMs =
    config.timestampUnit === 'MILLISECONDS'
      ? parsedTimestamp
      : parsedTimestamp * 1000;
  const nowMs = input.nowMs ?? Date.now();
  const toleranceMs = Number(config.replayWindowSeconds) * 1000;
  if (
    !Number.isFinite(toleranceMs) ||
    toleranceMs < 1_000 ||
    toleranceMs > 86_400_000 ||
    Math.abs(nowMs - timestampMs) > toleranceMs
  ) {
    throw new ForbiddenException('Le webhook est hors de sa fenêtre anti-rejeu.');
  }

  const bodyText = input.rawBody.toString('utf8');
  const signedPayload =
    config.signedPayloadFormat === 'TIMESTAMP_DOT_BODY'
      ? `${timestampValue}.${bodyText}`
      : config.signedPayloadFormat === 'TIMESTAMP_NEWLINE_BODY'
        ? `${timestampValue}\n${bodyText}`
        : bodyText;
  const expected = createHmac(config.signatureAlgorithm, config.webhookSecret)
    .update(signedPayload)
    .digest(config.signatureEncoding);

  let suppliedBytes: Buffer;
  try {
    suppliedBytes = Buffer.from(encodedSignature, config.signatureEncoding);
  } catch {
    throw new ForbiddenException('Encodage de signature HMAC invalide.');
  }
  const expectedBytes = Buffer.from(expected, config.signatureEncoding);
  if (suppliedBytes.toString(config.signatureEncoding) !== encodedSignature) {
    throw new ForbiddenException('Encodage de signature HMAC invalide.');
  }
  if (
    suppliedBytes.length !== expectedBytes.length ||
    !timingSafeEqual(suppliedBytes, expectedBytes)
  ) {
    throw new ForbiddenException('Signature HMAC du webhook invalide.');
  }
  return true;
}

function readPath(payload: unknown, path: string): unknown {
  const segments = String(path || '')
    .split('.')
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (
    segments.length === 0 ||
    segments.some((segment) =>
      ['__proto__', 'prototype', 'constructor'].includes(segment),
    )
  ) {
    return undefined;
  }
  let value: unknown = payload;
  for (const segment of segments) {
    if (!value || typeof value !== 'object') return undefined;
    value = (value as Record<string, unknown>)[segment];
  }
  return value;
}

function readString(payload: unknown, path: string): string | undefined {
  const value = readPath(payload, path);
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const text = String(value).trim();
  return text ? text.slice(0, 512) : undefined;
}

export function extractCarrierWebhookFields(
  payload: unknown,
  mapping: CarrierPayloadMapping,
): NormalizedCarrierEvent {
  const eventId = readString(payload, mapping.eventIdPath);
  const rawStatus = readString(payload, mapping.statusPath);
  const trackingNumber = readString(payload, mapping.trackingNumberPath);
  const orderReference = readString(payload, mapping.orderReferencePath);
  if (!eventId || !rawStatus || (!trackingNumber && !orderReference)) {
    throw new BadRequestException(
      'Le webhook doit contenir un identifiant d’événement, un statut et une référence de livraison.',
    );
  }

  const mappedStatus = Object.entries(mapping.statusMapping || {}).find(
    ([key]) => key.toLowerCase() === rawStatus.toLowerCase(),
  )?.[1];
  if (
    !['PREPARING', 'IN_TRANSIT', 'DELIVERED', 'FAILED_RETURN'].includes(
      String(mappedStatus),
    )
  ) {
    throw new BadRequestException(
      `Statut transporteur non configuré : ${rawStatus}.`,
    );
  }

  const rawCod = mapping.codCollectedPath
    ? readPath(payload, mapping.codCollectedPath)
    : undefined;
  const codCollected =
    typeof rawCod === 'boolean'
      ? rawCod
      : rawCod === 'true' || rawCod === 1
        ? true
        : rawCod === 'false' || rawCod === 0
          ? false
          : undefined;

  return {
    eventId,
    trackingNumber,
    orderReference,
    status: mappedStatus as CarrierStatus,
    note: mapping.notePath ? readString(payload, mapping.notePath) : undefined,
    codCollected,
  };
}
