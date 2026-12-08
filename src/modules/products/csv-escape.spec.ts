import { escapeCsvCell } from './csv-escape';

describe('escapeCsvCell', () => {
  it.each(['=1+1', '+cmd', '-1+1', '@SUM(A1:A2)'])(
    'neutralizes spreadsheet formulas beginning with %s',
    (value) => {
      expect(escapeCsvCell(value)).toBe(`'${value}`);
    },
  );

  it('keeps ordinary CSV escaping for quotes, commas, and newlines', () => {
    expect(escapeCsvCell('Royal, "Plus"\nEdition')).toBe('"Royal, ""Plus"" Edition"');
  });
});
