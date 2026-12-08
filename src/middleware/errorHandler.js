import { ApiError } from '../errors/ApiError.js';

export function errorHandler(error, req, res, next) {
  if (res.headersSent) {
    return next(error);
  }

  if (error instanceof ApiError) {
    const response = { code: error.code, message: error.message };

    if (error.details) {
      response.details = error.details;
    }

    return res.status(error.status).json(response);
  }

  if (error.type === 'entity.parse.failed') {
    return res.status(400).json({
      code: 'BAD_REQUEST',
      message: 'Corpul cererii nu conține JSON valid.',
    });
  }

  if (error.type === 'entity.too.large') {
    return res.status(413).json({
      code: 'PAYLOAD_TOO_LARGE',
      message: 'Corpul cererii depășește limita permisă de 1 MB.',
    });
  }

  if (
    error?.name === 'SequelizeExclusionConstraintError' ||
    error?.parent?.code === '23P01'
  ) {
    return res.status(409).json({
      code: 'RESERVATION_CONFLICT',
      message: 'Intervalul a fost ocupat în timpul cererii.',
    });
  }

  console.error(error);
  return res.status(500).json({
    code: 'INTERNAL_SERVER_ERROR',
    message: 'A apărut o eroare neașteptată.',
  });
}
