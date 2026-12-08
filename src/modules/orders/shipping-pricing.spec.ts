import { resolveShippingPrice } from './shipping-pricing';

describe('resolveShippingPrice', () => {
  const base = {
    subtotal: 100,
    freeShippingThreshold: 499,
    standardShippingFee: 8,
    freeShippingCoupon: false,
  };

  it('uses the configured standard price when no carrier is explicitly selected', () => {
    expect(resolveShippingPrice(base)).toBe(8);
  });

  it('uses a carrier quote only when the customer explicitly selected one', () => {
    expect(
      resolveShippingPrice({
        ...base,
        selectedCarrierFee: 7,
      }),
    ).toBe(7);
  });

  it.each([
    { freeShippingCoupon: true },
    { subtotal: 499 },
    { subtotal: 0 },
  ])('keeps eligible or empty orders free ($case)', (override) => {
    expect(resolveShippingPrice({ ...base, ...override })).toBe(0);
  });
});
