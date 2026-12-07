import express from 'express';
import type { Request, Response } from 'express';

import { agentPinsService } from '@/modules/agent-asks/agent-pins.service.js';
import { asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

const router = express.Router();

router.get(
  '/',
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(createApiSuccessResponse(agentPinsService.list()));
  }),
);

router.delete(
  '/:id',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse(agentPinsService.removeById(req.params.id)));
  }),
);

export default router;
