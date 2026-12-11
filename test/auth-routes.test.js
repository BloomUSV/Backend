import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import request from 'supertest';

process.env.DATABASE_URL =
  process.env.DATABASE_URL ||
  'postgres://postgres:postgres@localhost:5432/research_resource_manager';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-secret';
process.env.EMAIL_DELIVERY_MODE = 'resend';
process.env.RESEND_API_KEY = 'test-resend-key';
process.env.EMAIL_FROM = 'Research Resource Manager <test@example.com>';

let app;
let User;
let EmailOutbox;
let sequelize;

before(async () => {
  const models = await import('../src/models/index.js');
  User = models.User;
  EmailOutbox = models.EmailOutbox;
  sequelize = (await import('../src/config/database.js')).sequelize;
  const module = await import('../src/app.js');
  app = module.default;
});

const userId = 'd1b3efc4-48f4-4ec1-9af0-47eccb939600';

test('registration stores a bcrypt hash and returns a regular user', async () => {
  const originalFindOne = User.findOne;
  const originalCreate = User.create;
  const originalTransaction = sequelize.transaction;
  const originalOutboxCreate = EmailOutbox.create;
  let createdValues;
  let queuedValues;
  User.findOne = async () => null;
  User.create = async (values) => {
    createdValues = values;
    return {
      id: userId,
      fullName: values.fullName,
      email: values.email,
      role: values.role,
      isActive: true,
      emailVerified: values.emailVerified,
      createdAt: new Date('2025-01-15T10:00:00Z'),
      updatedAt: new Date('2025-01-15T10:00:00Z'),
    };
  };
  sequelize.transaction = async (callback) =>
    callback({ LOCK: { UPDATE: 'UPDATE' } });
  EmailOutbox.create = async (values) => {
    queuedValues = values;
  };

  try {
    const response = await request(app).post('/api/auth/register').send({
      fullName: '  Andrei Ionescu  ',
      email: 'ANDREI@example.edu',
      password: 'a-long-registration-password',
    });

    assert.equal(response.status, 201);
    assert.equal(createdValues.fullName, 'Andrei Ionescu');
    assert.equal(createdValues.email, 'andrei@example.edu');
    assert.equal(createdValues.role, 'user');
    assert.notEqual(createdValues.passwordHash, 'a-long-registration-password');
    assert.equal(
      await bcrypt.compare(
        'a-long-registration-password',
        createdValues.passwordHash,
      ),
      true,
    );
    assert.deepEqual(response.body.user, {
      id: userId,
      fullName: 'Andrei Ionescu',
      email: 'andrei@example.edu',
      emailVerified: false,
      role: 'user',
      isActive: true,
      createdAt: '2025-01-15T10:00:00.000Z',
      updatedAt: '2025-01-15T10:00:00.000Z',
    });
    assert.equal('passwordHash' in response.body.user, false);
    assert.equal(response.headers['set-cookie'], undefined);
    assert.equal(createdValues.emailVerified, false);
    assert.equal(typeof createdValues.emailVerificationTokenHash, 'string');
    assert.equal(
      typeof createdValues.emailVerificationExpiresAt.toISOString,
      'function',
    );
    assert.equal(queuedValues.recipientEmail, 'andrei@example.edu');
    assert.equal(queuedValues.payloadEncrypted.includes('verifyEmail='), false);
  } finally {
    User.findOne = originalFindOne;
    User.create = originalCreate;
    sequelize.transaction = originalTransaction;
    EmailOutbox.create = originalOutboxCreate;
  }
});

test('email verification consumes a valid token and rejects its reuse', async () => {
  const originalFindOne = User.findOne;
  const originalTransaction = sequelize.transaction;
  let verifiedValues;
  let lookupCount = 0;
  const user = {
    update: async (values) => {
      verifiedValues = values;
    },
  };
  User.findOne = async () => (lookupCount++ === 0 ? user : null);
  sequelize.transaction = async (callback) =>
    callback({ LOCK: { UPDATE: 'UPDATE' } });

  try {
    const response = await request(app)
      .post('/api/auth/verify-email')
      .send({ token: 'a'.repeat(43) });

    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { verified: true });
    assert.equal(verifiedValues.emailVerified, true);
    assert.equal(verifiedValues.emailVerificationTokenHash, null);
    assert.equal(verifiedValues.emailVerificationExpiresAt, null);

    const reusedTokenResponse = await request(app)
      .post('/api/auth/verify-email')
      .send({ token: 'a'.repeat(43) });
    assert.equal(reusedTokenResponse.status, 400);
    assert.equal(
      reusedTokenResponse.body.code,
      'INVALID_VERIFICATION_TOKEN',
    );
  } finally {
    User.findOne = originalFindOne;
    sequelize.transaction = originalTransaction;
  }
});

