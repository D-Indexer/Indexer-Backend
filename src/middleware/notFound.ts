import { RequestHandler } from 'express';
import { sendProblem } from '../http/errors';

export const notFoundHandler: RequestHandler = (req, res) => {
  sendProblem(
    res,
    {
      code: 'not_found',
      status: 404,
      detail: 'Route not found',
      extensions: { path: req.originalUrl },
    },
    req.id ?? ''
  );
};
