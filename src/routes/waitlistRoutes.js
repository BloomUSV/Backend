import { Router } from 'express';
import { body, param, query } from 'express-validator';
import { authenticate, authorize } from '../middleware/auth.js';
import { validateRequest } from '../middleware/validateRequest.js';
import * as waitlistService from '../services/waitlistService.js';

const router = Router();

router.get(
  '/',
  authenticate,
  authorize('user'),
  query('resourceId').optional().isUUID(),
  query('status')
    .optional()
    .isIn(['waiting', 'notified', 'confirmed', 'expired']),
  validateRequest(400),
  async (req, res, next) => {
    try {
      res.json(
        await waitlistService.listWaitlist(req.auth.sub, {
          resourceId: req.query.resourceId,
          status: req.query.status,
        }),
      );
    } catch (error) {
      next(error);
    }
  },
);

router.post(
  '/',
  authenticate,
  authorize('user'),
  body('resourceId').isUUID(),
  body('desiredStart').isISO8601().toDate(),
  body('desiredEnd').isISO8601().toDate(),
  body('requirements').optional().isObject(),
  validateRequest(),
  async (req, res, next) => {
    try {
      res
        .status(201)
        .json(
          await waitlistService.createWaitlistEntry(req.body, req.auth.sub),
        );
    } catch (error) {
      next(error);
    }
  },
);

router.put(
  '/:entryId',
  authenticate,
  authorize('user'),
  param('entryId').isUUID(),
  body('desiredStart').isISO8601().toDate(),
  body('desiredEnd').isISO8601().toDate(),
  body('requirements').isObject(),
  validateRequest(),
  async (req, res, next) => {
    try {
      res.json(
        await waitlistService.updateWaitlistEntry(
          req.params.entryId,
          req.body,
          req.auth.sub,
        ),
      );
    } catch (error) {
      next(error);
    }
  },
);

router.delete(
  '/:entryId',
  authenticate,
  authorize('user'),
  param('entryId').isUUID(),
  validateRequest(400),
  async (req, res, next) => {
    try {
      res.json(
        await waitlistService.removeWaitlistEntry(req.params.entryId, req.auth),
      );
    } catch (error) {
      next(error);
    }
  },
);

export default router;
