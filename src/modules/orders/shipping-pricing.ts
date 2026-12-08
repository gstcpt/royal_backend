export interface ShippingPriceInput {
  subtotal: number;
  freeShippingThreshold: number;
  standardShippingFee: number;
  freeShippingCoupon: boolean;
  selectedCarrierFee?: number | null;
}

export function resolveShippingPrice(input: ShippingPriceInput): number {
  if (
    input.freeShippingCoupon ||
    input.subtotal <= 0 ||
    input.subtotal >= input.freeShippingThreshold
  ) {
    return 0;
  }

  if (input.selectedCarrierFee !== undefined && input.selectedCarrierFee !== null) {
    return input.selectedCarrierFee;
  }

  return input.standardShippingFee;
}
