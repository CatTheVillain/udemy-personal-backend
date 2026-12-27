import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

/** Registers private cache policy before body parsers, guards, or route handlers can reject. */
export function configureProtectedLessonContentNoStore(
  app: INestApplication,
  prefix: string,
): void {
  const content = new RegExp(
    `^/${prefix}/learning/enrollments/[^/]+/lessons/[^/]+/content/?$`,
    'iu',
  );
  app.use((request: Request, response: Response, next: NextFunction): void => {
    if ((request.method === 'GET' || request.method === 'HEAD') && content.test(request.path)) {
      response.setHeader('Cache-Control', 'private, no-store');
    }
    next();
  });
}
