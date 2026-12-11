import { sequelize } from '../config/database.js';
import { Notification, User } from '../models/index.js';
import {
  createNotificationEmailPayload,
  enqueueEmail,
} from './emailService.js';

export async function createNotification(input) {
  return sequelize.transaction(async (transaction) => {
    const notification = await Notification.create(input, { transaction });
    const user = await User.findByPk(input.userId, {
      attributes: ['email', 'emailVerified'],
      transaction,
    });
    if (user?.emailVerified) {
      await enqueueEmail(
        {
          notificationId: notification.id,
          recipientEmail: user.email,
          payload: createNotificationEmailPayload(notification),
        },
        { transaction },
      );
    }

    return notification;
  });
}
