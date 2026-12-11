# Research Resource Manager API

The API uses Node.js, Express, Sequelize, and PostgreSQL. Resource endpoints
follow `docs/openapi.yaml`; the database schema is in
`docs/research_resource_manager.sql`.

## Setup

1. Create the target PostgreSQL database, then apply the schema from the
   repository root. For a new local database, run these from PowerShell with a
   PostgreSQL administrator account:

   ```powershell
   createdb -U your_db_user research_resource_manager
   psql -U your_db_user -d research_resource_manager -f .\docs\research_resource_manager.sql
   ```

   You can also create the database and execute the SQL file using pgAdmin or
   DBeaver.    This schema is the initial database setup; the API does not run
   `sequelize.sync()` or create tables at startup. For an existing database,
   apply `docs/email-notification-migration.sql` once instead of recreating the
   schema:

   ```powershell
   psql -U your_db_user -d research_resource_manager -f .\docs\email-notification-migration.sql
   ```

2. In PowerShell, change to this directory and run
   `Copy-Item .env.example .env`. Edit `DATABASE_URL` with your PostgreSQL
   username and password, URL-encoding special characters in the password.
   Set `JWT_SECRET` to a random value of at least 32 characters. Keep `.env`
   local; never commit credentials. For local development, leave
   `EMAIL_DELIVERY_MODE=console`; verification links will be printed in the
   backend terminal instead of sent. To send real email through Gmail, enable
   2-Step Verification on the Google account, create an
   [App Password](https://myaccount.google.com/apppasswords), set
   `EMAIL_DELIVERY_MODE=smtp`, `SMTP_USER` to the Gmail address, and
   `SMTP_APP_PASSWORD` to the App Password. `EMAIL_FROM` is optional and
   defaults to the Research Resource Manager name and that Gmail address.
   Alternatively, set `EMAIL_DELIVERY_MODE=resend`, configure a Resend API key
   and a sender address on a domain verified with Resend. Set `FRONTEND_ORIGIN`
   to the URL users will open from the verification email.
3. Install dependencies with `npm.cmd ci`.
4. Create the initial administrator account. In PowerShell, set the values for
   the current process and run the script:

   ```powershell
   $env:ADMIN_EMAIL = 'manager@example.edu'
   $env:ADMIN_NAME = 'Resource Manager'
   $env:ADMIN_PASSWORD = 'replace-with-a-long-password'
   node src/scripts/createAdministrator.js
   ```

   Use a unique email address and a password of at least 12 characters. The
   existing `create:manager` command remains available for manager accounts.

5. Start the API with `npm.cmd run dev`. It listens on port 3001 by default.
   `/api/health` confirms that Express is running; successful startup also
   confirms that Sequelize can connect to PostgreSQL.

The Vite frontend defaults to `http://localhost:3001/api` and port 8443.
Open it as `http://localhost:8443` (not `127.0.0.1`) so the browser sends the
HttpOnly, SameSite=Strict session cookie to the API. Set `VITE_API_BASE_URL`
when the API is hosted elsewhere. Set `FRONTEND_ORIGIN` to the exact frontend
origin. The API accepts browser write requests only from that origin.

Login allows 10 failed attempts per IP per 15 minutes; successful attempts do
not count and rate-limit events are logged. The default limiter store is
in-memory and resets on process restart; configure a shared store if deploying
multiple API instances.

## Authentication and roles

- `POST /api/auth/register` creates a regular `user` account. It accepts
  `fullName`, `email`, and a 12–72 character `password`; registration cannot
  select a role. It returns `201` with `{ "user": { ... } }` and the sanitized
  account profile.
- `POST /api/auth/login` accepts `email` and `password`, then sets the
  HttpOnly `rrm.accessToken` cookie. It returns `{ "user": { ... } }`.
- `GET /api/auth/me` returns the authenticated user's sanitized profile.
- `POST /api/auth/logout` clears the session cookie.
- `GET /api/users` lists accounts with `page` and `pageSize` pagination.
- `PATCH /api/users/:userId` accepts `role` and/or `isActive` to change access.
  Listing accounts and changing roles or account status require the
  `administrator` role. Role values are `user`, `manager`, and `administrator`.

All API errors use `{ "code": "...", "message": "..." }`; validation errors
also include `details`. Password hashes are never included in responses.
Registration is limited to 10 unsuccessful attempts per IP per 15 minutes.
JWT session tokens use the `JWT_SECRET` and `JWT_EXPIRES_IN` environment
variables. Existing role-based resource permissions are enforced server-side.
New accounts can use the application immediately, but email notifications are
queued only for confirmed addresses. Confirmation links expire after 24 hours;
authenticated users can request a new link. Mail delivery uses a PostgreSQL
outbox with retries, and message payloads are encrypted using a key derived
from `JWT_SECRET`. Keep that secret stable while the outbox contains pending
messages. Existing accounts are migrated as unconfirmed; users can continue
using the application and request confirmation from the in-app notice.

## Endpoints

- `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`,
  `POST /api/auth/verify-email`, `POST /api/auth/email-verification/resend`,
  and `POST /api/auth/logout`
- `GET /api/users` and `PATCH /api/users/:userId` (administrator only)
- `GET /api/resources`, `GET /api/resources/archived`, and
  `GET /api/resources/:resourceId`
- `POST /api/resources`, `PUT /api/resources/:resourceId`, and
  `DELETE /api/resources/:resourceId` (manager/administrator only)
- `POST /api/resources/:resourceId/restore` (manager/administrator only)
- `GET /api/waitlist?resourceId=...&status=...`, `POST /api/waitlist`,
  `PUT /api/waitlist/:entryId`, and `DELETE /api/waitlist/:entryId` (user only)

DELETE archives a resource (`is_active = false`) rather than physically
deleting it. Active and upcoming reservations prevent archiving. Archived
resources remain in PostgreSQL for historical references but are excluded from
catalog results. Session cookies are HttpOnly and validated against the
current database account on each authenticated request, so role changes and
account deactivation take effect immediately.

Waitlist positions are calculated per resource from creation time and entry ID;
only waiting entries have a position. Users can update or withdraw their
waiting/notified preferences. A slot-available notification is sent only when
the entire requested interval is free of active reservations and maintenance.

Pending reservations that reach their start time without manager approval are
marked `expired`. The API processes these transitions at startup and once per
minute; expired reservations are physically deleted 24 hours after their
scheduled start time. Notifications remain available, with their reservation
reference cleared by the database.

Run API tests with `npm.cmd test`.
