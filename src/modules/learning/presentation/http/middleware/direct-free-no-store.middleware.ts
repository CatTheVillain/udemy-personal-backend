import type { NextFunction, Request, Response } from 'express';

/** Applies before the route's authentication and CSRF guards can reject the request. */
export function setDirectFreeNoStore(
  _request: Request,
  response: Response,
  next: NextFunction,
): void {
  response.setHeader('Cache-Control', 'no-store');
  next();
}
