import express from 'express';
import type { Request, Response } from 'express';

import { agentPinsService } from '@/modules/agent-asks/agent-pins.service.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

const router = express.Router();

// The pins of one chat, shown in that chat's top bar.
router.get(
  '/',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : '';
    if (!sessionId) {
      throw new AppError('sessionId is required.', { code: 'INVALID_REQUEST_BODY', statusCode: 400 });
    }
    res.json(createApiSuccessResponse(agentPinsService.listForSession(sessionId)));
  }),
);

router.delete(
  '/:id',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(agentPinsService.removeById(req.params.id)));
  }),
);

export default router;
