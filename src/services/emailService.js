import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';
import nodemailer from 'nodemailer';
import { EmailOutbox } from '../models/index.js';

const RESEND_URL = 'https://api.resend.com/emails';
const FRONTEND_ORIGIN = process.env.FRONTEND_ORIGIN || 'http://localhost:8443';
const ENCRYPTION_KEY = createHash('sha256')
  .update('rrm-email-outbox:')
  .update(process.env.JWT_SECRET || '')
  .digest();

export function getEmailDeliveryMode() {
  const configuredMode = process.env.EMAIL_DELIVERY_MODE?.trim().toLowerCase();

  if (configuredMode === 'console') {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('Console email delivery is not allowed in production.');
    }
    return 'console';
  }

  if (configuredMode === 'disabled') {
    return 'disabled';
  }

  if (configuredMode === 'smtp') {
    if (!process.env.SMTP_USER || !process.env.SMTP_APP_PASSWORD) {
      throw new Error(
        'SMTP_USER and SMTP_APP_PASSWORD must be configured for SMTP email delivery.',
      );
    }
    return 'smtp';
  }

  if (configuredMode && configuredMode !== 'resend') {
    throw new Error(`Unsupported email delivery mode: ${configuredMode}.`);
  }

  return process.env.RESEND_API_KEY && process.env.EMAIL_FROM
    ? 'resend'
    : 'disabled';
}

function encryptPayload(payload) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', ENCRYPTION_KEY, iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(payload), 'utf8'),
    cipher.final(),
  ]);
  return {
    payloadEncrypted: encrypted.toString('base64'),
    payloadIv: iv.toString('hex'),
    payloadAuthTag: cipher.getAuthTag().toString('hex'),
  };
}

function decryptPayload(outboxEntry) {
  if (
    !outboxEntry.payloadEncrypted ||
    !outboxEntry.payloadIv ||
    !outboxEntry.payloadAuthTag
  ) {
    throw new Error('The email outbox payload is unavailable.');
  }

  const decipher = createDecipheriv(
    'aes-256-gcm',
    ENCRYPTION_KEY,
    Buffer.from(outboxEntry.payloadIv, 'hex'),
  );
  decipher.setAuthTag(Buffer.from(outboxEntry.payloadAuthTag, 'hex'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(outboxEntry.payloadEncrypted, 'base64')),
    decipher.final(),
  ]);
  return JSON.parse(decrypted.toString('utf8'));
}

export async function enqueueEmail(
  { notificationId = null, recipientEmail, payload },
  options = {},
) {
  const encryptedPayload = encryptPayload(payload);
  return EmailOutbox.create(
    {
      notificationId,
      recipientEmail,
      ...encryptedPayload,
    },
    options,
  );
}

export function createEmailVerificationPayload({ fullName, token }) {
  const verificationUrl = new URL('/', FRONTEND_ORIGIN);
  verificationUrl.searchParams.set('verifyEmail', token);
  const safeName = fullName.replace(/[<>&"']/g, (character) => {
    const entities = {
      '<': '&lt;',
      '>': '&gt;',
      '&': '&amp;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return entities[character];
  });

  return {
    subject: 'Confirmă adresa de e-mail',
    text: `Bună, ${fullName}!\n\nConfirmă adresa de e-mail pentru Research Resource Manager:\n${verificationUrl}\n\nLinkul expiră în 24 de ore. Dacă nu ai creat acest cont, ignoră acest mesaj.`,
    html: `<p>Bună, ${safeName}!</p><p>Confirmă adresa de e-mail pentru Research Resource Manager:</p><p><a href="${verificationUrl}">Confirmă adresa de e-mail</a></p><p>Linkul expiră în 24 de ore. Dacă nu ai creat acest cont, ignoră acest mesaj.</p>`,
  };
}

export function createNotificationEmailPayload(notification) {
  const subjects = {
    booking_confirmed: 'Actualizare privind rezervarea',
    booking_cancelled: 'Actualizare privind rezervarea',
    slot_available: 'A devenit disponibil un interval',
    resource_maintenance: 'Actualizare privind resursa rezervată',
  };
  const subject = subjects[notification.type];

  if (!subject) {
    throw new Error(`Unsupported notification type: ${notification.type}`);
  }

  const message = notification.message;
  const safeMessage = message.replace(/[<>&"']/g, (character) => {
    const entities = {
      '<': '&lt;',
      '>': '&gt;',
      '&': '&amp;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return entities[character];
  });

  return {
    subject,
    text: `${message}\n\nResearch Resource Manager`,
    html: `<p>${safeMessage}</p><p>Research Resource Manager</p>`,
  };
}

async function sendWithResend(payload) {
  const { RESEND_API_KEY, EMAIL_FROM } = process.env;
  if (!RESEND_API_KEY || !EMAIL_FROM) {
    throw new Error('RESEND_API_KEY and EMAIL_FROM must be configured.');
  }

  const response = await fetch(RESEND_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(15_000),
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: EMAIL_FROM,
      ...payload,
    }),
  });

  if (!response.ok) {
    throw new Error(`Resend request failed with status ${response.status}.`);
  }
}

async function sendWithSmtp(payload) {
  const user = process.env.SMTP_USER;
  const password = process.env.SMTP_APP_PASSWORD?.replace(/\s/g, '');
  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: { user, pass: password },
  });

  try {
    await transporter.sendMail({
      from:
        process.env.EMAIL_FROM ||
        `Research Resource Manager <${user}>`,
      to: payload.to,
      subject: payload.subject,
      text: payload.text,
      html: payload.html,
    });
  } finally {
    transporter.close();
  }
}

export async function deliverEmail(outboxEntry) {
  const mode = getEmailDeliveryMode();
  const payload = decryptPayload(outboxEntry);

  if (mode === 'console') {
    console.info(
      [
        '[Development email preview]',
        `To: ${outboxEntry.recipientEmail}`,
        `Subject: ${payload.subject}`,
        '',
        payload.text,
      ].join('\n'),
    );
    return;
  }

  if (mode === 'disabled') {
    throw new Error('Email delivery is disabled or not configured.');
  }

  const email = {
    to: outboxEntry.recipientEmail,
    ...payload,
  };

  if (mode === 'smtp') {
    await sendWithSmtp(email);
    return;
  }

  await sendWithResend(email);
}
