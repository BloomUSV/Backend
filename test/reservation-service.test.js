import assert from 'node:assert/strict';
import { before, test } from 'node:test';

process.env.DATABASE_URL =
  process.env.DATABASE_URL ||
  'postgres://postgres:postgres@localhost:5432/research_resource_manager';

let models;
let sequelize;
let reservationService;

before(async () => {
  models = await import('../src/models/index.js');
  sequelize = (await import('../src/config/database.js')).sequelize;
  reservationService = await import('../src/services/reservationService.js');
});

async function withStubs(stubs, callback) {
  const originals = stubs.map(([model, key]) => [model, key, model[key]]);
  const originalTransaction = sequelize.transaction;
  sequelize.transaction = async (handler) =>
    handler({ LOCK: { UPDATE: 'UPDATE' } });
  stubs.forEach(([model, key, implementation]) => {
    model[key] = implementation;
  });
  try {
    await callback();
  } finally {
    originals.forEach(([model, key, original]) => {
      model[key] = original;
    });
    sequelize.transaction = originalTransaction;
  }
}

test('rejects reservations that overlap an active booking', async () => {
  await withStubs(
    [
      [
        models.Resource,
        'findOne',
        async () => ({
          id: '29fe1434-a3ef-43be-a0fc-2ab4b52dd332',
          state: 'available',
        }),
      ],
      [
        models.Reservation,
        'findOne',
        async () => ({
          id: 'existing-reservation',
        }),
      ],
    ],
    async () => {
      await assert.rejects(
        reservationService.createReservation(
          {
            resourceId: '29fe1434-a3ef-43be-a0fc-2ab4b52dd332',
            startsAt: '2027-12-01T10:00:00Z',
            endsAt: '2027-12-01T11:00:00Z',
          },
          {
            sub: '8b28915c-fc35-4f90-b03b-5cf41a95a66d',
            role: 'user',
          },
        ),
        (error) =>
          error.status === 409 && error.code === 'RESERVATION_CONFLICT',
      );
    },
  );
});

test('rejects past reservation intervals when creating or modifying', async () => {
  const startsAt = new Date(Date.now() - 60_000);
  const endsAt = new Date(Date.now() + 60_000);
  const reservation = {
    id: 'reservation-1',
    userId: '8b28915c-fc35-4f90-b03b-5cf41a95a66d',
    status: 'confirmed',
  };

  await assert.rejects(
    reservationService.createReservation(
      {
        resourceId: '29fe1434-a3ef-43be-a0fc-2ab4b52dd332',
        startsAt: startsAt.toISOString(),
        endsAt: endsAt.toISOString(),
      },
      {
        sub: reservation.userId,
        role: 'user',
      },
    ),
    (error) => error.status === 400 && error.code === 'VALIDATION_ERROR',
  );

  await withStubs(
    [[models.Reservation, 'findByPk', async () => reservation]],
    async () => {
      await assert.rejects(
        reservationService.updateReservation(
          reservation.id,
          {
            startsAt: startsAt.toISOString(),
            endsAt: endsAt.toISOString(),
          },
          {
            sub: reservation.userId,
            role: 'user',
          },
        ),
        (error) => error.status === 400 && error.code === 'VALIDATION_ERROR',
      );
    },
  );
});

test('manager and administrator cannot create personal reservations', async () => {
  for (const role of ['manager', 'administrator']) {
    await assert.rejects(
      reservationService.createReservation(
        {
          resourceId: '29fe1434-a3ef-43be-a0fc-2ab4b52dd332',
          startsAt: '2026-12-01T10:00:00Z',
          endsAt: '2026-12-01T11:00:00Z',
        },
        {
          sub: '8b28915c-fc35-4f90-b03b-5cf41a95a66d',
          role,
        },
      ),
      (error) => error.status === 403,
    );
  }
});

