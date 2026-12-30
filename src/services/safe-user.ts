import type { User } from '@prisma/client';

export function toSafeUser(user: User) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl,
    spendingLimit: user.spendingLimit,
    panicModeEnabled: user.panicModeEnabled,
    biometricsEnabled: user.biometricsEnabled,
    is2FAEnabled: user.is2FAEnabled,
    hasPassword: Boolean(user.passwordHash),
    hasGoogleSignIn: Boolean(user.supabaseUserId),
    lastActiveAt: user.lastActiveAt,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}
