import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { StorefrontQueryDto } from './storefront-query.dto';

describe('StorefrontQueryDto', () => {
  it('accepts compact=true as a query-string value with implicit conversion enabled', async () => {
    const query = plainToInstance(
      StorefrontQueryDto,
      { compact: 'true' },
      { enableImplicitConversion: true },
    );

    await expect(validate(query)).resolves.toHaveLength(0);
    expect(query.compact).toBe('true');
  });
});
