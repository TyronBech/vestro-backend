import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { generateSecret, generateURI, verify } from 'otplib';
import { z } from 'zod';
import type { User } from '@prisma/client';
import { supabase } from '../config/supabase';
import { logger } from '../utils/logger';

import { UserRepositoryPg } from '../infrastructure/db/user.repository.pg';
import { BudgetConfigRepositoryPg } from '../infrastructure/db/budget-config.repository.pg';
import { Result, ok, err } from '../utils/result';
import { env } from '../config/env';
import {
  signupSchema,
  loginSchema,
  verify2faSchema,
  verifySupabaseSchema,
  biometricLoginSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  loginWith2faSchema,
  updatePasswordSchema,
  linkGoogleSchema,
} from '../presentation/schemas/auth.schema';
import { toSafeUser } from './safe-user';

const JWT_SECRET = env.JWT_SECRET;
const JWT_EXPIRES_IN = env.JWT_EXPIRES_IN as any;

const userRepo = new UserRepositoryPg();
const AUTH_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const hashChallenge = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

type AuthResponse = { user: ReturnType<typeof toSafeUser>; token: string; requires2fa?: never } |
  { user: Pick<User, 'id' | 'email'>; token: ''; requires2fa: true; challengeId: string };
type PasswordUpdateError = 'INVALID_CREDENTIALS' | 'ACCOUNT_MISMATCH' | 'INVALID_AUTHENTICATOR_CODE' |
  'PASSWORD_STATE_CHANGED' | 'DB_ERROR';

async function verifyGoogleUser(supabaseToken: string, requireFresh: boolean) {
  const { data, error } = await supabase.auth.getUser(supabaseToken);
  if (error || !data.user || data.user.app_metadata.provider !== 'google') return null;

  // Supabase verified this exact bearer token before we inspect its claims.
  const claims = jwt.decode(supabaseToken);
  if (!claims || typeof claims === 'string' || claims.sub !== data.user.id || !Array.isArray(claims.amr)) return null;
  const oauth = claims.amr.find((method) => method.method === 'oauth' && typeof method.timestamp === 'number');
  if (!oauth) return null;
  const ageMs = Date.now() - oauth.timestamp * 1000;
  if (requireFresh && (ageMs < -5000 || ageMs > AUTH_CHALLENGE_TTL_MS)) return null;

  const email = data.user.email_confirmed_at ? data.user.email : undefined;
  return { id: data.user.id, email, name: data.user.user_metadata?.full_name as string | undefined };
}

function isUniqueConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002';
}

export class AuthService {
  // ── Email / Password ────────────────────────────────────────────────────────

  /**
   * Registers a new user with email and password.
   * @param input Validated signup payload
   * @returns The created user and JWT, or an error code
   */
  static async signup(
    input: z.infer<typeof signupSchema>['body'],
  ): Promise<Result<{ user: any; token: string }, 'USER_EXISTS' | 'DB_ERROR'>> {
    try {
      logger.info(`Executing signup service for email: ${input.email}`);
      const existingUser = await userRepo.findByEmail(input.email);
      if (existingUser) {
        logger.warn(`Signup failed: User already exists for email: ${input.email}`);
        return err('USER_EXISTS');
      }

      logger.info(`Hashing password for new user: ${input.email}`);
      const passwordHash = await bcrypt.hash(input.password, 10);

      const user = await userRepo.create({
        email: input.email,
        name: input.name,
        passwordHash,
      });

      // Automatically create a default BudgetConfig for the new user
      const budgetRepo = new BudgetConfigRepositoryPg();
      await budgetRepo.create(user.id, {
        name: 'Primary Job',
        netSalary: 2500000, // Default ₱25,000.00 (in cents)
        needsRate: 0.50,
        wantsRate: 0.30,
        savingsRate: 0.10,
        investmentsRate: 0.10,
        cashAmount: 0,
      });

      const token = this.generateToken(user.id, user.email, false);
      logger.info(`Signup service completed successfully for user: ${input.email}`);
      return ok({ user: toSafeUser(user), token });
    } catch (error) {
      logger.error(`Signup service DB_ERROR for email ${input.email}:`, error);
      return err('DB_ERROR');
    }
  }

