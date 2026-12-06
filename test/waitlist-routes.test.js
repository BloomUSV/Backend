import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import jwt from 'jsonwebtoken';
import request from 'supertest';

process.env.DATABASE_URL =
  process.env.DATABASE_URL ||
  'postgres://postgres:postgres@localhost:5432/research_resource_manager';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret';

let app;
let Resource;
let User;
let WaitlistEntry;

before(async () => {
  const models = await import('../src/models/index.js');
  Resource = models.Resource;
  User = models.User;
  WaitlistEntry = models.WaitlistEntry;
  app = (await import('../src/app.js')).default;
});

const userId = 'd1b3efc4-48f4-4ec1-9af0-47eccb939600';

async function withRole(role, callback) {
  const originalFindByPk = User.findByPk;
  User.findByPk = async (id) => ({ id, role, isActive: true });
  const token = jwt.sign({}, process.env.JWT_SECRET, { subject: userId });

  try {
    await callback(`rrm.accessToken=${token}`);
  } finally {
    User.findByPk = originalFindByPk;
  }
}

test('managers cannot list all waitlist entries through the API', async () => {
  await withRole('manager', async (cookie) => {
    const response = await request(app)
      .get(
        '/api/waitlist?scope=all&resourceId=29fe1434-a3ef-43be-a0fc-2ab4b52dd332&status=waiting',
      )
      .set('Cookie', cookie);

    assert.equal(response.status, 403);
    assert.equal(response.body.code, 'FORBIDDEN');
  });
});

test('a user requesting all waitlist entries is still limited to their own', async () => {
  const originalUpdate = WaitlistEntry.update;
  const originalFindAll = WaitlistEntry.findAll;
  const originalResourceFindAll = Resource.findAll;
  let expirationWhere;
  let listWhere;
  WaitlistEntry.update = async (_values, options) => {
    expirationWhere = options.where;
    return [0];
  };
  WaitlistEntry.findAll = async (options) => {
    listWhere = options.where;
    return [];
  };

  try {
    await withRole('user', async (cookie) => {
      const response = await request(app)
        .get(
          '/api/waitlist?scope=all&resourceId=29fe1434-a3ef-43be-a0fc-2ab4b52dd332&status=waiting',
        )
        .set('Cookie', cookie);

      assert.equal(response.status, 200);
      assert.deepEqual(response.body, []);
      assert.equal(expirationWhere.userId, userId);
      assert.deepEqual(listWhere, {
        userId,
        resourceId: '29fe1434-a3ef-43be-a0fc-2ab4b52dd332',
        status: 'waiting',
      });
    });
  } finally {
    WaitlistEntry.update = originalUpdate;
    WaitlistEntry.findAll = originalFindAll;
    Resource.findAll = originalResourceFindAll;
  }
});

test('updating waitlist preferences requires an object of requirements', async () => {
  await withRole('user', async (cookie) => {
    const response = await request(app)
      .put('/api/waitlist/29fe1434-a3ef-43be-a0fc-2ab4b52dd332')
      .set('Cookie', cookie)
      .set('Origin', 'http://localhost:8443')
      .send({
        desiredStart: '2026-12-01T10:00:00Z',
        desiredEnd: '2026-12-01T11:00:00Z',
      });

    assert.equal(response.status, 422);
    assert.equal(response.body.code, 'VALIDATION_ERROR');
    assert.equal(response.body.details[0].field, 'requirements');
  });
});
