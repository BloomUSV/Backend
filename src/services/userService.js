import { Op } from 'sequelize';
import { User } from '../models/index.js';
import { ApiError } from '../errors/ApiError.js';

const USER_ATTRIBUTES = [
  'id',
  'fullName',
  'email',
  'emailVerified',
  'role',
  'isActive',
  'createdAt',
  'updatedAt',
];

export async function listUsers({ page, pageSize, search }) {
  const normalizedPage = Number(page || 1);
  const normalizedPageSize = Number(pageSize || 20);
  const where = {};
  if (search?.trim()) {
    const searchPattern = `%${search.trim().replace(/[\\%_]/g, '\\$&')}%`;
    where[Op.or] = ['fullName', 'email'].map((field) => ({
      [field]: { [Op.iLike]: searchPattern },
    }));
  }

  const { count, rows } = await User.findAndCountAll({
    attributes: USER_ATTRIBUTES,
    where,
    limit: normalizedPageSize,
    offset: (normalizedPage - 1) * normalizedPageSize,
    order: [
      ['createdAt', 'DESC'],
      ['id', 'ASC'],
    ],
  });

  return {
    data: rows,
    pagination: {
      page: normalizedPage,
      pageSize: normalizedPageSize,
      totalItems: count,
      totalPages: Math.ceil(count / normalizedPageSize),
    },
  };
}

export async function updateUserAccess(userId, updates) {
  const user = await User.findByPk(userId);

  if (!user) {
    throw new ApiError(404, 'NOT_FOUND', 'Utilizatorul nu a fost găsit.');
  }

  await user.update(updates);
  return user;
}
