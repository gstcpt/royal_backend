import { BadRequestException } from '@nestjs/common';
import { Decimal } from 'decimal.js';

type PosCatalogPrice = {
  sellingPrice?: Decimal.Value | null;
  product?: {
    discountPrice?: Decimal.Value | null;
    sellingPrice?: Decimal.Value | null;
  } | null;
};

export function resolvePosUnitPrice(variant: PosCatalogPrice): Decimal {
  const rawPrice =
    variant.sellingPrice ??
    variant.product?.discountPrice ??
    variant.product?.sellingPrice;

  if (rawPrice === null || rawPrice === undefined) {
    throw new BadRequestException('Le prix de vente de cet article est indisponible.');
  }

  const price = new Decimal(rawPrice);
  if (!price.isFinite() || price.isNegative()) {
    throw new BadRequestException('Le prix de vente de cet article est invalide.');
  }

  return price;
}
