import { calculateTaxInclusiveTotals } from './tax-inclusive';

describe('calculateTaxInclusiveTotals', () => {
  it('extracts tax from a TTC amount without increasing the amount due', () => {
    const result = calculateTaxInclusiveTotals([{ amountTtc: 119, taxRate: 0.19 }]);

    expect(result.subtotalHT.toFixed(4)).toBe('100.0000');
    expect(result.taxAmount.toFixed(4)).toBe('19.0000');
    expect(result.totalTtc.toFixed(4)).toBe('119.0000');
  });

  it('allocates a TTC coupon discount across mixed tax rates before extracting tax', () => {
    const result = calculateTaxInclusiveTotals(
      [
        { amountTtc: 119, taxRate: 0.19 },
        { amountTtc: 100, taxRate: 0 },
      ],
      21.9,
    );

    expect(result.subtotalHT.toFixed(4)).toBe('180.0000');
    expect(result.taxAmount.toFixed(4)).toBe('17.1000');
    expect(result.totalTtc.toFixed(4)).toBe('197.1000');
  });
});
