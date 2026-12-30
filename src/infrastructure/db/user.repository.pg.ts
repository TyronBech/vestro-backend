import { User } from '@prisma/client';
import { BaseRepositoryPg } from './base.repository.pg';
import { IUserRepository, CreateUserDto, UpdateUserDto } from '../../domain/user/user.repository';

/**
 * Prisma-backed implementation of the User repository.
 */
export class UserRepositoryPg extends BaseRepositoryPg<User, CreateUserDto, UpdateUserDto> implements IUserRepository {
  constructor() {
    super('user');
  }

  async findByEmail(email: string): Promise<User | null> {
    return this.db.user.findUnique({
      where: { email },
    });
  }

  findBySupabaseUserId(supabaseUserId: string): Promise<User | null> {
    return this.db.user.findUnique({ where: { supabaseUserId } });
  }

  async linkGoogleAccount(user: User, supabaseUserId: string): Promise<User | null> {
    const linked = await this.db.user.updateMany({
      where: { id: user.id, email: user.email, passwordHash: user.passwordHash, supabaseUserId: null,
        is2FAEnabled: user.is2FAEnabled, twoFactorSecret: user.twoFactorSecret },
      data: { supabaseUserId },
    });
    const current = await this.findById(user.id);
    return linked.count === 1 || current?.supabaseUserId === supabaseUserId ? current : null;
  }

  async createAuthChallenge(tokenHash: string, userId: string, expiresAt: Date): Promise<void> {
    await this.db.authChallenge.deleteMany({ where: { expiresAt: { lte: new Date() } } });
    await this.db.authChallenge.create({ data: { tokenHash, userId, expiresAt } });
  }

  findAuthChallenge(tokenHash: string) {
    return this.db.authChallenge.findUnique({ where: { tokenHash }, include: { user: true } });
  }

  async consumeAuthChallenge(tokenHash: string, user: User): Promise<boolean> {
    const result = await this.db.authChallenge.deleteMany({
      where: {
        tokenHash,
        expiresAt: { gt: new Date() },
        user: { id: user.id, is2FAEnabled: true, twoFactorSecret: user.twoFactorSecret, passwordHash: user.passwordHash },
      },
    });
    return result.count === 1;
  }

  changePassword(user: User, passwordHash: string, supabaseUserId: string | null): Promise<User | null> {
    return this.db.$transaction(async (tx) => {
      const updated = await tx.user.updateMany({
        where: {
          id: user.id, email: user.email, passwordHash: user.passwordHash, supabaseUserId: user.supabaseUserId,
          is2FAEnabled: user.is2FAEnabled, twoFactorSecret: user.twoFactorSecret,
        },
        data: { passwordHash, supabaseUserId, resetPasswordToken: null, resetPasswordExpires: null },
      });
      if (updated.count !== 1) return null;
      await tx.authChallenge.deleteMany({ where: { userId: user.id } });
      return tx.user.findUnique({ where: { id: user.id } });
    });
  }
}
