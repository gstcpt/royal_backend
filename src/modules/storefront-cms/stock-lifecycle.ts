import { BadRequestException } from '@nestjs/common';

export type StockLifecycleDocumentType =
  | 'BS'
  | 'BL'
  | 'FACT'
  | 'BE'
  | 'BR'
  | 'RET'
  | 'INV'
  | 'TRF';

export function getStockLifecycleDelta(
  docType: StockLifecycleDocumentType,
  restore: boolean | undefined,
  quantity: number,
): number {
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw new BadRequestException('La quantité de mouvement doit être un entier positif.');
  }

  const isInflowDocument = docType === 'BE' || docType === 'BR' || docType === 'RET';
  const isPositive = isInflowDocument ? !restore : Boolean(restore);
  return isPositive ? quantity : -quantity;
}

export function calculateStockAfterMovement(
  physicalQty: number,
  reservedQty: number,
  delta: number,
): number {
  const after = physicalQty + delta;
  if (after < reservedQty) {
    throw new BadRequestException(
      'Le mouvement ne peut pas réduire le stock sous la quantité déjà réservée.',
    );
  }
  return after;
}