test('reservation updates enforce ownership and eligible statuses', async () => {
  const userId = '8b28915c-fc35-4f90-b03b-5cf41a95a66d';
  const resourceId = '29fe1434-a3ef-43be-a0fc-2ab4b52dd332';
  const startsAt = new Date(Date.now() + 60 * 60 * 1000);
  const endsAt = new Date(startsAt.getTime() + 60 * 60 * 1000);

  for (const status of ['pending', 'confirmed']) {
    const reservation = {
      id: 'reservation-1',
      userId,
      resourceId,
      startsAt,
      endsAt,
      status,
      purpose: '',
      teamName: null,
      update: async function (values) {
        Object.assign(this, values);
      },
    };

    await withStubs(
      [
        [models.Reservation, 'findByPk', async () => reservation],
        [
          models.Resource,
          'findOne',
          async () => ({ id: resourceId, state: 'available' }),
        ],
        [models.Reservation, 'findOne', async () => null],
        [models.MaintenanceBlock, 'findOne', async () => null],
        [models.Notification, 'create', async (input) => input],
        [models.User, 'findByPk', async () => null],
      ],
      async () => {
        const result = await reservationService.updateReservation(
          reservation.id,
          {
            startsAt: startsAt.toISOString(),
            endsAt: endsAt.toISOString(),
          },
          { sub: userId, role: 'user' },
        );
        assert.equal(result.status, status);
      },
    );
  }

  const reservation = {
    id: 'reservation-2',
    userId,
    status: 'pending',
  };
  await withStubs(
    [[models.Reservation, 'findByPk', async () => reservation]],
    async () => {
      await assert.rejects(
        reservationService.updateReservation(
          reservation.id,
          {},
          { sub: 'another-user', role: 'user' },
        ),
        (error) => error.status === 403 && error.code === 'FORBIDDEN',
      );
    },
  );

  for (const status of [
    'in_progress',
    'completed',
    'cancelled',
    'rejected',
    'expired',
  ]) {
    const ineligibleReservation = { ...reservation, status };
    await withStubs(
      [[models.Reservation, 'findByPk', async () => ineligibleReservation]],
      async () => {
        await assert.rejects(
          reservationService.updateReservation(
            ineligibleReservation.id,
            {},
            { sub: userId, role: 'user' },
          ),
          (error) =>
            error.status === 409 && error.code === 'RESERVATION_CONFLICT',
        );
      },
    );
  }
});

test('only active reservations can be cancelled by their owner', async () => {
  const userId = '8b28915c-fc35-4f90-b03b-5cf41a95a66d';
  const resourceId = '29fe1434-a3ef-43be-a0fc-2ab4b52dd332';
  const startsAt = new Date(Date.now() + 60 * 60 * 1000);
  const endsAt = new Date(startsAt.getTime() + 60 * 60 * 1000);

  for (const status of ['pending', 'confirmed', 'in_progress']) {
    const reservation = {
      id: 'reservation-1',
      userId,
      resourceId,
      startsAt,
      endsAt,
      status,
      update: async function (values) {
        Object.assign(this, values);
      },
    };

    await withStubs(
      [
        [models.Reservation, 'findByPk', async () => reservation],
        [models.Notification, 'create', async (input) => input],
        [models.Resource, 'findOne', async () => ({ state: 'available' })],
        [models.Reservation, 'findOne', async () => null],
        [models.MaintenanceBlock, 'findOne', async () => null],
        [models.WaitlistEntry, 'findAll', async () => []],
        [models.User, 'findByPk', async () => null],
      ],
      async () => {
        const result = await reservationService.cancelReservation(
          reservation.id,
          { sub: userId, role: 'user' },
        );
        assert.equal(result.status, 'cancelled');
      },
    );
  }

  for (const status of ['completed', 'cancelled', 'rejected', 'expired']) {
    const reservation = {
      id: 'reservation-2',
      userId,
      status,
    };

    await withStubs(
      [[models.Reservation, 'findByPk', async () => reservation]],
      async () => {
        await assert.rejects(
          reservationService.cancelReservation(reservation.id, {
            sub: userId,
            role: 'user',
          }),
          (error) =>
            error.status === 409 && error.code === 'RESERVATION_CONFLICT',
        );
      },
    );
  }
});

test('managers can cancel active reservations owned by another user', async () => {
  const reservation = {
    id: 'reservation-3',
    userId: 'another-user',
    resourceId: '29fe1434-a3ef-43be-a0fc-2ab4b52dd332',
    startsAt: new Date(Date.now() + 60 * 60 * 1000),
    endsAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
    status: 'in_progress',
    update: async function (values) {
      Object.assign(this, values);
    },
  };

  await withStubs(
    [
      [models.Reservation, 'findByPk', async () => reservation],
      [models.Notification, 'create', async (input) => input],
      [models.Resource, 'findOne', async () => ({ state: 'available' })],
      [models.Reservation, 'findOne', async () => null],
      [models.MaintenanceBlock, 'findOne', async () => null],
      [models.WaitlistEntry, 'findAll', async () => []],
      [models.User, 'findByPk', async () => null],
    ],
    async () => {
      const result = await reservationService.cancelReservation(
        reservation.id,
        { sub: 'manager-1', role: 'manager' },
      );
      assert.equal(result.status, 'cancelled');
    },
  );
});

