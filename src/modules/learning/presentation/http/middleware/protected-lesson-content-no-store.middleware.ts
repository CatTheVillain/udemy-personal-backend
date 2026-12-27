import type { NextFunction, Request, Response } from 'express';

/** Sets the cache policy before authentication guards can reject the request. */
export function setProtectedLessonContentNoStore(
  _request: Request,
  response: Response,
  next: NextFunction,
): void {
  response.setHeader('Cache-Control', 'private, no-store');
  next();
}
