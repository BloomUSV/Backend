import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import jwt from 'jsonwebtoken';
import request from 'supertest';

process.env.DATABASE_URL =
  process.env.DATABASE_URL ||
  'postgres://postgres:postgres@localhost:5432/research_resource_manager';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret';

let app;
let MaintenanceBlock;
let Notification;
let Reservation;
let Resource;
let User;
let WaitlistEntry;
let sequelize;

before(async () => {
  const models = await import('../src/models/index.js');
  MaintenanceBlock = models.MaintenanceBlock;
  Notification = models.Notification;
  Reservation = models.Reservation;
  Resource = models.Resource;
  User = models.User;
  WaitlistEntry = models.WaitlistEntry;
  sequelize = (await import('../src/config/database.js')).sequelize;
  app = (await import('../src/app.js')).default;
});

const managerId = 'd1b3efc4-48f4-4ec1-9af0-47eccb939600';
const blockId = '29fe1434-a3ef-43be-a0fc-2ab4b52dd332';
const resourceId = '8b28915c-fc35-4f90-b03b-5cf41a95a66d';

async function withRole(role, callback) {
  const originalFindByPk = User.findByPk;
  const originalTransaction = sequelize.transaction;
  User.findByPk = async (id) => ({ id, role, isActive: true });
  sequelize.transaction = async (handler) =>
    handler({ LOCK: { UPDATE: 'UPDATE' } });
  const token = jwt.sign({}, process.env.JWT_SECRET, { subject: managerId });

  try {
    await callback(`rrm.accessToken=${token}`);
  } finally {
    User.findByPk = originalFindByPk;
    sequelize.transaction = originalTransaction;
  }
}

test('authenticated users can filter maintenance blocks by resource', async () => {
  const originalFindAll = MaintenanceBlock.findAll;
  let queryOptions;
  MaintenanceBlock.findAll = async (options) => {
    queryOptions = options;
    return [];
  };

  try {
    await withRole('user', async (cookie) => {
      const response = await request(app)
        .get(`/api/maintenance-blocks?resourceId=${resourceId}`)
        .set('Cookie', cookie);

      assert.equal(response.status, 200);
      assert.deepEqual(response.body, []);
      assert.deepEqual(queryOptions.where, { resourceId });
    });
  } finally {
    MaintenanceBlock.findAll = originalFindAll;
  }
});

test('deleting a maintenance block notifies matching waitlist users', async () => {
  const originals = [
    [MaintenanceBlock, 'findByPk', MaintenanceBlock.findByPk],
    [MaintenanceBlock, 'findOne', MaintenanceBlock.findOne],
    [WaitlistEntry, 'findAll', WaitlistEntry.findAll],
    [Notification, 'create', Notification.create],
    [Reservation, 'findOne', Reservation.findOne],
    [Resource, 'findOne', Resource.findOne],
  ];
  const startsAt = new Date(Date.now() + 60 * 60 * 1000);
  const endsAt = new Date(startsAt.getTime() + 2 * 60 * 60 * 1000);
  const entry = {
    resourceId,
    userId: '11111111-1111-4111-8111-111111111111',
    desiredStart: new Date(startsAt.getTime() + 30 * 60 * 1000),
    desiredEnd: new Date(startsAt.getTime() + 90 * 60 * 1000),
    status: 'waiting',
    update: async function (values) {
      Object.assign(this, values);
    },
  };
  let destroyed = false;
  let notificationInput;
  MaintenanceBlock.findByPk = async () => ({
    id: blockId,
    resourceId,
    startsAt,
    endsAt,
    destroy: async () => {
      destroyed = true;
    },
  });
  MaintenanceBlock.findOne = async () => null;
  WaitlistEntry.findAll = async () => [entry];
  Reservation.findOne = async () => null;
  Resource.findOne = async () => ({ id: resourceId, state: 'available' });
  Notification.create = async (input) => {
    notificationInput = input;
    return input;
  };

  try {
    await withRole('manager', async (cookie) => {
      const response = await request(app)
        .delete(`/api/maintenance-blocks/${blockId}`)
        .set('Cookie', cookie)
        .set('Origin', 'http://localhost:8443');

      assert.equal(response.status, 204);
      assert.equal(destroyed, true);
      assert.equal(entry.status, 'notified');
      assert.equal(notificationInput.userId, entry.userId);
      assert.equal(notificationInput.type, 'slot_available');
    });
  } finally {
    originals.forEach(([model, key, implementation]) => {
      model[key] = implementation;
    });
  }
});

test('regular users cannot delete maintenance blocks', async () => {
  const originalFindByPk = MaintenanceBlock.findByPk;
  MaintenanceBlock.findByPk = async () => {
    throw new Error('The maintenance block should not be read.');
  };

  try {
    await withRole('user', async (cookie) => {
      const response = await request(app)
        .delete(`/api/maintenance-blocks/${blockId}`)
        .set('Cookie', cookie)
        .set('Origin', 'http://localhost:8443');

      assert.equal(response.status, 403);
      assert.equal(response.body.code, 'FORBIDDEN');
    });
  } finally {
    MaintenanceBlock.findByPk = originalFindByPk;
  }
});
