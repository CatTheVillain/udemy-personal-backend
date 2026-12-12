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

Fresh authenticated Cart reservations require `COMMERCE_CURRENCY_CODE`, exactly three uppercase ASCII letters, with no default.

`DATABASE_SCHEMA` must be a lowercase PostgreSQL identifier. TypeORM schema synchronization is
disabled. Create the selected database and schema before applying forward-only migrations:

```bash
npm run migration:run
```

Minimal NestJS backend baseline for the Udemy Personal project.

### Optional qualified Media uploads

Set `MEDIA_LOCAL_PROFILE=mdi005-qualified-local` to enable the qualified local PDF and MP4
upload profile. This profile requires Linux with exactly Node.js `22.23.5` or `24.18.0` and
PostgreSQL 17 or later for `transaction_timeout`. The profile was qualified on PostgreSQL 18.4.
PDF validation uses the [packaged QPDF validator](scripts/qpdf/README.md) in the Linux amd64
container image.

- Set `MEDIA_LOCAL_SPOOL_DIR` to the canonical absolute path of a dedicated private tmpfs mount.
  Mount it at that exact path with `rw,noexec,nosuid,nodev` and a positive capacity of at most
  512 MiB. Start with an empty mount owned by the application UID and accessible only to that
  owner (mode `0700` is recommended).
- Set `MEDIA_LOCAL_S3_PORT` to the port of the qualified TLS S3 service on `127.0.0.1`
  (1–65535). The endpoint is HTTPS and the bucket is fixed to `mdi005-local`.
- Set `MEDIA_LOCAL_S3_CA_FILE` to the absolute path of a readable CA PEM file (1–65,536 bytes).
  Supply `MEDIA_LOCAL_S3_ACCESS_KEY_ID` and `MEDIA_LOCAL_S3_SECRET_ACCESS_KEY` through the
  runtime environment from your secret store.

The backend can start without the profile. New file uploads require the qualified spool,
validator and storage. Replaying an existing `READY` upload still validates the request body
through the spool and can complete without storage.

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