  /**
   * Authenticates a user with email and password.
   * If 2FA is enabled, returns a requires2fa flag instead of a token.
   * @param input Validated login payload
   */
  static async login(
    input: z.infer<typeof loginSchema>['body'],
  ): Promise<Result<AuthResponse, 'INVALID_CREDENTIALS' | 'DB_ERROR'>> {
    try {
      logger.info(`Executing login service for email: ${input.email}`);
      const user = await userRepo.findByEmail(input.email);
      if (!user || !user.passwordHash || (input.expectedUserId && user.id !== input.expectedUserId)) {
        logger.warn(`Login failed: User not found or no password hash for email: ${input.email}`);
        return err('INVALID_CREDENTIALS');
      }

      const isValid = await bcrypt.compare(input.password, user.passwordHash);
      if (!isValid) {
        logger.warn(`Login failed: Invalid password for email: ${input.email}`);
        return err('INVALID_CREDENTIALS');
      }

      return ok(await this.completePrimaryAuthentication(user));
    } catch (error) {
      logger.error(`Login service DB_ERROR for email ${input.email}:`, error);
      return err('DB_ERROR');
    }
  }

  // ── Google OAuth via Supabase ────────────────────────────────────────────────

  /**
   * Verifies a Supabase OAuth token and creates/retrieves the local user.
   * @param input Validated supabase token payload
   */
  static async verifySupabaseLogin(
    input: z.infer<typeof verifySupabaseSchema>['body'],
  ): Promise<Result<AuthResponse, 'INVALID_CREDENTIALS' | 'ACCOUNT_MISMATCH' | 'GOOGLE_LINK_REQUIRED' | 'DB_ERROR'>> {
    try {
      const google = await verifyGoogleUser(input.supabaseToken, Boolean(input.expectedUserId));
      if (!google) return err('INVALID_CREDENTIALS');

      let user = await userRepo.findBySupabaseUserId(google.id);
      if (!user && google.email) user = await userRepo.findByEmail(google.email);
      if (input.expectedUserId && user?.id !== input.expectedUserId) return err('ACCOUNT_MISMATCH');
      if (user?.supabaseUserId && user.supabaseUserId !== google.id) return err('ACCOUNT_MISMATCH');
      if (user?.passwordHash && !user.supabaseUserId) return err('GOOGLE_LINK_REQUIRED');

      if (!user) {
        if (!google.email) return err('INVALID_CREDENTIALS');
        try {
          user = await userRepo.create({
            email: google.email,
            name: google.name || 'User',
            supabaseUserId: google.id,
          });

          // Automatically create a default BudgetConfig for the new OAuth user
          const budgetRepo = new BudgetConfigRepositoryPg();
          await budgetRepo.create(user.id, {
            name: 'Primary Job',
            netSalary: 2500000, // Default ₱25,000.00 (in cents)
            needsRate: 0.50,
            wantsRate: 0.30,
            savingsRate: 0.10,
            investmentsRate: 0.10,
            cashAmount: 0,
          });
        } catch (error) {
          if (!isUniqueConflict(error)) throw error;
          user = await userRepo.findBySupabaseUserId(google.id);
          if (!user) return err('ACCOUNT_MISMATCH');
        }
      }

      if (!user.supabaseUserId && !user.passwordHash) {
        user = await userRepo.linkGoogleAccount(user, google.id);
        if (!user) return err('ACCOUNT_MISMATCH');
      }

      return ok(await this.completePrimaryAuthentication(user));
    } catch (error) {
      if (isUniqueConflict(error)) return err('ACCOUNT_MISMATCH');
      logger.error('Google authentication failed with a database error');
      return err('DB_ERROR');
    }
  }

