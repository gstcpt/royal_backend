import { BadRequestException } from '@nestjs/common';
import { resolvePosUnitPrice } from './pos-pricing';

describe('resolvePosUnitPrice', () => {
  it('prefers the variant price over product-level prices', () => {
    expect(
      resolvePosUnitPrice({
        sellingPrice: 42.5,
        product: { discountPrice: 39, sellingPrice: 45 },
      }).toNumber(),
    ).toBe(42.5);
  });

  it('uses the product discount price when the variant has no override', () => {
    expect(
      resolvePosUnitPrice({
        sellingPrice: null,
        product: { discountPrice: 39, sellingPrice: 45 },
      }).toNumber(),
    ).toBe(39);
  });

  it('rejects missing, non-finite, or negative catalog prices', () => {
    expect(() => resolvePosUnitPrice({ sellingPrice: null })).toThrow(
      BadRequestException,
    );
    expect(() => resolvePosUnitPrice({ sellingPrice: Number.NaN })).toThrow(
      BadRequestException,
    );
    expect(() => resolvePosUnitPrice({ sellingPrice: -1 })).toThrow(
      BadRequestException,
    );
  });
});
