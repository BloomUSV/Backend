import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { Op } from 'sequelize';

process.env.DATABASE_URL =
  process.env.DATABASE_URL ||
  'postgres://postgres:postgres@localhost:5432/research_resource_manager';

let Reservation;
let processReservationLifecycle;

before(async () => {
  ({ Reservation } = await import('../src/models/index.js'));
  ({ processReservationLifecycle } =
    await import('../src/services/reservationLifecycleService.js'));
});

async function withStubs(stubs, callback) {
  const originals = stubs.map(([model, key]) => [model, key, model[key]]);
  stubs.forEach(([model, key, implementation]) => {
    model[key] = implementation;
  });
  try {
    await callback();
  } finally {
    originals.forEach(([model, key, original]) => {
      model[key] = original;
    });
  }
}

test('expires past pending reservations and deletes expired ones after 24 hours', async () => {
  const now = new Date('2026-12-08T12:00:00.000Z');
  let updateOptions;
  let destroyOptions;

  await withStubs(
    [
      [
        Reservation,
        'update',
        async (values, options) => {
          assert.deepEqual(values, { status: 'expired' });
          updateOptions = options;
          return [2];
        },
      ],
      [
        Reservation,
        'destroy',
        async (options) => {
          destroyOptions = options;
          return 3;
        },
      ],
    ],
    async () => {
      assert.deepEqual(await processReservationLifecycle(now), {
        expiredCount: 2,
        deletedCount: 3,
      });
    },
  );

  assert.equal(updateOptions.where.status, 'pending');
  assert.equal(updateOptions.where.startsAt[Op.lte], now);
  assert.equal(destroyOptions.where.status, 'expired');
  assert.equal(
    destroyOptions.where.startsAt[Op.lte].toISOString(),
    '2026-12-07T12:00:00.000Z',
  );
});
