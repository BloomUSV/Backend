import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { Op } from 'sequelize';

process.env.DATABASE_URL =
  process.env.DATABASE_URL ||
  'postgres://postgres:postgres@localhost:5432/research_resource_manager';

let waitlistService;
let WaitlistEntry;
let Resource;
let MaintenanceBlock;
let Notification;
let Reservation;

before(async () => {
  const models = await import('../src/models/index.js');
  WaitlistEntry = models.WaitlistEntry;
  Resource = models.Resource;
  MaintenanceBlock = models.MaintenanceBlock;
  Notification = models.Notification;
  Reservation = models.Reservation;
  waitlistService = await import('../src/services/waitlistService.js');
});

test('rejects waitlist intervals that start in the past', async () => {
  const startsAt = new Date(Date.now() - 60_000);
  const endsAt = new Date(Date.now() + 60_000);

  await assert.rejects(
    waitlistService.createWaitlistEntry(
      {
        resourceId: '29fe1434-a3ef-43be-a0fc-2ab4b52dd332',
        desiredStart: startsAt.toISOString(),
        desiredEnd: endsAt.toISOString(),
      },
      '8b28915c-fc35-4f90-b03b-5cf41a95a66d',
    ),
    (error) => error.status === 400 && error.code === 'VALIDATION_ERROR',
  );
});

test('listing waitlist entries expires past entries before returning them', async () => {
  const originalUpdate = WaitlistEntry.update;
  const originalFindAll = WaitlistEntry.findAll;
  const originalResourceFindAll = Resource.findAll;
  const userId = '8b28915c-fc35-4f90-b03b-5cf41a95a66d';
  const entry = {
    id: '29fe1434-a3ef-43be-a0fc-2ab4b52dd332',
    userId,
    resourceId: 'd1b3efc4-48f4-4ec1-9af0-47eccb939600',
    status: 'waiting',
    createdAt: new Date('2025-01-01T10:00:00Z'),
    toJSON() {
      return { ...this };
    },
  };
  let updateOptions;
  let findOptions;
  WaitlistEntry.update = async (values, options) => {
    updateOptions = { values, options };
    entry.status = values.status;
    return [1];
  };
  WaitlistEntry.findAll = async (options) => {
    if (options.where.status === 'waiting') {
      return [];
    }
    findOptions = options;
    return [entry];
  };
  Resource.findAll = async () => [];

  try {
    const result = await waitlistService.listWaitlist(userId, false);

    assert.deepEqual(updateOptions.values, { status: 'expired' });
    assert.equal(updateOptions.options.where.userId, userId);
    assert.deepEqual(updateOptions.options.where.status[Op.in], [
      'waiting',
      'notified',
    ]);
    assert.ok(updateOptions.options.where.desiredEnd[Op.lt] < new Date());
    assert.equal(findOptions.where.userId, userId);
    assert.equal(result[0].status, 'expired');
    assert.equal(result[0].position, null);
  } finally {
    WaitlistEntry.update = originalUpdate;
    WaitlistEntry.findAll = originalFindAll;
    Resource.findAll = originalResourceFindAll;
  }
});

test('listing waitlist entries calculates positions across all users', async () => {
  const originalUpdate = WaitlistEntry.update;
  const originalFindAll = WaitlistEntry.findAll;
  const originalResourceFindAll = Resource.findAll;
  const userId = '8b28915c-fc35-4f90-b03b-5cf41a95a66d';
  const resourceId = 'd1b3efc4-48f4-4ec1-9af0-47eccb939600';
  const ownEntry = {
    id: '29fe1434-a3ef-43be-a0fc-2ab4b52dd332',
    userId,
    resourceId,
    status: 'waiting',
    createdAt: new Date('2025-01-01T10:00:00Z'),
    toJSON() {
      return { ...this };
    },
  };
  const queueEntries = [
    { id: 'entry-before', resourceId },
    { id: ownEntry.id, resourceId },
  ];
  let queueOptions;
  WaitlistEntry.update = async () => [0];
  WaitlistEntry.findAll = async (options) => {
    if (options.where.userId) {
      return [ownEntry];
    }
    queueOptions = options;
    return queueEntries;
  };
  Resource.findAll = async () => [{ id: resourceId, name: 'Microscope' }];

  try {
    const [result] = await waitlistService.listWaitlist(userId);

    assert.equal(result.position, 2);
    assert.equal(result.resourceName, 'Microscope');
    assert.deepEqual(queueOptions.order, [
      ['createdAt', 'ASC'],
      ['id', 'ASC'],
    ]);
  } finally {
    WaitlistEntry.update = originalUpdate;
    WaitlistEntry.findAll = originalFindAll;
    Resource.findAll = originalResourceFindAll;
  }
});

