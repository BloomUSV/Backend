import {
  getCurrentUser,
  login,
  register,
  resendEmailVerification,
  verifyEmail,
} from '../services/authService.js';
import { AUTH_COOKIE_NAME, authCookieOptions } from '../middleware/auth.js';
import { getEmailDeliveryMode } from '../services/emailService.js';

function clearLegacyAuthCookie(res) {
  res.clearCookie(AUTH_COOKIE_NAME, {
    ...authCookieOptions,
    path: '/',
  });
}

export async function registerUser(req, res, next) {
  try {
    const user = await register(req.body);
    return res.status(201).json({ user });
  } catch (error) {
    return next(error);
  }
}

export async function verifyEmailAddress(req, res, next) {
  try {
    await verifyEmail(req.body.token);
    return res.status(200).json({ verified: true });
  } catch (error) {
    return next(error);
  }
}

export async function resendEmailVerificationMessage(req, res, next) {
  try {
    await resendEmailVerification(req.auth.sub);
    const message =
      getEmailDeliveryMode() === 'console'
        ? 'Linkul de confirmare va apărea în terminalul backendului.'
        : 'Dacă adresa nu este confirmată, un link va fi trimis prin e-mail.';
    return res.status(202).json({
      message,
    });
  } catch (error) {
    return next(error);
  }
}

export async function loginUser(req, res, next) {
  try {
    const result = await login(req.body.email.trim(), req.body.password);
    clearLegacyAuthCookie(res);
    res.cookie(AUTH_COOKIE_NAME, result.accessToken, authCookieOptions);
    return res.status(200).json({ user: result.user });
  } catch (error) {
    return next(error);
  }
}

export function logoutUser(req, res) {
  clearLegacyAuthCookie(res);
  res.clearCookie(AUTH_COOKIE_NAME, authCookieOptions);
  return res.status(204).end();
}

export async function getAuthenticatedUser(req, res, next) {
  try {
    const user = await getCurrentUser(req.auth.sub);
    return res.status(200).json(user);
  } catch (error) {
    return next(error);
  }
}
