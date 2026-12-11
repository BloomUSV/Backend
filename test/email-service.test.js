import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import nodemailer from 'nodemailer';

process.env.DATABASE_URL =
  process.env.DATABASE_URL ||
  'postgres://postgres:postgres@localhost:5432/research_resource_manager';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-email-outbox-key';
process.env.EMAIL_DELIVERY_MODE = 'resend';
process.env.RESEND_API_KEY = 'test-resend-key';
process.env.EMAIL_FROM = 'Research Resource Manager <test@example.com>';

let EmailOutbox;
let Notification;
let User;
let sequelize;
let emailService;
let notificationCreationService;

before(async () => {
  const models = await import('../src/models/index.js');
  EmailOutbox = models.EmailOutbox;
  Notification = models.Notification;
  User = models.User;
  sequelize = (await import('../src/config/database.js')).sequelize;
  emailService = await import('../src/services/emailService.js');
  notificationCreationService =
    await import('../src/services/notificationCreationService.js');
});

test('email outbox payload is encrypted at rest and decrypted for Resend', async () => {
  const originalCreate = EmailOutbox.create;
  const originalFetch = globalThis.fetch;
  let storedValues;
  let request;
  EmailOutbox.create = async (values) => {
    storedValues = values;
    return values;
  };
  globalThis.fetch = async (url, options) => {
    request = { url, options };
    return { ok: true, status: 200 };
  };

  try {
    const entry = await emailService.enqueueEmail({
      recipientEmail: 'researcher@example.edu',
      payload: {
        subject: 'Confirm address',
        text: 'Use the secret verifyEmail=token link.',
      },
    });

    assert.equal(storedValues.recipientEmail, 'researcher@example.edu');
    assert.equal(storedValues.payloadEncrypted.includes('verifyEmail='), false);
    await emailService.deliverEmail(entry);

    assert.equal(request.url, 'https://api.resend.com/emails');
    assert.equal(
      request.options.headers.Authorization,
      'Bearer test-resend-key',
    );
    assert.deepEqual(JSON.parse(request.options.body), {
      from: 'Research Resource Manager <test@example.com>',
      to: 'researcher@example.edu',
      subject: 'Confirm address',
      text: 'Use the secret verifyEmail=token link.',
    });
  } finally {
    EmailOutbox.create = originalCreate;
    globalThis.fetch = originalFetch;
  }
});

test('only queues notification emails for confirmed addresses', async () => {
  const originals = [
    [Notification, 'create', Notification.create],
    [User, 'findByPk', User.findByPk],
    [EmailOutbox, 'create', EmailOutbox.create],
    [sequelize, 'transaction', sequelize.transaction],
  ];
  const queued = [];
  Notification.create = async (values) => ({ id: 'notice-1', ...values });
  User.findByPk = async () => ({
    email: 'researcher@example.edu',
    emailVerified: false,
  });
  sequelize.transaction = async (handler) => handler({});
  EmailOutbox.create = async (values) => {
    queued.push(values);
  };

  try {
    const notice = await notificationCreationService.createNotification({
      userId: 'user-1',
      type: 'slot_available',
      message: 'A resource slot is available.',
    });
    assert.equal(notice.id, 'notice-1');
    assert.equal(queued.length, 0);

    User.findByPk = async () => ({
      email: 'confirmed@example.edu',
      emailVerified: true,
    });
    await notificationCreationService.createNotification({
      userId: 'user-2',
      type: 'slot_available',
      message: 'A resource slot is available.',
    });
    assert.equal(queued.length, 1);
    assert.equal(queued[0].recipientEmail, 'confirmed@example.edu');
  } finally {
    originals.forEach(([model, key, original]) => {
      model[key] = original;
    });
  }
});

test('email delivery reports provider failures for retry handling', async () => {
  const originalCreate = EmailOutbox.create;
  const originalFetch = globalThis.fetch;
  let entry;
  EmailOutbox.create = async (values) => {
    entry = values;
    return values;
  };
  globalThis.fetch = async () => ({ ok: false, status: 503 });

  try {
    await emailService.enqueueEmail({
      recipientEmail: 'researcher@example.edu',
      payload: { subject: 'Test', text: 'Test message.' },
    });
    await assert.rejects(
      emailService.deliverEmail(entry),
      /Resend request failed with status 503/,
    );
  } finally {
    EmailOutbox.create = originalCreate;
    globalThis.fetch = originalFetch;
  }
});

