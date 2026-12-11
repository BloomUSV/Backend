import { Op } from 'sequelize';
import { ApiError } from '../errors/ApiError.js';
import {
  MaintenanceBlock,
  Reservation,
  Resource,
  WaitlistEntry,
} from '../models/index.js';
import { createNotification } from './notificationCreationService.js';

export async function notifyWaitlistAvailable(resourceId, start, end) {
  const resource = await Resource.findOne({
    where: { id: resourceId, isActive: true },
  });
  if (!resource || resource.state === 'maintenance') {
    return 0;
  }

  const entries = await WaitlistEntry.findAll({
    where: {
      resourceId,
      status: 'waiting',
      desiredStart: { [Op.lt]: end },
      desiredEnd: { [Op.gt]: start },
    },
    order: [
      ['createdAt', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  let notifiedCount = 0;
  const now = new Date();

  for (const entry of entries) {
    if (new Date(entry.desiredStart) <= now) {
      continue;
    }

    const interval = {
      resourceId,
      startsAt: { [Op.lt]: entry.desiredEnd },
      endsAt: { [Op.gt]: entry.desiredStart },
    };
    const [reservation, maintenanceBlock] = await Promise.all([
      Reservation.findOne({
        where: {
          ...interval,
          status: { [Op.in]: ['pending', 'confirmed', 'in_progress'] },
        },
      }),
      MaintenanceBlock.findOne({ where: interval }),
    ]);
    if (reservation || maintenanceBlock) {
      continue;
    }

    await entry.update({ status: 'notified' });
    await createNotification({
      userId: entry.userId,
      message: 'Intervalul solicitat pentru resursă este acum disponibil.',
      type: 'slot_available',
    });
    notifiedCount += 1;
  }
  return notifiedCount;
}

export async function notifyWaitlistMaintenance(resourceId, start, end) {
  const entries = await WaitlistEntry.findAll({
    where: {
      resourceId,
      status: 'waiting',
      desiredStart: { [Op.lt]: end },
      desiredEnd: { [Op.gt]: start },
    },
  });
  for (const entry of entries) {
    await createNotification({
      userId: entry.userId,
      message:
        'Intervalul solicitat este temporar indisponibil din cauza unei mentenanțe.',
      type: 'resource_maintenance',
    });
  }
  return entries.length;
}

export async function listWaitlist(userId, filters = {}) {
  const where = { userId };
  if (filters.resourceId) {
    where.resourceId = filters.resourceId;
  }
  if (filters.status) {
    where.status = filters.status;
  }

  await WaitlistEntry.update(
    { status: 'expired' },
    {
      where: {
        userId,
        status: { [Op.in]: ['waiting', 'notified'] },
        desiredEnd: { [Op.lt]: new Date() },
      },
    },
  );
  const entries = await WaitlistEntry.findAll({
    where,
    order: [
      ['createdAt', 'ASC'],
      ['id', 'ASC'],
    ],
  });
  const resourceIds = [...new Set(entries.map((entry) => entry.resourceId))];
  let resources = [];
  let queueEntries = [];
  if (resourceIds.length > 0) {
    [resources, queueEntries] = await Promise.all([
      Resource.findAll({
        where: { id: { [Op.in]: resourceIds } },
        attributes: ['id', 'name'],
      }),
      WaitlistEntry.findAll({
        where: {
          resourceId: { [Op.in]: resourceIds },
          status: 'waiting',
        },
        attributes: ['id', 'resourceId'],
        order: [
          ['createdAt', 'ASC'],
          ['id', 'ASC'],
        ],
      }),
    ]);
  }
  const resourceNames = Object.fromEntries(
    resources.map((resource) => [resource.id, resource.name]),
  );
  const positions = new Map();
  const nextPosition = new Map();
  for (const entry of queueEntries) {
    const position = (nextPosition.get(entry.resourceId) ?? 0) + 1;
    nextPosition.set(entry.resourceId, position);
    positions.set(entry.id, position);
  }

  return entries.map((entry) => {
    return {
      ...entry.toJSON(),
      resourceName: resourceNames[entry.resourceId] || null,
      position: positions.get(entry.id) ?? null,
    };
  });
}

function validateInterval(desiredStart, desiredEnd) {
  const start = new Date(desiredStart);
  const end = new Date(desiredEnd);
  if (
    isNaN(start.getTime()) ||
    isNaN(end.getTime()) ||
    start < new Date() ||
    start >= end
  ) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      'Alege un interval viitor cu sfârșitul ulterior începutului.',
    );
  }
  return { start, end };
}

async function getWaitlistEntryResponse(entry, userId) {
  const entries = await listWaitlist(userId, { resourceId: entry.resourceId });
  const response = entries.find((candidate) => candidate.id === entry.id);
  if (!response) {
    throw new Error('The saved waitlist entry could not be retrieved.');
  }
  return response;
}

export async function createWaitlistEntry(input, userId) {
  const { start, end } = validateInterval(input.desiredStart, input.desiredEnd);
  const resource = await Resource.findOne({
    where: { id: input.resourceId, isActive: true },
  });
  if (!resource) {
    throw new ApiError(404, 'NOT_FOUND', 'Resursa nu a fost găsită.');
  }
  const duplicate = await WaitlistEntry.findOne({
    where: {
      userId,
      resourceId: input.resourceId,
      status: { [Op.in]: ['waiting', 'notified'] },
      desiredStart: { [Op.lt]: end },
      desiredEnd: { [Op.gt]: start },
    },
  });
  if (duplicate) {
    throw new ApiError(
      409,
      'WAITLIST_CONFLICT',
      'Ai deja o înregistrare pentru acest interval.',
    );
  }
  const entry = await WaitlistEntry.create({
    userId,
    resourceId: input.resourceId,
    desiredStart: start,
    desiredEnd: end,
    requirements: input.requirements ?? {},
  });
  return getWaitlistEntryResponse(entry, userId);
}

export async function updateWaitlistEntry(id, input, userId) {
  const entry = await WaitlistEntry.findByPk(id);
  if (!entry) {
    throw new ApiError(404, 'NOT_FOUND', 'Înregistrarea nu a fost găsită.');
  }
  if (entry.userId !== userId) {
    throw new ApiError(403, 'FORBIDDEN', 'Nu ai permisiunea.');
  }
  if (!['waiting', 'notified'].includes(entry.status)) {
    throw new ApiError(
      409,
      'WAITLIST_CONFLICT',
      'Preferințele acestei înregistrări nu mai pot fi modificate.',
    );
  }

  const { start, end } = validateInterval(input.desiredStart, input.desiredEnd);
  const duplicate = await WaitlistEntry.findOne({
    where: {
      id: { [Op.ne]: id },
      userId,
      resourceId: entry.resourceId,
      status: { [Op.in]: ['waiting', 'notified'] },
      desiredStart: { [Op.lt]: end },
      desiredEnd: { [Op.gt]: start },
    },
  });
  if (duplicate) {
    throw new ApiError(
      409,
      'WAITLIST_CONFLICT',
      'Ai deja o înregistrare pentru acest interval.',
    );
  }

  await entry.update({
    desiredStart: start,
    desiredEnd: end,
    requirements: input.requirements,
    status: 'waiting',
  });
  await notifyWaitlistAvailable(entry.resourceId, start, end);
  return getWaitlistEntryResponse(entry, userId);
}

export async function removeWaitlistEntry(id, actor) {
  const entry = await WaitlistEntry.findByPk(id);
  if (!entry) {
    throw new ApiError(404, 'NOT_FOUND', 'Înregistrarea nu a fost găsită.');
  }
  if (actor.role === 'user' && entry.userId !== actor.sub) {
    throw new ApiError(403, 'FORBIDDEN', 'Nu ai permisiunea.');
  }
  if (!['waiting', 'notified'].includes(entry.status)) {
    throw new ApiError(
      409,
      'WAITLIST_CONFLICT',
      'Această înregistrare nu mai poate fi retrasă.',
    );
  }
  await entry.update({ status: 'expired' });
  return { id };
}
