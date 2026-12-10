import { processReservationLifecycle } from './reservationLifecycleService.js';

const RESERVATION_LIFECYCLE_INTERVAL_MS = 60 * 1000;

export function startReservationLifecycleJob() {
  let isRunning = false;

  async function run() {
    if (isRunning) {
      return;
    }
    isRunning = true;
    try {
      const { expiredCount, deletedCount } =
        await processReservationLifecycle();
      if (expiredCount > 0 || deletedCount > 0) {
        console.info(
          `Reservation lifecycle updated ${expiredCount} expired and deleted ${deletedCount} reservations.`,
        );
      }
    } catch (error) {
      console.error('Unable to process reservation expiration.', error);
    } finally {
      isRunning = false;
    }
  }

  void run();
  const interval = setInterval(
    () => void run(),
    RESERVATION_LIFECYCLE_INTERVAL_MS,
  );
  interval.unref();
}