  static async updatePassword(
    userId: string,
    input: z.infer<typeof updatePasswordSchema>['body'],
  ): Promise<Result<ReturnType<typeof toSafeUser>, PasswordUpdateError>> {
    try {
      if (input.expectedUserId !== userId) return err('ACCOUNT_MISMATCH');
      const user = await userRepo.findById(userId);
      if (!user) return err('INVALID_CREDENTIALS');
      let googleId = user.supabaseUserId;

      if (input.method === 'google') {
        const google = await verifyGoogleUser(input.supabaseToken, true);
        if (!google) return err('INVALID_CREDENTIALS');
        const matches = googleId ? googleId === google.id : !user.passwordHash && user.email === google.email;
        if (!matches) return err('ACCOUNT_MISMATCH');
        googleId = google.id;
      } else if (!user.passwordHash || !await bcrypt.compare(input.currentPassword, user.passwordHash)) {
        return err('INVALID_CREDENTIALS');
      }

      if (!await this.verifyAuthenticator(user, input.authenticatorCode)) {
        return err('INVALID_AUTHENTICATOR_CODE');
      }

      const passwordHash = await bcrypt.hash(input.newPassword, 10);
      const updated = await userRepo.changePassword(user, passwordHash, googleId);
      return updated ? ok(toSafeUser(updated)) : err('PASSWORD_STATE_CHANGED');
    } catch (error) {
      if (isUniqueConflict(error)) return err('ACCOUNT_MISMATCH');
      logger.error('Password update failed with a database error');
      return err('DB_ERROR');
    }
  }

  static async linkGoogleAccount(
    userId: string,
    input: z.infer<typeof linkGoogleSchema>['body'],
  ): Promise<Result<ReturnType<typeof toSafeUser>, PasswordUpdateError>> {
    try {
      if (input.expectedUserId !== userId) return err('ACCOUNT_MISMATCH');
      const user = await userRepo.findById(userId);
      if (!user?.passwordHash || !await bcrypt.compare(input.currentPassword, user.passwordHash)) {
        return err('INVALID_CREDENTIALS');
      }

      const google = await verifyGoogleUser(input.supabaseToken, true);
      if (!google) return err('INVALID_CREDENTIALS');
      if (user.supabaseUserId ? user.supabaseUserId !== google.id : user.email !== google.email) {
        return err('ACCOUNT_MISMATCH');
      }
      if (!await this.verifyAuthenticator(user, input.authenticatorCode)) return err('INVALID_AUTHENTICATOR_CODE');

      const linked = user.supabaseUserId ? user : await userRepo.linkGoogleAccount(user, google.id);
      return linked ? ok(toSafeUser(linked)) : err('PASSWORD_STATE_CHANGED');
    } catch (error) {
      if (isUniqueConflict(error)) return err('ACCOUNT_MISMATCH');
      logger.error('Google account linking failed');
      return err('DB_ERROR');
    }
  }

  private static async verifyAuthenticator(user: User, code?: string): Promise<boolean> {
    if (!user.is2FAEnabled) return true;
    if (!code || !user.twoFactorSecret) return false;
    return (await verify({ token: code, secret: user.twoFactorSecret })).valid;
  }

  private static async completePrimaryAuthentication(user: User): Promise<AuthResponse> {
    if (user.is2FAEnabled) {
      const challengeId = crypto.randomBytes(32).toString('hex');
      await userRepo.createAuthChallenge(hashChallenge(challengeId), user.id, new Date(Date.now() + AUTH_CHALLENGE_TTL_MS));
      return { user: { id: user.id, email: user.email }, requires2fa: true, challengeId, token: '' };
    }
    const updated = await userRepo.update(user.id, { lastActiveAt: new Date() });
    return { user: toSafeUser(updated), token: this.generateToken(updated.id, updated.email, false) };
  }

  // ── Google Authenticator (TOTP / 2FA) ───────────────────────────────────────

