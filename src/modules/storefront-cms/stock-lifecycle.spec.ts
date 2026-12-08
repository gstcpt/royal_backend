import { BadRequestException } from '@nestjs/common';
import {
  calculateStockAfterMovement,
  getStockLifecycleDelta,
} from './stock-lifecycle';

describe('stock lifecycle calculations', () => {
  it('uses document type and restore state to determine movement direction', () => {
    expect(getStockLifecycleDelta('BE', false, 4)).toBe(4);
    expect(getStockLifecycleDelta('BS', false, 4)).toBe(-4);
    expect(getStockLifecycleDelta('BS', true, 4)).toBe(4);
  });

  it('rejects invalid quantities and reductions below reserved stock', () => {
    expect(() => getStockLifecycleDelta('BE', false, 0)).toThrow(
      BadRequestException,
    );
    expect(() => getStockLifecycleDelta('BE', false, 1.5)).toThrow(
      BadRequestException,
    );
    expect(() => calculateStockAfterMovement(8, 3, -6)).toThrow(
      BadRequestException,
    );
  });
});
