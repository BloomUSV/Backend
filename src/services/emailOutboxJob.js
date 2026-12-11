import { Op } from 'sequelize';
import { sequelize } from '../config/database.js';
import { EmailOutbox, Notification } from '../models/index.js';
import { deliverEmail, getEmailDeliveryMode } from './emailService.js';

const EMAIL_OUTBOX_INTERVAL_MS = 5 * 1000;
const EMAIL_OUTBOX_BATCH_SIZE = 10;
const MAX_EMAIL_ATTEMPTS = 8;
const MAX_RETRY_DELAY_MS = 6 * 60 * 60 * 1000;
const CLAIM_TIMEOUT_MS = 60 * 1000;

async function claimPendingEmails() {
  return sequelize.transaction(async (transaction) => {
    const entries = await EmailOutbox.findAll({
      where: {
        status: { [Op.in]: ['pending', 'processing'] },
        availableAt: { [Op.lte]: new Date() },
      },
      order: [
        ['availableAt', 'ASC'],
        ['createdAt', 'ASC'],
      ],
      limit: EMAIL_OUTBOX_BATCH_SIZE,
      transaction,
      lock: transaction.LOCK.UPDATE,
      skipLocked: true,
    });

    for (const entry of entries) {
      await entry.update(
        {
          status: 'processing',
          attempts: entry.attempts + 1,
          availableAt: new Date(Date.now() + CLAIM_TIMEOUT_MS),
        },
        { transaction },
      );
    }

    return entries;
  });
}

async function deliverClaimedEmail(entry) {
  try {
    await deliverEmail(entry);
  } catch (error) {
    const isFinalAttempt = entry.attempts >= MAX_EMAIL_ATTEMPTS;
    const retryDelay = Math.min(
      30_000 * 2 ** (entry.attempts - 1),
      MAX_RETRY_DELAY_MS,
    );
    await entry.update({
      status: isFinalAttempt ? 'failed' : 'pending',
      availableAt: new Date(Date.now() + retryDelay),
      lastError: error.message.slice(0, 1000),
      ...(isFinalAttempt
        ? {
          payloadEncrypted: null,
          payloadIv: null,
          payloadAuthTag: null,
        }
        : {}),
    });
    console.error(
      `Email delivery attempt ${entry.attempts} failed for outbox entry ${entry.id}.`,
      error,
    );
    return;
  }

  await entry.update({
    status: 'sent',
    sentAt: new Date(),
    lastError: null,
    payloadEncrypted: null,
    payloadIv: null,
    payloadAuthTag: null,
  });
  if (entry.notificationId) {
    try {
      await Notification.update(
        { emailSent: true },
        { where: { id: entry.notificationId } },
      );
    } catch (error) {
      console.error(
        `Unable to mark notification ${entry.notificationId} email as sent.`,
        error,
      );
    }
  }
}

export async function processEmailOutbox() {
  const entries = await claimPendingEmails();
  await Promise.all(entries.map(deliverClaimedEmail));
  return entries.length;
}

export function startEmailOutboxJob() {
  if (getEmailDeliveryMode() === 'disabled') {
    console.info(
      'Email outbox is paused. Configure EMAIL_DELIVERY_MODE and the credentials for the selected email provider to enable delivery.',
    );
    return;
  }

  let isRunning = false;

  async function run() {
    if (isRunning) {
      return;
    }
    isRunning = true;
    try {
      await processEmailOutbox();
    } catch (error) {
      console.error('Unable to process the email outbox.', error);
    } finally {
      isRunning = false;
    }
  }

  void run();
  const interval = setInterval(() => void run(), EMAIL_OUTBOX_INTERVAL_MS);
  interval.unref();
}