  /**
   * Generates a new TOTP secret and otpauth URI for QR code display.
   * Stores the secret on the user record (not yet enabled until verified).
   * @param userId Authenticated user's ID from JWT
   */
  static async generate2faSecret(
    userId: string,
  ): Promise<Result<{ secret: string; otpauthUrl: string }, 'USER_NOT_FOUND' | 'DB_ERROR'>> {
    try {
      logger.info(`Executing generate2faSecret service for userId: ${userId}`);
      const user = await userRepo.findById(userId);
      if (!user) {
        logger.warn(`generate2faSecret failed: User not found for userId: ${userId}`);
        return err('USER_NOT_FOUND');
      }

      const secret = generateSecret();
      const otpauthUrl = generateURI({ label: user.email, issuer: 'Vestro', secret });

      await userRepo.update(userId, { twoFactorSecret: secret });

      logger.info(`generate2faSecret service completed successfully for userId: ${userId}`);
      return ok({ secret, otpauthUrl });
    } catch (error) {
      logger.error(`generate2faSecret service DB_ERROR for userId ${userId}:`, error);
      return err('DB_ERROR');
    }
  }

  /**
   * Verifies a TOTP token against the user's secret and enables 2FA.
   * @param input Validated 2FA verification payload
   */
  static async verifyAndEnable2fa(
    input: z.infer<typeof verify2faSchema>['body'],
  ): Promise<Result<boolean, 'USER_NOT_FOUND' | 'INVALID_TOKEN' | 'DB_ERROR'>> {
    try {
      logger.info(`Executing verifyAndEnable2fa service for userId: ${input.userId}`);
      const user = await userRepo.findById(input.userId);
      if (!user || !user.twoFactorSecret) {
        logger.warn(`verifyAndEnable2fa failed: User not found or secret missing for userId: ${input.userId}`);
        return err('USER_NOT_FOUND');
      }

      const { valid: isValid } = await verify({ token: input.token, secret: user.twoFactorSecret });
      if (!isValid) {
        logger.warn(`verifyAndEnable2fa failed: Invalid token for userId: ${input.userId}`);
        return err('INVALID_TOKEN');
      }

      await userRepo.update(user.id, { is2FAEnabled: true });

      logger.info(`verifyAndEnable2fa service completed successfully for userId: ${input.userId}`);
      return ok(true);
    } catch (error) {
      logger.error(`verifyAndEnable2fa service DB_ERROR for userId ${input.userId}:`, error);
      return err('DB_ERROR');
    }
  }

  /**
   * Completes login for a 2FA-enabled user by verifying the TOTP token.
   * @param input Validated 2FA login payload
   */
  static async loginWith2fa(
    input: z.infer<typeof loginWith2faSchema>['body'],
  ): Promise<Result<{ user: ReturnType<typeof toSafeUser>; token: string }, 'INVALID_CHALLENGE' | 'INVALID_TOKEN' | 'DB_ERROR'>> {
    try {
      const tokenHash = hashChallenge(input.challengeId);
      const challenge = await userRepo.findAuthChallenge(tokenHash);
      if (!challenge || challenge.expiresAt.getTime() <= Date.now()) return err('INVALID_CHALLENGE');
      const { user } = challenge;
      if (!user.twoFactorSecret || !user.is2FAEnabled) return err('INVALID_CHALLENGE');

      const { valid } = await verify({ token: input.token, secret: user.twoFactorSecret });
      if (!valid) return err('INVALID_TOKEN');
      if (!await userRepo.consumeAuthChallenge(tokenHash, user)) return err('INVALID_CHALLENGE');

      const updated = await userRepo.update(user.id, { lastActiveAt: new Date() });
      return ok({ user: toSafeUser(updated), token: this.generateToken(updated.id, updated.email, true) });
    } catch {
      logger.error('Authenticator challenge could not be completed');
      return err('DB_ERROR');
    }
  }

  // ── Biometrics (Session Timeout Re-auth) ────────────────────────────────────

