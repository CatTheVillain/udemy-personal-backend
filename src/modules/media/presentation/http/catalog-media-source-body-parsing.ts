import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';

export function configureMediaSourceBodyParsing(app: INestApplication, prefix: string): void {
  const nestExpress = app as NestExpressApplication;
  const menu = new RegExp(`^/${prefix}/courses/[^/]+/revisions/[^/]+/media-sources/?$`, 'iu');
  const content = new RegExp(
    `^/${prefix}/courses/[^/]+/revisions/[^/]+/media-sources/[^/]+/content/?$`,
    'iu',
  );
  const isContentPut = (request: Request): boolean =>
    request.method === 'PUT' && content.test(request.path);

  app.use((request: Request, response: Response, next: NextFunction) => {
    if (
      ((request.method === 'GET' || request.method === 'HEAD') && menu.test(request.path)) ||
      isContentPut(request)
    ) {
      response.setHeader('Cache-Control', 'no-store');
    }
    if (isContentPut(request)) {
      // A pre-body refusal may leave an unread request. Close after sending the problem response.
      response.setHeader('Connection', 'close');
    }
    next();
  });

  // Register the stock Express parsers before Nest initialization, with only this PUT excluded.
  nestExpress.useBodyParser('json', {
    type: (request: Request): boolean =>
      !isContentPut(request) && request.is('application/json') === 'application/json',
  });
  nestExpress.useBodyParser('urlencoded', {
    extended: true,
    type: (request: Request): boolean =>
      !isContentPut(request) &&
      request.is('application/x-www-form-urlencoded') === 'application/x-www-form-urlencoded',
  });
}