test('manager approval confirms a pending reservation and notifies its owner', async () => {
  let notificationInput;
  const startsAt = new Date(Date.now() + 60 * 60 * 1000);
  const reservation = {
    id: 'reservation-1',
    userId: '8b28915c-fc35-4f90-b03b-5cf41a95a66d',
    resourceId: '29fe1434-a3ef-43be-a0fc-2ab4b52dd332',
    startsAt,
    endsAt: new Date(startsAt.getTime() + 60 * 60 * 1000),
    status: 'pending',
    reviewedBy: null,
    update: async function (values) {
      Object.assign(this, values);
    },
  };

  await withStubs(
    [
      [models.Reservation, 'findByPk', async () => reservation],
      [
        models.Notification,
        'create',
        async (input) => {
          notificationInput = input;
          return input;
        },
      ],
      [models.User, 'findByPk', async () => null],
    ],
    async () => {
      const result = await reservationService.reviewReservation(
        reservation.id,
        'confirmed',
        {
          sub: 'manager-1',
          role: 'manager',
        },
      );

      assert.equal(result.status, 'confirmed');
      assert.equal(result.reviewedBy, 'manager-1');
      assert.equal(notificationInput.userId, reservation.userId);
      assert.equal(notificationInput.type, 'booking_confirmed');
    },
  );
});

test('late manager review expires the pending reservation instead', async () => {
  const reservation = {
    id: 'reservation-late-review',
    userId: '8b28915c-fc35-4f90-b03b-5cf41a95a66d',
    startsAt: new Date(Date.now() - 60_000),
    status: 'pending',
    update: async function (values) {
      Object.assign(this, values);
    },
  };
  let notificationCreated = false;

  await withStubs(
    [
      [models.Reservation, 'findByPk', async () => reservation],
      [
        models.Notification,
        'create',
        async () => {
          notificationCreated = true;
        },
      ],
    ],
    async () => {
      await assert.rejects(
        reservationService.reviewReservation(reservation.id, 'confirmed', {
          sub: 'manager-1',
          role: 'manager',
        }),
        (error) => error.status === 409 && error.code === 'RESERVATION_EXPIRED',
      );
    },
  );

  assert.equal(reservation.status, 'expired');
  assert.equal(notificationCreated, false);
});

test('notification model supplies the required creation timestamp', async () => {
  const notification = models.Notification.build({
    userId: '8b28915c-fc35-4f90-b03b-5cf41a95a66d',
    reservationId: '29fe1434-a3ef-43be-a0fc-2ab4b52dd332',
    message: 'Rezervarea ta a fost confirmată.',
    type: 'booking_confirmed',
  });

  assert.ok(notification.createdAt instanceof Date);
  await assert.doesNotReject(notification.validate());
});

test('rejects reservations that overlap a maintenance period', async () => {
  await withStubs(
    [
      [
        models.Resource,
        'findOne',
        async () => ({
          id: '29fe1434-a3ef-43be-a0fc-2ab4b52dd332',
          state: 'available',
        }),
      ],
      [models.Reservation, 'findOne', async () => null],
      [
        models.MaintenanceBlock,
        'findOne',
        async () => ({ id: 'maintenance-1' }),
      ],
    ],
    async () => {
      await assert.rejects(
        reservationService.createReservation(
          {
            resourceId: '29fe1434-a3ef-43be-a0fc-2ab4b52dd332',
            startsAt: '2026-12-01T10:00:00Z',
            endsAt: '2026-12-01T11:00:00Z',
          },
          {
            sub: '8b28915c-fc35-4f90-b03b-5cf41a95a66d',
            role: 'user',
          },
        ),
        (error) =>
          error.status === 409 && error.code === 'RESOURCE_UNAVAILABLE',
      );
    },
  );
});

test('cancelling a booking changes status and creates a notification', async () => {
  let notificationInput;
  let waitlistOptions;
  const reservation = {
    id: 'reservation-1',
    userId: '8b28915c-fc35-4f90-b03b-5cf41a95a66d',
    resourceId: '29fe1434-a3ef-43be-a0fc-2ab4b52dd332',
    startsAt: new Date('2026-12-01T10:00:00Z'),
    endsAt: new Date('2026-12-01T11:00:00Z'),
    status: 'confirmed',
    purpose: '',
    teamName: null,
    reviewedBy: null,
    update: async function (values) {
      Object.assign(this, values);
    },
  };

  await withStubs(
    [
      [models.Reservation, 'findByPk', async () => reservation],
      [
        models.Notification,
        'create',
        async (input) => {
          notificationInput = input;
          return input;
        },
      ],
      [
        models.WaitlistEntry,
        'findAll',
        async (options) => {
          waitlistOptions = options;
          return [];
        },
      ],
      [models.User, 'findByPk', async () => null],
      [models.Resource, 'findOne', async () => ({ state: 'available' })],
      [models.Reservation, 'findOne', async () => null],
      [models.MaintenanceBlock, 'findOne', async () => null],
    ],
    async () => {
      const result = await reservationService.cancelReservation(
        reservation.id,
        {
          sub: reservation.userId,
          role: 'user',
        },
      );
      assert.equal(result.status, 'cancelled');
      assert.equal(notificationInput.type, 'booking_cancelled');
      assert.equal(waitlistOptions.where.resourceId, reservation.resourceId);
    },
  );
});
