import { z } from 'zod';

const newPassword = z.string().min(8, 'Password must be at least 8 characters')
  .refine((value) => Buffer.byteLength(value, 'utf8') <= 72, 'Password must be at most 72 UTF-8 bytes');
const authenticatorCode = z.string().regex(/^\d{6}$/, 'Enter a 6-digit authenticator code');

export const signupSchema = z.object({
  body: z.object({
    email: z.email(),
    password: z.string().min(8, "Password must be at least 8 characters"),
    name: z.string().min(1, "Name is required"),
  })
});

export const loginSchema = z.object({
  body: z.object({
    email: z.string().email(),
    password: z.string(),
    expectedUserId: z.uuid().optional(),
  })
});

export const verify2faSchema = z.object({
  body: z.object({
    userId: z.uuid("Invalid user ID"),
    token: authenticatorCode,
  })
});

export const verifySupabaseSchema = z.object({
  body: z.object({
    supabaseToken: z.string().min(1, "Supabase token is required"),
    expectedUserId: z.uuid().optional(),
  })
});

export const loginWith2faSchema = z.object({
  body: z.object({
    challengeId: z.string().regex(/^[a-f0-9]{64}$/),
    token: authenticatorCode,
  }),
});

export const updatePasswordSchema = z.object({
  body: z.discriminatedUnion('method', [
    z.object({ method: z.literal('password'), currentPassword: z.string().min(1), newPassword, expectedUserId: z.uuid(), authenticatorCode: authenticatorCode.optional() }),
    z.object({ method: z.literal('google'), supabaseToken: z.string().min(1), newPassword, expectedUserId: z.uuid(), authenticatorCode: authenticatorCode.optional() }),
  ]),
});

export const linkGoogleSchema = z.object({
  body: z.object({
    expectedUserId: z.uuid(),
    currentPassword: z.string().min(1),
    supabaseToken: z.string().min(1),
    authenticatorCode: authenticatorCode.optional(),
  }),
});

export const enableBiometricsSchema = z.object({
  body: z.object({
    // Empty body — authenticated endpoint, generates and returns the key
  })
});

export const biometricLoginSchema = z.object({
  body: z.object({
    userId: z.uuid("Invalid user ID"),
    biometricKey: z.string().min(1, "Biometric key is required"),
  })
});

export const forgotPasswordSchema = z.object({
  body: z.object({
    email: z.string().email("Invalid email address"),
  })
});

export const resetPasswordSchema = z.object({
  body: z.object({
    email: z.string().email("Invalid email address"),
    otp: z.string().length(6, "OTP code must be 6 digits"),
    newPassword: z.string().min(8, "Password must be at least 8 characters"),
  })
});
