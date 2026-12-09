# Udemy Personal Backend

## Configuration

`NODE_ENV` accepts `development`, `test`, or `production` and defaults to `development`.
`PORT` defaults to `3000`. `CORS_ALLOWED_ORIGINS` is a comma-separated allowlist: local
HTTP `localhost` or `127.0.0.1` origins in development and test, and explicit HTTPS origins
in production. Production startup fails when its allowlist is absent.

Database-backed startup requires all of these values and fails when any is absent or invalid:

```text
DATABASE_HOST
DATABASE_PORT
DATABASE_USERNAME
DATABASE_PASSWORD
DATABASE_NAME
DATABASE_SCHEMA
```

Identity authentication also requires `IDENTITY_THROTTLE_HMAC_SECRET`: a base64url-encoded secret
of at least 32 bytes. Supply it through the runtime environment; do not place a secret value in
source control or this example configuration.

`DATABASE_SCHEMA` must be a lowercase PostgreSQL identifier. TypeORM schema synchronization is
disabled. Create the selected database and schema before applying forward-only migrations:

```bash
npm run migration:run
```

Minimal NestJS backend baseline for the Udemy Personal project.

### Optional qualified Media uploads

With `MEDIA_LOCAL_PROFILE=mdi005-qualified-local`, Media file uploads require a PostgreSQL
server that supports `transaction_timeout`. PostgreSQL introduced this setting in version 17.
The local Media upload profile was qualified on PostgreSQL 18.4.

## API

The health-style Hello endpoint is available at `GET /api/v1/hello` and returns the current service greeting.

The identity boundary provides `GET /api/v1/auth/csrf`, `POST /api/v1/auth/register`,
`POST /api/v1/auth/login`, `GET /api/v1/auth/me`, and `POST /api/v1/auth/logout`.
Registration creates an ordinary account and does not authenticate it. `GET /api/v1/auth/csrf`
creates a pre-auth session when no cookie is supplied, rotates active pre-auth or authenticated
session CSRF state, and clears/returns `401` for terminal supplied cookies. `GET /api/v1/auth/me`
returns only the current authenticated user's `id` and `email`, sends `Cache-Control: no-store`,
and does not renew the session. Registration, login, and logout require an allowed `Origin`, the
`__Host-session` cookie, and the current `X-CSRF-Token`; logout clears the cookie and returns a
bodyless `204`.

## Prerequisites

Use Node.js 22 and npm.

## Commands

```bash
npm ci
npm run format:check
npm run lint
npm run typecheck
npm run test:unit
npm run test:e2e
npm run build
```

For local development:

```bash
npm run start:dev
```

## Container image

Build the production image for `linux/amd64` from the repository root. On an arm64 host, use a
builder that can execute amd64 build steps on a native amd64 node or through emulation.

```bash
docker build --platform linux/amd64 --tag udemy-personal-backend:local .
```

Run it with an external environment file that supplies the configuration listed above. Do not
store that file in the repository or image. The selected database and schema must exist and have
the required forward-only migrations applied before startup.

```bash
docker run --rm --env-file /path/to/runtime.env -p 127.0.0.1:3000:3000 udemy-personal-backend:local
```

The image listens on `PORT`, which defaults to `3000`. When `PORT` changes, map the same
container port, for example `-p 127.0.0.1:8080:8080` with `PORT=8080` in the runtime environment. The
container health check requests `GET /api/v1/hello` over its loopback interface.