test('SMTP mode sends mail using Gmail credentials and closes the transport', async () => {
  const originalCreate = EmailOutbox.create;
  const originalCreateTransport = nodemailer.createTransport;
  const originalMode = process.env.EMAIL_DELIVERY_MODE;
  const originalUser = process.env.SMTP_USER;
  const originalPassword = process.env.SMTP_APP_PASSWORD;
  const originalFrom = process.env.EMAIL_FROM;
  let transportOptions;
  let sentMessage;
  let transportClosed = false;
  EmailOutbox.create = async (values) => values;
  process.env.EMAIL_DELIVERY_MODE = 'smtp';
  process.env.SMTP_USER = 'project.test@gmail.com';
  process.env.SMTP_APP_PASSWORD = 'abcd efgh ijkl mnop';
  delete process.env.EMAIL_FROM;
  nodemailer.createTransport = (options) => {
    transportOptions = options;
    return {
      sendMail: async (message) => {
        sentMessage = message;
      },
      close: () => {
        transportClosed = true;
      },
    };
  };

  try {
    const entry = await emailService.enqueueEmail({
      recipientEmail: 'researcher@example.edu',
      payload: {
        subject: 'Confirm address',
        text: 'Use the verification link.',
        html: '<p>Use the verification link.</p>',
      },
    });

    await emailService.deliverEmail(entry);

    assert.deepEqual(transportOptions, {
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user: 'project.test@gmail.com', pass: 'abcdefghijklmnop' },
    });
    assert.deepEqual(sentMessage, {
      from: 'Research Resource Manager <project.test@gmail.com>',
      to: 'researcher@example.edu',
      subject: 'Confirm address',
      text: 'Use the verification link.',
      html: '<p>Use the verification link.</p>',
    });
    assert.equal(transportClosed, true);
  } finally {
    EmailOutbox.create = originalCreate;
    nodemailer.createTransport = originalCreateTransport;
    process.env.EMAIL_DELIVERY_MODE = originalMode;
    process.env.SMTP_USER = originalUser;
    process.env.SMTP_APP_PASSWORD = originalPassword;
    process.env.EMAIL_FROM = originalFrom;
  }
});

test('console email mode previews the message locally without calling Resend', async () => {
  const originalCreate = EmailOutbox.create;
  const originalMode = process.env.EMAIL_DELIVERY_MODE;
  const originalNodeEnv = process.env.NODE_ENV;
  const originalFetch = globalThis.fetch;
  const originalInfo = console.info;
  let preview;
  let fetchCalled = false;
  EmailOutbox.create = async (values) => values;
  process.env.EMAIL_DELIVERY_MODE = 'console';
  delete process.env.NODE_ENV;
  globalThis.fetch = async () => {
    fetchCalled = true;
    return { ok: true, status: 200 };
  };
  console.info = (message) => {
    preview = message;
  };

  try {
    const entry = await emailService.enqueueEmail({
      recipientEmail: 'researcher@example.edu',
      payload: {
        subject: 'Confirm address',
        text: 'Open http://localhost:8443/?verifyEmail=dev-token',
      },
    });

    await emailService.deliverEmail(entry);

    assert.match(preview, /Development email preview/);
    assert.match(preview, /researcher@example\.edu/);
    assert.match(preview, /verifyEmail=dev-token/);
    assert.equal(fetchCalled, false);
  } finally {
    EmailOutbox.create = originalCreate;
    process.env.EMAIL_DELIVERY_MODE = originalMode;
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
    globalThis.fetch = originalFetch;
    console.info = originalInfo;
  }
});

test('console email mode cannot expose verification links in production', async () => {
  const originalCreate = EmailOutbox.create;
  const originalMode = process.env.EMAIL_DELIVERY_MODE;
  const originalNodeEnv = process.env.NODE_ENV;
  EmailOutbox.create = async (values) => values;
  process.env.EMAIL_DELIVERY_MODE = 'console';
  process.env.NODE_ENV = 'production';

  try {
    const entry = await emailService.enqueueEmail({
      recipientEmail: 'researcher@example.edu',
      payload: { subject: 'Confirm address', text: 'Secret link.' },
    });
    await assert.rejects(
      emailService.deliverEmail(entry),
      /not allowed in production/,
    );
  } finally {
    EmailOutbox.create = originalCreate;
    process.env.EMAIL_DELIVERY_MODE = originalMode;
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
  }
});
