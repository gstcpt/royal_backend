import { Decimal } from 'decimal.js';

export type TaxInclusiveLine = {
  amountTtc: Decimal.Value;
  taxRate: Decimal.Value;
};

export function calculateTaxInclusiveTotals(
  lines: TaxInclusiveLine[],
  discountTtc: Decimal.Value = 0,
) {
  const amounts = lines.map((line) => Decimal.max(0, new Decimal(line.amountTtc)));
  const totalGrossTtc = amounts.reduce(
    (total, amount) => total.plus(amount),
    new Decimal(0),
  );
  const discount = Decimal.min(
    totalGrossTtc,
    Decimal.max(0, new Decimal(discountTtc)),
  );

  if (totalGrossTtc.isZero()) {
    return {
      subtotalHT: new Decimal(0),
      taxAmount: new Decimal(0),
      totalTtc: new Decimal(0),
    };
  }

  let allocatedDiscount = new Decimal(0);
  const taxAmount = amounts.reduce((totalTax, amountTtc, index) => {
    const lineDiscount =
      index === amounts.length - 1
        ? discount.minus(allocatedDiscount)
        : discount.times(amountTtc).dividedBy(totalGrossTtc);
    allocatedDiscount = allocatedDiscount.plus(lineDiscount);

    const discountedTtc = Decimal.max(0, amountTtc.minus(lineDiscount));
    const rate = Decimal.max(0, new Decimal(lines[index].taxRate));
    const includedTax = discountedTtc.times(rate).dividedBy(rate.plus(1));
    return totalTax.plus(includedTax);
  }, new Decimal(0));

  const totalTtc = totalGrossTtc.minus(discount);
  return {
    subtotalHT: totalTtc.minus(taxAmount),
    taxAmount,
    totalTtc,
  };
}