test('email verification rejects expired or unknown tokens', async () => {
  const originalFindOne = User.findOne;
  const originalTransaction = sequelize.transaction;
  User.findOne = async () => null;
  sequelize.transaction = async (callback) =>
    callback({ LOCK: { UPDATE: 'UPDATE' } });

  try {
    const response = await request(app)
      .post('/api/auth/verify-email')
      .send({ token: 'b'.repeat(43) });

    assert.equal(response.status, 400);
    assert.equal(response.body.code, 'INVALID_VERIFICATION_TOKEN');
  } finally {
    User.findOne = originalFindOne;
    sequelize.transaction = originalTransaction;
  }
});

test('authenticated users can resend an email verification link', async () => {
  const originalFindByPk = User.findByPk;
  const originalTransaction = sequelize.transaction;
  const originalOutboxCreate = EmailOutbox.create;
  const outboxEntries = [];
  const user = {
    id: userId,
    fullName: 'Andrei Ionescu',
    email: 'andrei@example.edu',
    role: 'user',
    isActive: true,
    emailVerified: false,
    emailVerificationSentAt: null,
    update: async function (values) {
      Object.assign(this, values);
    },
  };
  User.findByPk = async () => user;
  sequelize.transaction = async (callback) =>
    callback({ LOCK: { UPDATE: 'UPDATE' } });
  EmailOutbox.create = async (values) => {
    outboxEntries.push(values);
  };
  const token = jwt.sign({ role: 'user' }, process.env.JWT_SECRET, {
    subject: userId,
  });

  try {
    const response = await request(app)
      .post('/api/auth/email-verification/resend')
      .set('Cookie', `rrm.accessToken=${token}`)
      .set('Origin', 'http://localhost:8443')
      .send({});

    assert.equal(response.status, 202);
    assert.equal(outboxEntries.length, 1);
    assert.equal(outboxEntries[0].recipientEmail, user.email);
    assert.equal(typeof user.emailVerificationTokenHash, 'string');
  } finally {
    User.findByPk = originalFindByPk;
    sequelize.transaction = originalTransaction;
    EmailOutbox.create = originalOutboxCreate;
  }
});

test('email verification resend reports when delivery is disabled', async () => {
  const originalFindByPk = User.findByPk;
  const originalMode = process.env.EMAIL_DELIVERY_MODE;
  const token = jwt.sign({ role: 'user' }, process.env.JWT_SECRET, {
    subject: userId,
  });
  User.findByPk = async () => ({
    id: userId,
    isActive: true,
    role: 'user',
  });
  process.env.EMAIL_DELIVERY_MODE = 'disabled';

  try {
    const response = await request(app)
      .post('/api/auth/email-verification/resend')
      .set('Cookie', `rrm.accessToken=${token}`)
      .set('Origin', 'http://localhost:8443')
      .send({});

    assert.equal(response.status, 503);
    assert.equal(response.body.code, 'EMAIL_DELIVERY_NOT_CONFIGURED');
  } finally {
    User.findByPk = originalFindByPk;
    process.env.EMAIL_DELIVERY_MODE = originalMode;
  }
});

test('registration rejects invalid data and privileged role fields', async () => {
  const invalidPassword = await request(app).post('/api/auth/register').send({
    fullName: 'Andrei Ionescu',
    email: 'andrei@example.edu',
    password: 'short',
  });
  const privilegedRole = await request(app).post('/api/auth/register').send({
    fullName: 'Andrei Ionescu',
    email: 'andrei@example.edu',
    password: 'a-long-registration-password',
    role: 'administrator',
  });

  assert.equal(invalidPassword.status, 422);
  assert.equal(invalidPassword.body.code, 'VALIDATION_ERROR');
  assert.equal(privilegedRole.status, 422);
  assert.equal(
    privilegedRole.body.details.some(({ field }) => field === 'role'),
    true,
  );
});

