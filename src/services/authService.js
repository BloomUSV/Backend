import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { Op } from 'sequelize';
import { sequelize } from '../config/database.js';
import { User } from '../models/index.js';
import { ApiError } from '../errors/ApiError.js';
import {
  createEmailVerificationPayload,
  enqueueEmail,
  getEmailDeliveryMode,
} from './emailService.js';

const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const EMAIL_VERIFICATION_RESEND_COOLDOWN_MS = 60 * 1000;

function toUserResponse(user) {
  return {
    id: user.id,
    fullName: user.fullName,
    email: user.email,
    emailVerified: user.emailVerified,
    role: user.role,
    isActive: user.isActive,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

function hashVerificationToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function escapeLikeWildcards(value) {
  return value.replace(/[\\%_]/g, '\\$&');
}

export async function login(email, password) {
  const user = await User.unscoped().findOne({
    attributes: [
      'id',
      'fullName',
      'email',
      'emailVerified',
      'passwordHash',
      'role',
      'isActive',
      'createdAt',
      'updatedAt',
    ],
    where: { email: { [Op.iLike]: escapeLikeWildcards(email.trim()) } },
  });

  if (
    !user ||
    !user.isActive ||
    !(await bcrypt.compare(password, user.passwordHash))
  ) {
    throw new ApiError(
      401,
      'UNAUTHORIZED',
      'Adresa de e-mail sau parola sunt incorecte.',
    );
  }

  const accessToken = jwt.sign({ role: user.role }, process.env.JWT_SECRET, {
    subject: user.id,
    expiresIn: process.env.JWT_EXPIRES_IN || '8h',
  });

  return {
    accessToken,
    user: toUserResponse(user),
  };
}

export async function register({ fullName, email, password }) {
  const normalizedEmail = email.trim().toLowerCase();
  const existingUser = await User.findOne({
    attributes: ['id'],
    where: {
      email: { [Op.iLike]: escapeLikeWildcards(normalizedEmail) },
    },
  });

  if (existingUser) {
    throw new ApiError(
      409,
      'EMAIL_IN_USE',
      'Adresa de e-mail este deja asociată unui cont.',
    );
  }

  const passwordHash = await bcrypt.hash(password, 12);
  const token = randomBytes(32).toString('base64url');
  let user;

  try {
    user = await sequelize.transaction(async (transaction) => {
      const createdUser = await User.create(
        {
          fullName: fullName.trim(),
          email: normalizedEmail,
          passwordHash,
          role: 'user',
          emailVerified: false,
          emailVerificationTokenHash: hashVerificationToken(token),
          emailVerificationExpiresAt: new Date(
            Date.now() + EMAIL_VERIFICATION_TTL_MS,
          ),
          emailVerificationSentAt: new Date(),
        },
        { transaction },
      );
      await enqueueEmail(
        {
          recipientEmail: normalizedEmail,
          payload: createEmailVerificationPayload({
            fullName: createdUser.fullName,
            token,
          }),
        },
        { transaction },
      );
      return createdUser;
    });
  } catch (error) {
    const isEmailConflict =
      error.name === 'SequelizeUniqueConstraintError' &&
      error.errors?.some(({ path }) => path === 'email');

    if (isEmailConflict) {
      throw new ApiError(
        409,
        'EMAIL_IN_USE',
        'Adresa de e-mail este deja asociată unui cont.',
      );
    }

    throw error;
  }

  return toUserResponse(user);
}

export async function verifyEmail(token) {
  const tokenHash = hashVerificationToken(token);
  const verified = await sequelize.transaction(async (transaction) => {
    const user = await User.findOne({
      where: {
        emailVerificationTokenHash: tokenHash,
        emailVerificationExpiresAt: { [Op.gt]: new Date() },
      },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    if (!user) {
      return false;
    }

    await user.update(
      {
        emailVerified: true,
        emailVerificationTokenHash: null,
        emailVerificationExpiresAt: null,
        emailVerificationSentAt: null,
      },
      { transaction },
    );
    return true;
  });

  if (!verified) {
    throw new ApiError(
      400,
      'INVALID_VERIFICATION_TOKEN',
      'Linkul de confirmare nu este valid sau a expirat.',
    );
  }
}

export async function resendEmailVerification(userId) {
  if (getEmailDeliveryMode() === 'disabled') {
    throw new ApiError(
      503,
      'EMAIL_DELIVERY_NOT_CONFIGURED',
      'Trimiterea e-mailurilor nu este configurată. Pentru dezvoltare locală, setează EMAIL_DELIVERY_MODE=console; pentru Gmail, configurează SMTP_USER și SMTP_APP_PASSWORD.',
    );
  }

  await sequelize.transaction(async (transaction) => {
    const user = await User.findByPk(userId, {
      attributes: [
        'id',
        'fullName',
        'email',
        'isActive',
        'emailVerified',
        'emailVerificationSentAt',
      ],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    if (!user || !user.isActive || user.emailVerified) {
      return;
    }

    const lastSentAt = user.emailVerificationSentAt
      ? new Date(user.emailVerificationSentAt).getTime()
      : 0;
    if (Date.now() - lastSentAt < EMAIL_VERIFICATION_RESEND_COOLDOWN_MS) {
      return;
    }

    const token = randomBytes(32).toString('base64url');
    await user.update(
      {
        emailVerificationTokenHash: hashVerificationToken(token),
        emailVerificationExpiresAt: new Date(
          Date.now() + EMAIL_VERIFICATION_TTL_MS,
        ),
        emailVerificationSentAt: new Date(),
      },
      { transaction },
    );
    await enqueueEmail(
      {
        recipientEmail: user.email,
        payload: createEmailVerificationPayload({
          fullName: user.fullName,
          token,
        }),
      },
      { transaction },
    );
  });
}

export async function getCurrentUser(userId) {
  const user = await User.findByPk(userId);

  if (!user || !user.isActive) {
    throw new ApiError(
      401,
      'UNAUTHORIZED',
      'Sesiunea a expirat. Autentifică-te din nou.',
    );
  }

  return toUserResponse(user);
}
