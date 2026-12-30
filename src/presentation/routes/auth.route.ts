import { Router, Request, Response } from 'express';
import { AuthController } from '../controllers/auth.controller';
import { authRateLimiter, googlePkceRateLimiter } from '../middleware/rate-limiter.middleware';
import { authenticateJWT } from '../middleware/auth.middleware';
import { validate } from '../middleware/validate';
import { signupSchema, loginSchema, verify2faSchema, loginWith2faSchema, verifySupabaseSchema, enableBiometricsSchema, biometricLoginSchema, forgotPasswordSchema, resetPasswordSchema, updatePasswordSchema, linkGoogleSchema } from '../schemas/auth.schema';

export const authRouter = Router();

authRouter.post('/signup', authRateLimiter, validate(signupSchema), AuthController.signup);
authRouter.post('/login', authRateLimiter, validate(loginSchema), AuthController.login);
authRouter.get('/login', (req: Request, res: Response): void => {
  res.json({
    message: "Login endpoint. Please send a POST request with email and password.",
    methods: ["POST"],
    body: { email: "string", password: "string" }
  });
});

authRouter.post('/2fa/generate', authenticateJWT, authRateLimiter, AuthController.generate2fa);
authRouter.post('/2fa/enable', authenticateJWT, authRateLimiter, validate(verify2faSchema), AuthController.enable2fa);
authRouter.post('/2fa/disable', authenticateJWT, authRateLimiter, AuthController.disable2fa);
authRouter.post('/2fa/login', authRateLimiter, (req, res, next) => {
  if (req.body?.userId && !req.body.challengeId) {
    res.status(426).json({ errors: [{ code: 'UPDATE_REQUIRED', message: 'Update Vestro to continue with authenticator verification.' }] });
    return;
  }
  next();
}, validate(loginWith2faSchema), AuthController.loginWith2fa);

authRouter.post('/google/pkce', googlePkceRateLimiter, AuthController.createGooglePkce);
authRouter.post('/google/link', authRateLimiter, authenticateJWT, validate(linkGoogleSchema), AuthController.linkGoogle);
authRouter.post('/supabase/verify', authRateLimiter, validate(verifySupabaseSchema), AuthController.verifySupabase);
authRouter.put('/password', authRateLimiter, authenticateJWT, validate(updatePasswordSchema), AuthController.updatePassword);
authRouter.post('/biometrics/enable', authenticateJWT, authRateLimiter, validate(enableBiometricsSchema), AuthController.enableBiometrics);
authRouter.post('/biometrics/disable', authenticateJWT, authRateLimiter, AuthController.disableBiometrics);
authRouter.post('/biometrics/login', authRateLimiter, validate(biometricLoginSchema), AuthController.biometricLogin);


authRouter.post('/forgot-password', authRateLimiter, validate(forgotPasswordSchema), AuthController.forgotPassword);
authRouter.post('/reset-password', authRateLimiter, validate(resetPasswordSchema), AuthController.resetPassword);