test('registration reports duplicate email without creating a session', async () => {
  const originalFindOne = User.findOne;
  User.findOne = async () => ({ id: userId });

  try {
    const response = await request(app).post('/api/auth/register').send({
      fullName: 'Andrei Ionescu',
      email: 'andrei@example.edu',
      password: 'a-long-registration-password',
    });

    assert.equal(response.status, 409);
    assert.equal(response.body.code, 'EMAIL_IN_USE');
    assert.equal(response.headers['set-cookie'], undefined);
  } finally {
    User.findOne = originalFindOne;
  }
});

test('login rejects an incorrect password', async () => {
  const originalUnscoped = User.unscoped;
  const passwordHash = await bcrypt.hash('correct-password', 4);
  User.unscoped = () => ({
    findOne: async () => ({
      id: userId,
      fullName: 'Andrei Ionescu',
      email: 'andrei@example.edu',
      passwordHash,
      role: 'user',
      isActive: true,
    }),
  });

  try {
    const response = await request(app)
      .post('/api/auth/login')
      .send({ email: 'andrei@example.edu', password: 'wrong-password' });

    assert.equal(response.status, 401);
    assert.equal(response.body.code, 'UNAUTHORIZED');
    assert.equal(response.headers['set-cookie'], undefined);
  } finally {
    User.unscoped = originalUnscoped;
  }
});

test('users can sign in before confirming their email address', async () => {
  const originalUnscoped = User.unscoped;
  const passwordHash = await bcrypt.hash('correct-password', 4);
  User.unscoped = () => ({
    findOne: async () => ({
      id: userId,
      fullName: 'Andrei Ionescu',
      email: 'andrei@example.edu',
      emailVerified: false,
      passwordHash,
      role: 'user',
      isActive: true,
    }),
  });

  try {
    const response = await request(app)
      .post('/api/auth/login')
      .send({ email: 'andrei@example.edu', password: 'correct-password' });

    assert.equal(response.status, 200);
    assert.equal(response.body.user.emailVerified, false);
    assert.ok(response.headers['set-cookie']);
  } finally {
    User.unscoped = originalUnscoped;
  }
});

test('the current-user endpoint rejects an invalid JWT cookie', async () => {
  const response = await request(app)
    .get('/api/auth/me')
    .set('Cookie', 'rrm.accessToken=invalid');

  assert.equal(response.status, 401);
  assert.equal(response.body.code, 'UNAUTHORIZED');
});

test('the current-user endpoint rejects expired, tampered, and unknown-account tokens', async () => {
  const expiredToken = jwt.sign({}, process.env.JWT_SECRET, {
    subject: userId,
    expiresIn: -1,
  });
  const validToken = jwt.sign({}, process.env.JWT_SECRET, {
    subject: userId,
  });
  const [header, payload, signature] = validToken.split('.');
  const tamperedSignature = `${signature[0] === 'a' ? 'b' : 'a'}${signature.slice(1)}`;
  const tamperedToken = `${header}.${payload}.${tamperedSignature}`;

  for (const token of [expiredToken, tamperedToken]) {
    const response = await request(app)
      .get('/api/auth/me')
      .set('Cookie', `rrm.accessToken=${token}`);

    assert.equal(response.status, 401);
    assert.equal(response.body.code, 'UNAUTHORIZED');
  }

  const originalFindByPk = User.findByPk;
  User.findByPk = async () => null;

  try {
    const response = await request(app)
      .get('/api/auth/me')
      .set('Cookie', `rrm.accessToken=${validToken}`);

    assert.equal(response.status, 401);
    assert.equal(response.body.code, 'UNAUTHORIZED');
  } finally {
    User.findByPk = originalFindByPk;
  }
});

test('the current-user endpoint returns a sanitized profile for a valid JWT', async () => {
  const originalFindByPk = User.findByPk;
  const user = {
    id: userId,
    fullName: 'Andrei Ionescu',
    email: 'andrei@example.edu',
    role: 'user',
    isActive: true,
    createdAt: new Date('2025-01-15T10:00:00Z'),
    updatedAt: new Date('2025-01-15T10:00:00Z'),
  };
  User.findByPk = async () => user;
  const token = jwt.sign({}, process.env.JWT_SECRET, { subject: userId });

  try {
    const response = await request(app)
      .get('/api/auth/me')
      .set('Cookie', `rrm.accessToken=${token}`);

    assert.equal(response.status, 200);
    assert.equal(response.body.email, 'andrei@example.edu');
    assert.equal('passwordHash' in response.body, false);
  } finally {
    User.findByPk = originalFindByPk;
  }
});
