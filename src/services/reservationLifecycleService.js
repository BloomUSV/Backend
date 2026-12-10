import { Op } from 'sequelize';
import { Reservation } from '../models/index.js';

const EXPIRED_RESERVATION_RETENTION_MS = 24 * 60 * 60 * 1000;

export async function processReservationLifecycle(now = new Date()) {
  const [expiredCount] = await Reservation.update(
    { status: 'expired' },
    {
      where: {
        status: 'pending',
        startsAt: { [Op.lte]: now },
      },
    },
  );

  const deletedCount = await Reservation.destroy({
    where: {
      status: 'expired',
      startsAt: {
        [Op.lte]: new Date(now.getTime() - EXPIRED_RESERVATION_RETENTION_MS),
      },
    },
  });

  return { expiredCount, deletedCount };
}
