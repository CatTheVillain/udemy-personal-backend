import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

/** Marks the private organization API before parsers, guards, or route handlers can fail. */
export function configureLearningOrganizationNoStore(app: INestApplication, prefix: string): void {
  const list = new RegExp(`^/${prefix}/learning/?$`, 'iu');
  const organization = new RegExp(`^/${prefix}/learning/enrollments/[^/]+/organization/?$`, 'iu');
  app.use((request: Request, response: Response, next: NextFunction): void => {
    if (
      ((request.method === 'GET' || request.method === 'HEAD') && list.test(request.path)) ||
      (request.method === 'PUT' && organization.test(request.path))
    ) {
      response.setHeader('Cache-Control', 'no-store');
    }
    next();
  });
}