  /**
   * Generates a random biometric key, hashes it with bcrypt, and stores
   * the hash on the user record. The raw key is returned once for the
   * mobile device to store in its secure enclave (expo-secure-store).
   * @param userId Authenticated user's ID from JWT
   */
  static async enableBiometrics(
    userId: string,
  ): Promise<Result<{ biometricKey: string }, 'USER_NOT_FOUND' | 'DB_ERROR'>> {
    try {
      logger.info(`Executing enableBiometrics service for userId: ${userId}`);
      const user = await userRepo.findById(userId);
      if (!user) {
        logger.warn(`enableBiometrics failed: User not found for userId: ${userId}`);
        return err('USER_NOT_FOUND');
      }

      const rawKey = crypto.randomBytes(32).toString('hex');
      const biometricKeyHash = await bcrypt.hash(rawKey, 10);

      await userRepo.update(userId, { biometricsEnabled: true, biometricKeyHash });

      logger.info(`enableBiometrics service completed successfully for userId: ${userId}`);
      return ok({ biometricKey: rawKey });
    } catch (error) {
      logger.error(`enableBiometrics service DB_ERROR for userId ${userId}:`, error);
      return err('DB_ERROR');
    }
  }

  /**
   * Disables biometrics for the authenticated user and clears the biometric key hash.
   * @param userId Authenticated user's ID
   */
  static async disableBiometrics(
    userId: string,
  ): Promise<Result<boolean, 'USER_NOT_FOUND' | 'DB_ERROR'>> {
    try {
      logger.info(`Executing disableBiometrics service for userId: ${userId}`);
      const user = await userRepo.findById(userId);
      if (!user) {
        logger.warn(`disableBiometrics failed: User not found for userId: ${userId}`);
        return err('USER_NOT_FOUND');
      }

      await userRepo.update(userId, {
        biometricsEnabled: false,
        biometricKeyHash: null,
      });

      logger.info(`disableBiometrics service completed successfully for userId: ${userId}`);
      return ok(true);
    } catch (error) {
      logger.error(`disableBiometrics service DB_ERROR for userId ${userId}:`, error);
      return err('DB_ERROR');
    }
  }

  /**
   * Disables two-factor authentication (2FA) for the user and clears the 2FA secret.
   * @param userId Authenticated user's ID
   */
  static async disable2fa(
    userId: string,
  ): Promise<Result<boolean, 'USER_NOT_FOUND' | 'DB_ERROR'>> {
    try {
      logger.info(`Executing disable2fa service for userId: ${userId}`);
      const user = await userRepo.findById(userId);
      if (!user) {
        logger.warn(`disable2fa failed: User not found for userId: ${userId}`);
        return err('USER_NOT_FOUND');
      }

      await userRepo.update(userId, {
        is2FAEnabled: false,
        twoFactorSecret: null,
      });

      logger.info(`disable2fa service completed successfully for userId: ${userId}`);
      return ok(true);
    } catch (error) {
      logger.error(`disable2fa service DB_ERROR for userId ${userId}:`, error);
      return err('DB_ERROR');
    }
  }


  /**
   * Authenticates a user via biometric key comparison against the stored hash.
   * @param input Validated biometric login payload
   */
  static async biometricLogin(
    input: z.infer<typeof biometricLoginSchema>['body'],
  ): Promise<Result<{ user: any; token: string }, 'INVALID_CREDENTIALS' | 'DB_ERROR'>> {
    try {
      logger.info(`Executing biometricLogin service for userId: ${input.userId}`);
      const user = await userRepo.findById(input.userId);
      if (!user || !user.biometricsEnabled || !user.biometricKeyHash) {
        logger.warn(`biometricLogin failed: User not found or biometrics disabled for userId: ${input.userId}`);
        return err('INVALID_CREDENTIALS');
      }

      const isValid = await bcrypt.compare(input.biometricKey, user.biometricKeyHash);
      if (!isValid) {
        logger.warn(`biometricLogin failed: Invalid biometric key for userId: ${input.userId}`);
        return err('INVALID_CREDENTIALS');
      }

      await userRepo.update(user.id, { lastActiveAt: new Date() });

      const token = this.generateToken(user.id, user.email, user.is2FAEnabled);
      logger.info(`biometricLogin service completed successfully for userId: ${input.userId}`);
      return ok({ user: toSafeUser(user), token });
    } catch (error) {
      logger.error(`biometricLogin service DB_ERROR for userId ${input.userId}:`, error);
      return err('DB_ERROR');
    }
  }

