import { BadRequestException } from '@nestjs/common';

export type FlouciAmountUnit = 'TND' | 'MILLIMES';

export interface FlouciVerificationContract {
  statusPath: string;
  successStatuses: string[];
  paymentIdPath: string;
  transactionIdPath: string;
  amountPath: string;
  currencyPath: string;
  amountUnit: FlouciAmountUnit;
}

export interface FlouciVerificationResult {
  isPaid: boolean;
  status: string;
  transactionId?: string;
  amountTnd?: number;
  currency?: string;
}

export function isFlouciVerificationConfigured(config: unknown): boolean {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
  const values = config as Record<string, unknown>;
  const method =
    values.method === 'GET' || values.method === 'POST'
      ? values.method
      : null;
  const statuses = Array.isArray(values.successStatuses)
    ? values.successStatuses
    : String(values.successStatuses || '')
        .split(',')
        .map((status) => status.trim())
        .filter(Boolean);
  if (
    values.enabled !== true ||
    !method ||
    !String(values.endpointPath || '').trim() ||
    !String(values.statusPath || '').trim() ||
    !statuses.length ||
    !String(values.paymentIdPath || '').trim() ||
    !String(values.transactionIdPath || '').trim() ||
    !String(values.amountPath || '').trim() ||
    !String(values.currencyPath || '').trim() ||
    !['TND', 'MILLIMES'].includes(String(values.amountUnit)) ||
    !/^[A-Za-z0-9_-]{1,64}$/.test(
      String(values.returnPaymentIdQueryParam || 'payment_id'),
    )
  ) {
    return false;
  }
  try {
    buildFlouciVerificationRequest({
      endpointPath: String(values.endpointPath),
      method,
      headersTemplate: String(values.headersTemplate || '{}'),
      bodyTemplate: String(values.bodyTemplate || '{}'),
      values: {
        paymentId: 'test',
        orderReference: 'test',
        amountTnd: '1.000',
        currency: 'TND',
        appToken: 'test',
        appSecret: 'test',
      },
    });
    return true;
  } catch {
    return false;
  }
}

function getJsonPath(payload: unknown, path: string): unknown {
  const segments = String(path || '')
    .split('.')
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (
    !segments.length ||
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

function requiredText(value: unknown, label: string): string {
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new BadRequestException(`Réponse Flouci sans ${label} vérifiable.`);
  }
  const text = String(value).trim();
  if (!text) {
    throw new BadRequestException(`Réponse Flouci sans ${label} vérifiable.`);
  }
  return text;
}

export function validateFlouciVerificationResponse(input: {
  response: unknown;
  contract: FlouciVerificationContract;
  expectedPaymentId: string;
  expectedAmountTnd: number;
  expectedCurrency?: string;
}): FlouciVerificationResult {
  const status = requiredText(
    getJsonPath(input.response, input.contract.statusPath),
    'statut',
  );
  const isPaid = input.contract.successStatuses.some(
    (successStatus) => successStatus.trim().toLowerCase() === status.toLowerCase(),
  );
  if (!isPaid) return { isPaid: false, status };

  const paymentId = requiredText(
    getJsonPath(input.response, input.contract.paymentIdPath),
    'identifiant de paiement',
  );
  if (paymentId !== input.expectedPaymentId) {
    throw new BadRequestException(
      'La réponse Flouci ne correspond pas au paiement attendu.',
    );
  }
  const transactionId = requiredText(
    getJsonPath(input.response, input.contract.transactionIdPath),
    'identifiant de transaction',
  );
  const amountValue = Number(
    getJsonPath(input.response, input.contract.amountPath),
  );
  if (!Number.isFinite(amountValue) || amountValue < 0) {
    throw new BadRequestException('Montant de réponse Flouci invalide.');
  }
  const amountTnd =
    input.contract.amountUnit === 'MILLIMES' ? amountValue / 1000 : amountValue;
  const currency = requiredText(
    getJsonPath(input.response, input.contract.currencyPath),
    'devise',
  ).toUpperCase();
  const expectedCurrency = String(input.expectedCurrency || 'TND').toUpperCase();
  if (currency !== expectedCurrency) {
    throw new BadRequestException('La devise de paiement Flouci ne correspond pas.');
  }
  if (
    !Number.isFinite(input.expectedAmountTnd) ||
    Math.abs(amountTnd - input.expectedAmountTnd) > 0.0005
  ) {
    throw new BadRequestException('Le montant payé ne correspond pas à la commande.');
  }

  return { isPaid: true, status, transactionId, amountTnd, currency };
}

export function buildFlouciVerificationRequest(input: {
  endpointPath: string;
  method: 'GET' | 'POST';
  headersTemplate: string;
  bodyTemplate: string;
  values: Record<string, string>;
}): { url: string; method: 'GET' | 'POST'; headers: Record<string, string>; body?: string } {
  const endpointPath = input.endpointPath.trim();
  if (
    !endpointPath.startsWith('/') ||
    endpointPath.startsWith('//') ||
    endpointPath.includes('\\') ||
    /[\r\n]/.test(endpointPath)
  ) {
    throw new BadRequestException('Le chemin de vérification Flouci est invalide.');
  }
  const interpolate = (template: string, encodeValues = false) =>
    template.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g, (_match, key: string) => {
      if (!(key in input.values)) {
        throw new BadRequestException(`Variable de requête Flouci inconnue : ${key}.`);
      }
      return encodeValues ? encodeURIComponent(input.values[key]) : input.values[key];
    });

  const url = new URL(interpolate(endpointPath, true), 'https://developers.flouci.com');
  if (url.origin !== 'https://developers.flouci.com') {
    throw new BadRequestException('Hôte de vérification Flouci non autorisé.');
  }

  let parsedHeaders: unknown;
  try {
    parsedHeaders = JSON.parse(input.headersTemplate || '{}');
  } catch {
    throw new BadRequestException('Les en-têtes de vérification Flouci doivent être du JSON valide.');
  }
  if (!parsedHeaders || typeof parsedHeaders !== 'object' || Array.isArray(parsedHeaders)) {
    throw new BadRequestException('Les en-têtes de vérification Flouci doivent être un objet JSON.');
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsedHeaders)) {
    if (
      !/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name) ||
      ['host', 'content-length', 'connection', 'cookie'].includes(name.toLowerCase()) ||
      typeof value !== 'string'
    ) {
      throw new BadRequestException('En-tête de vérification Flouci non autorisé.');
    }
    const interpolated = interpolate(value);
    if (/[\r\n]/.test(interpolated)) {
      throw new BadRequestException('Valeur d’en-tête Flouci invalide.');
    }
    headers[name] = interpolated;
  }

  let body: string | undefined;
  if (input.method === 'POST') {
    let templateValue: unknown;
    try {
      templateValue = JSON.parse(input.bodyTemplate || '{}');
    } catch {
      throw new BadRequestException('Le modèle de requête Flouci doit être du JSON valide.');
    }
    const interpolateValues = (value: unknown): unknown => {
      if (typeof value === 'string') return interpolate(value);
      if (Array.isArray(value)) return value.map(interpolateValues);
      if (value && typeof value === 'object') {
        return Object.fromEntries(
          Object.entries(value).map(([key, nestedValue]) => [
            interpolate(key),
            interpolateValues(nestedValue),
          ]),
        );
      }
      return value;
    };
    body = JSON.stringify(interpolateValues(templateValue));
  }

  return { url: url.toString(), method: input.method, headers, body };
}