test('updating a notified entry resets it to waiting and returns its position', async () => {
  const originals = [
    [WaitlistEntry, 'findByPk', WaitlistEntry.findByPk],
    [WaitlistEntry, 'findOne', WaitlistEntry.findOne],
    [WaitlistEntry, 'findAll', WaitlistEntry.findAll],
    [WaitlistEntry, 'update', WaitlistEntry.update],
    [Resource, 'findOne', Resource.findOne],
    [Resource, 'findAll', Resource.findAll],
  ];
  const userId = '8b28915c-fc35-4f90-b03b-5cf41a95a66d';
  const resourceId = 'd1b3efc4-48f4-4ec1-9af0-47eccb939600';
  const entry = {
    id: '29fe1434-a3ef-43be-a0fc-2ab4b52dd332',
    userId,
    resourceId,
    desiredStart: new Date('2027-01-01T10:00:00Z'),
    desiredEnd: new Date('2027-01-01T11:00:00Z'),
    requirements: {},
    status: 'notified',
    createdAt: new Date('2026-11-20T10:00:00Z'),
    update: async function (values) {
      Object.assign(this, values);
    },
    toJSON() {
      return { ...this };
    },
  };
  WaitlistEntry.findByPk = async () => entry;
  WaitlistEntry.findOne = async () => null;
  WaitlistEntry.update = async () => [0];
  WaitlistEntry.findAll = async (options) => {
    if (options.where.userId) {
      return [entry];
    }
    if (options.where.resourceId === resourceId) {
      return [];
    }
    return [{ id: entry.id, resourceId }];
  };
  Resource.findOne = async () => ({ id: resourceId, state: 'available' });
  Resource.findAll = async () => [{ id: resourceId, name: 'Microscope' }];

  try {
    const result = await waitlistService.updateWaitlistEntry(
      entry.id,
      {
        desiredStart: '2027-01-02T10:00:00Z',
        desiredEnd: '2027-01-02T11:00:00Z',
        requirements: { gpuNodes: 8 },
      },
      userId,
    );

    assert.equal(result.status, 'waiting');
    assert.equal(result.position, 1);
    assert.deepEqual(result.requirements, { gpuNodes: 8 });
  } finally {
    originals.forEach(([model, key, implementation]) => {
      model[key] = implementation;
    });
  }
});

test('availability notifications skip waitlist intervals with another blocker', async () => {
  const originals = [
    [WaitlistEntry, 'findAll', WaitlistEntry.findAll],
    [Resource, 'findOne', Resource.findOne],
    [Reservation, 'findOne', Reservation.findOne],
    [MaintenanceBlock, 'findOne', MaintenanceBlock.findOne],
    [Notification, 'create', Notification.create],
  ];
  const now = Date.now();
  const start = new Date(now + 60 * 60 * 1000);
  const end = new Date(now + 2 * 60 * 60 * 1000);
  let updated = false;
  let createdNotification = false;
  const entry = {
    userId: '8b28915c-fc35-4f90-b03b-5cf41a95a66d',
    desiredStart: new Date(start.getTime() + 30 * 60 * 1000),
    desiredEnd: new Date(end.getTime() + 30 * 60 * 1000),
    update: async () => {
      updated = true;
    },
  };
  WaitlistEntry.findAll = async () => [entry];
  Resource.findOne = async () => ({ state: 'available' });
  Reservation.findOne = async () => ({ id: 'reservation-blocker' });
  MaintenanceBlock.findOne = async () => null;
  Notification.create = async () => {
    createdNotification = true;
  };

  try {
    const notified = await waitlistService.notifyWaitlistAvailable(
      'd1b3efc4-48f4-4ec1-9af0-47eccb939600',
      start,
      end,
    );

    assert.equal(notified, 0);
    assert.equal(updated, false);
    assert.equal(createdNotification, false);
  } finally {
    originals.forEach(([model, key, implementation]) => {
      model[key] = implementation;
    });
  }
});
