import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { SystemRole } from '@royal/shared-types';
import { RootOnlyGuard } from './root-only.guard';

function createContext(roles: unknown): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ user: { roles } }),
    }),
  } as ExecutionContext;
}

describe('RootOnlyGuard', () => {
  const guard = new RootOnlyGuard();

  it('allows the exact ROOT role and rejects SUPER_ADMIN and delegated roles', () => {
    expect(guard.canActivate(createContext([SystemRole.ROOT]))).toBe(true);
    expect(() => guard.canActivate(createContext([SystemRole.SUPER_ADMIN]))).toThrow(
      ForbiddenException,
    );
    expect(() => guard.canActivate(createContext(['ROLE_MANAGER']))).toThrow(
      ForbiddenException,
    );
  });
});
