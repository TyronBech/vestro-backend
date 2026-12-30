import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import type { User } from '@prisma/client';
import { loginWith2faSchema, updatePasswordSchema } from '../src/presentation/schemas/auth.schema';

const mockUserRepo = {
  findById: jest.fn(),
  findByEmail: jest.fn(),
  findBySupabaseUserId: jest.fn(),
  linkGoogleAccount: jest.fn(),
  update: jest.fn(),
  create: jest.fn(),
  changePassword: jest.fn(),
  createAuthChallenge: jest.fn(),
  findAuthChallenge: jest.fn(),
  consumeAuthChallenge: jest.fn(),
};
const mockGetUser = jest.fn();
const mockVerify = jest.fn();

jest.mock('../src/infrastructure/db/user.repository.pg', () => ({ UserRepositoryPg: jest.fn(() => mockUserRepo) }));
jest.mock('../src/infrastructure/db/budget-config.repository.pg', () => ({ BudgetConfigRepositoryPg: jest.fn() }));
jest.mock('../src/config/supabase', () => ({ supabase: { auth: { getUser: mockGetUser } } }));
jest.mock('../src/config/env', () => ({ env: { JWT_SECRET: 'isolated-test-fixture', JWT_EXPIRES_IN: '15m' } }));
jest.mock('../src/utils/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('otplib', () => ({ verify: mockVerify }));

const { AuthService } = require('../src/services/auth.service') as typeof import('../src/services/auth.service');
const { AuthController } = require('../src/presentation/controllers/auth.controller') as typeof import('../src/presentation/controllers/auth.controller');

const userId = '85ef7d5a-5f73-46e5-a625-e78df38b55ae';
const otherId = '9f1ccdc2-b184-4cfd-b153-53f424689ae2';
const googleId = 'db89f960-8746-4353-8d44-ddc96332aecd';
const email = 'alice@example.test';
const firstPassword = 'Example password 1';

function account(overrides: Partial<User> = {}): User {
  return {
    id: userId, email, name: 'Alice', passwordHash: null, supabaseUserId: null, avatarUrl: null,
    twoFactorSecret: null, is2FAEnabled: false, biometricsEnabled: false, biometricKeyHash: null,
    panicModeEnabled: false, spendingLimit: null, resetPasswordToken: null, resetPasswordExpires: null,
    lastActiveAt: new Date(), createdAt: new Date(), updatedAt: new Date(), ...overrides,
  };
}

function googleProof(ageSeconds = 0, provider = 'google') {
  mockGetUser.mockResolvedValue({
    data: { user: { id: googleId, email, email_confirmed_at: new Date().toISOString(), app_metadata: { provider }, user_metadata: {} } },
    error: null,
  });
  return jwt.sign({ sub: googleId, amr: [{ method: 'oauth', timestamp: Math.floor(Date.now() / 1000) - ageSeconds }] }, 'isolated-supabase-fixture');
}

beforeEach(() => {
  jest.resetAllMocks();
  mockUserRepo.findById.mockResolvedValue(account());
  mockUserRepo.findByEmail.mockResolvedValue(account());
  mockUserRepo.linkGoogleAccount.mockImplementation(async (user, id) => ({ ...user, supabaseUserId: id }));
  mockUserRepo.update.mockResolvedValue(account({ supabaseUserId: googleId }));
  mockUserRepo.changePassword.mockImplementation(async (user, passwordHash, id) => ({ ...user, passwordHash, supabaseUserId: id }));
});

test('an existing Google-only account sets a password and both methods resolve its existing Vestro identity', async () => {
  const supabaseToken = googleProof();
  const result = await AuthService.updatePassword(userId, { method: 'google', supabaseToken, expectedUserId: userId, newPassword: firstPassword });
  expect(result).toMatchObject({ ok: true, value: { id: userId, hasPassword: true, hasGoogleSignIn: true } });
  if (!result.ok) throw new Error('Expected password setup to succeed');
  expect(result.value).not.toHaveProperty('passwordHash');
  expect(result.value).not.toHaveProperty('supabaseUserId');
  const passwordHash = mockUserRepo.changePassword.mock.calls[0][1];
  const linked = account({ passwordHash, supabaseUserId: googleId });
  mockUserRepo.findByEmail.mockResolvedValue(linked);
  mockUserRepo.findBySupabaseUserId.mockResolvedValue(linked);
  mockUserRepo.update.mockResolvedValue(linked);

  const passwordLogin = await AuthService.login({ email, password: firstPassword, expectedUserId: userId });
  const googleLogin = await AuthService.verifySupabaseLogin({ supabaseToken, expectedUserId: userId });
  for (const login of [passwordLogin, googleLogin]) {
    expect(login).toMatchObject({ ok: true, value: { token: expect.any(String), user: { id: userId, hasPassword: true } } });
    if (login.ok) expect(login.value.user).not.toHaveProperty('twoFactorSecret');
  }
  expect(mockUserRepo.create).not.toHaveBeenCalled();
});

test('changing a password checks the current password and the actual authenticator result', async () => {
  const current = account({ passwordHash: await bcrypt.hash(firstPassword, 4), is2FAEnabled: true, twoFactorSecret: 'fixture' });
  mockUserRepo.findById.mockResolvedValue(current);
  mockVerify.mockResolvedValue({ valid: false });
  const request = { method: 'password' as const, expectedUserId: userId, currentPassword: firstPassword, newPassword: 'Replacement password', authenticatorCode: '000000' };
  expect(await AuthService.updatePassword(userId, { ...request, currentPassword: 'wrong password' })).toEqual({ ok: false, error: 'INVALID_CREDENTIALS' });
  expect(await AuthService.updatePassword(userId, request)).toEqual({ ok: false, error: 'INVALID_AUTHENTICATOR_CODE' });
  expect(mockUserRepo.changePassword).not.toHaveBeenCalled();
  mockVerify.mockResolvedValue({ valid: true });
  expect(await AuthService.updatePassword(userId, request)).toMatchObject({ ok: true, value: { hasPassword: true } });
  const newHash = mockUserRepo.changePassword.mock.calls[0][1];
  expect(await bcrypt.compare(firstPassword, newHash)).toBe(false);
  expect(await bcrypt.compare(request.newPassword, newHash)).toBe(true);
});

test('Google recovery cannot create, switch, or relink a locked account', async () => {
  const supabaseToken = googleProof();
  expect(await AuthService.verifySupabaseLogin({ supabaseToken, expectedUserId: otherId })).toEqual({ ok: false, error: 'ACCOUNT_MISMATCH' });
  mockUserRepo.findByEmail.mockResolvedValue(account({ supabaseUserId: otherId }));
  expect(await AuthService.verifySupabaseLogin({ supabaseToken, expectedUserId: userId })).toEqual({ ok: false, error: 'ACCOUNT_MISMATCH' });
  mockUserRepo.findByEmail.mockResolvedValue(null);
  expect(await AuthService.verifySupabaseLogin({ supabaseToken, expectedUserId: userId })).toEqual({ ok: false, error: 'ACCOUNT_MISMATCH' });
  expect(mockUserRepo.create).not.toHaveBeenCalled();
  expect(mockUserRepo.linkGoogleAccount).not.toHaveBeenCalled();
});

test('Google password proof must be recent and match the authenticated Vestro account', async () => {
  const request = { method: 'google' as const, expectedUserId: userId, newPassword: firstPassword };
  expect(await AuthService.updatePassword(userId, { ...request, supabaseToken: googleProof(301) })).toEqual({ ok: false, error: 'INVALID_CREDENTIALS' });
  expect(await AuthService.updatePassword(userId, { ...request, supabaseToken: googleProof(0, 'email') })).toEqual({ ok: false, error: 'INVALID_CREDENTIALS' });
  const supabaseToken = googleProof();
  expect(await AuthService.updatePassword(otherId, { ...request, supabaseToken })).toEqual({ ok: false, error: 'ACCOUNT_MISMATCH' });
  mockUserRepo.findById.mockResolvedValue(account({ supabaseUserId: otherId }));
  expect(await AuthService.updatePassword(userId, { ...request, supabaseToken })).toEqual({ ok: false, error: 'ACCOUNT_MISMATCH' });
  expect(mockUserRepo.changePassword).not.toHaveBeenCalled();
});

test('Google first factor issues a hashed challenge and a valid second factor can consume it once', async () => {
  const linked = account({ supabaseUserId: googleId, twoFactorSecret: 'fixture', is2FAEnabled: true });
  mockUserRepo.findBySupabaseUserId.mockResolvedValue(linked);
  mockUserRepo.update.mockResolvedValue(linked);
  const first = await AuthService.verifySupabaseLogin({ supabaseToken: googleProof(), expectedUserId: userId });
  expect(first).toMatchObject({ ok: true, value: { requires2fa: true, token: '' } });
  if (!first.ok || !first.value.requires2fa) throw new Error('Expected a challenge');
  const { challengeId } = first.value;
  const [tokenHash, challengeUser, expiresAt] = mockUserRepo.createAuthChallenge.mock.calls[0];
  expect(tokenHash).toBe(crypto.createHash('sha256').update(challengeId).digest('hex'));
  expect(challengeUser).toBe(userId);
  mockUserRepo.findAuthChallenge.mockResolvedValue({ user: linked, expiresAt });
  mockVerify.mockResolvedValueOnce({ valid: false }).mockResolvedValue({ valid: true });
  mockUserRepo.consumeAuthChallenge.mockResolvedValueOnce(true).mockResolvedValue(false);
  const attempt = { challengeId, token: '123456' };

  expect(await AuthService.loginWith2fa(attempt)).toEqual({ ok: false, error: 'INVALID_TOKEN' });
  expect(mockUserRepo.consumeAuthChallenge).not.toHaveBeenCalled();
  expect(await AuthService.loginWith2fa(attempt)).toMatchObject({ ok: true, value: { token: expect.any(String), user: { id: userId } } });
  expect(await AuthService.loginWith2fa(attempt)).toEqual({ ok: false, error: 'INVALID_CHALLENGE' });
  mockUserRepo.findAuthChallenge.mockResolvedValue({ user: linked, expiresAt: new Date(0) });
  expect(await AuthService.loginWith2fa(attempt)).toEqual({ ok: false, error: 'INVALID_CHALLENGE' });
});

test('legacy 2FA requests and passwords that would be truncated by bcrypt fail validation', () => {
  expect(loginWith2faSchema.safeParse({ body: { userId, token: '123456' } }).success).toBe(false);
  expect(updatePasswordSchema.safeParse({ body: {
    method: 'password', currentPassword: firstPassword, newPassword: 'é'.repeat(37), expectedUserId: userId,
  } }).success).toBe(false);
});

test('the PKCE endpoint issues an uncached S256 challenge', () => {
  const response = { setHeader: jest.fn(), json: jest.fn() };
  AuthController.createGooglePkce({} as never, response as never);
  const { verifier, challenge } = response.json.mock.calls[0][0].data;
  expect(verifier).toMatch(/^[\w-]{43}$/);
  expect(challenge).toBe(crypto.createHash('sha256').update(verifier).digest('base64url'));
  expect(response.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
});

test('an existing email account must prove its current password before adding Google sign-in', async () => {
  const local = account({ passwordHash: await bcrypt.hash(firstPassword, 4) });
  mockUserRepo.findById.mockResolvedValue(local);
  mockUserRepo.findByEmail.mockResolvedValue(local);
  const supabaseToken = googleProof();

  expect(await AuthService.verifySupabaseLogin({ supabaseToken })).toEqual({ ok: false, error: 'GOOGLE_LINK_REQUIRED' });
  expect(await AuthService.verifySupabaseLogin({ supabaseToken, expectedUserId: userId })).toEqual({ ok: false, error: 'GOOGLE_LINK_REQUIRED' });
  expect(mockUserRepo.linkGoogleAccount).not.toHaveBeenCalled();

  const request = { expectedUserId: userId, currentPassword: firstPassword, supabaseToken };
  expect(await AuthService.linkGoogleAccount(userId, { ...request, currentPassword: 'wrong' })).toEqual({ ok: false, error: 'INVALID_CREDENTIALS' });
  expect(await AuthService.linkGoogleAccount(userId, request)).toMatchObject({
    ok: true, value: { id: userId, hasPassword: true, hasGoogleSignIn: true },
  });
  const linked = { ...local, supabaseUserId: googleId };
  mockUserRepo.findBySupabaseUserId.mockResolvedValue(linked);
  mockUserRepo.update.mockResolvedValue(linked);
  expect(await AuthService.verifySupabaseLogin({ supabaseToken })).toMatchObject({ ok: true, value: { user: { id: userId } } });
});