  // ── Password Reset ─────────────────────────────────────────────────────────

  /**
   * Generates a 6-digit OTP for password reset and stores it on the user.
   * Returns success regardless of whether the email exists (prevents enumeration).
   * @param input Validated forgot-password payload
   */
  static async forgotPassword(
    input: z.infer<typeof forgotPasswordSchema>['body'],
  ): Promise<Result<{ success: boolean }, 'DB_ERROR'>> {
    try {
      logger.info(`Executing forgotPassword service for email: ${input.email}`);
      const user = await userRepo.findByEmail(input.email);
      if (!user || !user.passwordHash || user.supabaseUserId) {
        // Return ok to prevent user enumeration
        logger.warn(`Forgot password request for non-existent email: ${input.email}`);
        return ok({ success: true });
      }

      // Generate a 6-digit random OTP
      const otp = Math.floor(100000 + Math.random() * 900000).toString();
      const expires = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes

      await userRepo.update(user.id, {
        resetPasswordToken: otp,
        resetPasswordExpires: expires,
      });

      // Log OTP to console for development use
      logger.info(`[PASSWORD RESET OTP] OTP for ${input.email} is ${otp}`);

      return ok({ success: true });
    } catch (error) {
      logger.error(`forgotPassword service DB_ERROR for email ${input.email}:`, error);
      return err('DB_ERROR');
    }
  }

  /**
   * Verifies the OTP and resets the user's password.
   * @param input Validated reset-password payload
   */
  static async resetPassword(
    input: z.infer<typeof resetPasswordSchema>['body'],
  ): Promise<Result<{ success: boolean }, 'USER_NOT_FOUND' | 'INVALID_OR_EXPIRED_OTP' | 'DB_ERROR'>> {
    try {
      logger.info(`Executing resetPassword service for email: ${input.email}`);
      const user = await userRepo.findByEmail(input.email);
      if (!user || !user.passwordHash || user.supabaseUserId) {
        logger.warn(`resetPassword failed: User not found for email: ${input.email}`);
        return err('USER_NOT_FOUND');
      }

      if (
        !user.resetPasswordToken ||
        !user.resetPasswordExpires ||
        user.resetPasswordToken !== input.otp ||
        user.resetPasswordExpires.getTime() < Date.now()
      ) {
        logger.warn(`resetPassword failed: Invalid or expired OTP for email: ${input.email}`);
        return err('INVALID_OR_EXPIRED_OTP');
      }

      const passwordHash = await bcrypt.hash(input.newPassword, 10);

      await userRepo.update(user.id, {
        passwordHash,
        resetPasswordToken: null,
        resetPasswordExpires: null,
      });

      logger.info(`resetPassword service completed successfully for email: ${input.email}`);
      return ok({ success: true });
    } catch (error) {
      logger.error(`resetPassword service DB_ERROR for email ${input.email}:`, error);
      return err('DB_ERROR');
    }
  }

  // ── Shared ──────────────────────────────────────────────────────────────────

  /**
   * Generates a signed JWT with the user's identity and 2FA verification state.
   * @param id User ID
   * @param email User email
   * @param is2FAVerified Whether 2FA was verified in this session
   */
  private static generateToken(id: string, email: string, is2FAVerified: boolean): string {
    return jwt.sign({ id, email, is2FAVerified }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
  }
}
