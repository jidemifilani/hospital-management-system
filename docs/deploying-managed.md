# Deploying to managed services

For whoever puts this live. The alternative — one server running
`docker compose` — is in the README; this is the split-vendor route.

| Piece | Where | Why there |
|---|---|---|
| Web app | Vercel | It is a Next.js app; this is the one obvious fit. |
| API | Render (Docker, always-on) | The scheduled jobs and the messaging socket need a long-running process. Functions cannot host either. |
| Postgres | Neon | Branching and point-in-time restore. |
| Redis | Upstash | Rate-limit counters, the job queue, and carrying message notices between API instances. |
| Documents | Cloudflare R2 or AWS S3 | A container filesystem does not survive a deploy. |
| Nightly dump | Render cron → the same bucket | The sidecar in `docker-compose.yml` has nowhere to run here. |

`render.yaml` describes the API and the backup job. Everything marked
`sync: false` there is set in the Render dashboard and never in the repository,
which is public.

---

## Before anything else: three keys

Generate them once, and put them in a password manager **before** pasting them
into a dashboard. Losing `FIELD_ENCRYPTION_KEY` makes every encrypted patient
column unreadable, in the backups as well as in the database.

```bash
openssl rand -hex 32      # FIELD_ENCRYPTION_KEY
openssl rand -hex 32      # BACKUP_ENCRYPTION_KEY  (a different one)
openssl rand -base64 32   # NEXTAUTH_SECRET
openssl rand -hex 32      # JWT_ACCESS_SECRET
```

`BACKUP_ENCRYPTION_KEY` is deliberately not the field key: restoring a backup
should not require handing over the key to the live patient columns.

---

## 1. Neon

Create the project, then copy **both** connection strings from the dashboard:

```
DATABASE_URL   …-pooler.…neon.tech/caresync   ← pooled, for the API
DIRECT_URL     …            .neon.tech/caresync   ← direct, for migrations
```

Both are required and they are not interchangeable. The pooled endpoint runs
pgbouncer in transaction mode, which keeps no session state, and
`prisma migrate deploy` needs an advisory lock — pointed at the pooler it
hangs or fails part-way through a deploy. The datasource in `schema.prisma`
already declares `directUrl`, so the only job here is to set both.

Neon's history retention is the first line of defence for the data. Set it to
the longest your plan allows.

## 2. Upstash

Create a Redis database and copy the `rediss://` URL into `REDIS_URL`. TLS is
handled automatically — ioredis reads the scheme.

If Redis is ever unreachable the API keeps serving: rate-limit counters fall
back to per-instance memory and log once every 30 seconds. **That log line is
worth an alert**, because while it is appearing the login limit is weaker than
it looks.

Messaging uses Redis publish/subscribe to tell every API instance that a
conversation changed. Without it messages are still stored and still arrive,
but somebody connected to another instance sees them up to half a minute late.
That logs `Messaging cannot reach Redis`, also once every 30 seconds.

## 3. The document bucket

Create a **private** bucket. Downloads are streamed back through the API so
every one is permission-checked and audited; a public bucket hands out patient
documents to anyone holding a URL.

```
STORAGE_DRIVER=s3
AWS_S3_BUCKET=caresync-documents
AWS_REGION=auto                     # R2 uses "auto"
AWS_ACCESS_KEY_ID=…
AWS_SECRET_ACCESS_KEY=…
AWS_S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com   # empty for AWS
```

`STORAGE_DRIVER=s3` with any of these missing **refuses to start**. That is on
purpose: falling back to local disk on a host that replaces its filesystem
would lose every document, and nothing would say so until someone went looking
for a discharge summary.

## 4. Render — the API

Point Render at the repository and let it read `render.yaml`, then fill in the
`sync: false` values. Three to get right:

- `WEB_URL` — the public address of the web app. Left wrong, Paystack returns a
  patient to `localhost` after they have paid.
- `CORS_ORIGINS` — the same address. Left wrong, the browser is refused by the
  API and the console fills with CORS errors that look like an outage.
- `PAYSTACK_SECRET_KEY` — and, in the Paystack dashboard, the webhook URL:
  `https://<API address>/api/v1/billing/webhooks/paystack`. Paystack reports each
  payment there. Without it, an invoice paid online stays unpaid.

The service binds whatever port Render injects as `PORT`. Health checks hit
`/api/v1/health`, which reports database latency as well as liveness.

`TRUST_PROXY_HOPS` is set to `1` in `render.yaml`: the number of proxies in
front of the API. Rate limits and the audit trail record the caller's address,
and this decides which address that is. Too low, and everybody shares the
proxy's address and so one rate limit. Too high, and the API believes whatever
a caller writes in `X-Forwarded-For`, which is how a login limit gets walked
round. Check it after the first deploy (see *Verifying it*).

Leave `PRIMARY_ORG_SLUG` empty until there is more than one hospital. It names
the one whose public website and pharmacy catalogue the site shows.

The messaging socket is served by the API itself, under
`/api/v1/realtime`. Render's web services carry WebSockets with no setting to
change.

Migrations run in `preDeployCommand`, before the new version takes traffic, and
a failing migration stops the deploy rather than leaving a half-migrated
database serving requests.

## 5. Vercel — the web app

Root directory `apps/web`. Set, **as build-time environment variables**:

```
NEXT_PUBLIC_API_URL=https://caresync-api.onrender.com   (or your API domain)
NEXTAUTH_URL=https://hms.example.ng
NEXTAUTH_SECRET=…
```

`NEXT_PUBLIC_API_URL` is compiled into the browser bundle, not read when the
server starts. Supplying it only at runtime leaves every browser calling
whatever was baked in. `next.config.mjs` refuses a production build without
it, so this fails loudly rather than shipping an app that works nowhere but
the build machine.

Changing it later means **rebuilding**, not restarting.

Leave the install command at its default. The shared `@hms/*` packages are
built by the repository's root `prepare` script, which runs when dependencies
are installed from the repository root, where the lockfile is. If the build
log says `Cannot find module '@hms/config'`, the install ran somewhere else:
set the install command to `cd ../.. && npm ci`.

## 6. DNS and the order of it

Point the web domain at Vercel and, if you want one, the API domain at Render.
Then go back and correct `WEB_URL`, `CORS_ORIGINS`, `NEXTAUTH_URL` and
`NEXT_PUBLIC_API_URL` to the real names, and **redeploy the web app** so the
new API address is compiled in.

## 7. The first hospital and its first administrator

Do **not** seed. The seed creates accounts whose passwords are public, in
`apps/api/prisma/seed.ts`, and it refuses to run when `NODE_ENV=production` for
that reason.

Instead, once the first deploy is live, open a **Shell** on the API service in
the Render dashboard and run:

```bash
BOOTSTRAP_HOSPITAL_NAME="St. Mary's Hospital" \
BOOTSTRAP_ADMIN_EMAIL="you@hospital.ng" \
BOOTSTRAP_ADMIN_FIRST_NAME="Ada" \
BOOTSTRAP_ADMIN_LAST_NAME="Obi" \
node dist/cli/bootstrap.js
```

It creates the hospital, an Administration department, the chart of accounts,
and a super admin who can sign in at once. It makes up a password and prints
it **once**; nothing else stores it. To choose one yourself instead, add
`BOOTSTRAP_ADMIN_PASSWORD` (12 characters at least), but then it sits in the
shell's history.

It works exactly once. Against a database that already has a hospital in it,
it refuses and changes nothing, so running it by mistake later is harmless.
Put the variables on the command line as above, not in the service's
environment, where they would outlive their use.

Then sign in, and from the menu under your name choose **Change password**.
After that, create the real staff, service price list and payer contracts
through the admin screens.

**More than one hospital?** Sign in as that first super admin, open
**Hospital Group**, set the group up and open the other hospitals as branches
from there. Each branch keeps its own patients, staff and books; somebody who
works in two is added to the second rather than given a second account.

---

## Verifying it

In this order, because each one tells you something different:

1. `GET /api/v1/health` returns `status: ok` with a database latency.
2. Open `GET /api/v1/health/whoami` in a browser. It answers with the address
   the API thinks you have, and it should be your own public address. If it is
   an address of Render's, raise `TRUST_PROXY_HOPS` by one. Then send it a
   made-up `X-Forwarded-For` header (`curl -H "X-Forwarded-For: 1.2.3.4" …`):
   if the answer changes to `1.2.3.4`, it is one too high, and lower it.
3. Sign in on the web app. A failure here with a 401 and no error usually
   means `NEXTAUTH_URL` does not match the address in the browser.
4. Sign in as two different people in two browsers and send a message from one
   to the other. It should appear within a second without a reload. If it
   only appears after half a minute, the socket is not getting through: look
   for `/api/v1/realtime` in the browser's network tab, and check
   `CORS_ORIGINS`.
5. Upload a document, then **redeploy the API and download it again**. This is
   the one test that proves `STORAGE_DRIVER=s3` is really in effect; with local
   disk it will have vanished.
6. Pay an invoice with a Paystack test key. Confirm the callback lands back on
   your own domain, and that the invoice then shows as paid.
7. Trigger a scheduled report and confirm it arrives.
8. Run the backup job by hand from the Render dashboard. Check the object
   appears in the bucket, and that the job **fails** if the bucket name is
   wrong — a backup that reports success while uploading nothing is worse than
   no backup.
9. Restore that dump into a scratch Neon branch with `npm run backup:verify`.
   A backup nobody has restored is a file, not a backup. In the restored
   copy, this should answer 117 or more; it is the rules that keep each
   hospital's rows to itself, and a restore that lost them would look fine:

   ```sql
   SELECT count(*) FROM pg_trigger
   WHERE tgname LIKE 'tenant_guard_%' AND tgparentid = 0 AND tgenabled = 'O';
   ```

## Things worth knowing

**Scheduled jobs are safe to run on more than one instance.** Every `@Cron`
claims its period in `scheduled_job_runs` before doing anything, and the
unique constraint means the second instance skips. This matters on a managed
host even at one instance, because a zero-downtime deploy runs the old and new
copies together for about a minute — long enough for a 07:00 digest to go out
twice. `render.yaml` still pins one instance, for Postgres connection limits
rather than correctness.

**One deployment can hold several hospitals, and keeps them apart three
times over.** Every query a request makes is confined to the hospital it is
signed in to; a row cannot be attached to another hospital's parent; and
triggers in the database refuse any row that refers to another hospital's
data, or moves from one to another, whatever wrote it. `npm run test:int` in
`apps/api` checks all of it against a real database. It creates and removes
two test hospitals, so run it against a scratch database, **never** against
production.

**A new table needs its trigger.** `npm run tenancy:sql` in `apps/api`
prints the SQL for any table the migrations do not yet cover; put it in the
migration that adds the table. CI fails until it is there.

**Retention of the remote backups is a bucket lifecycle rule**, not something
this code does. Deleting old backups is exactly the permission a compromised
backup job should not hold.

**The `backup`, `proxy` and `migrate` services in `docker-compose.yml` are not
used on this route.** Compose stays as it is for the single-server option and
for local work.

## The API on Vercel instead of Render

Possible, and how the first deployment was done: two Vercel projects on this
repository, `apps/web` and `apps/api` (`apps/api/vercel.json` holds the
install, build and schedule settings). What changes:

- **Scheduled jobs** run from Vercel Cron, not timers. Set `JOB_SCHEDULER=http`
  and a `CRON_SECRET` of at least 32 characters; Vercel calls
  `/api/v1/cron/<job>` with it. `scheduled-jobs.spec.ts` fails if
  `vercel.json` misses a job or has its time wrong. Vercel runs them on
  production deployments only, in UTC.
- **Messages arrive by polling** (every 30–60 s) rather than instantly:
  functions cannot hold the socket open.
- **Documents go to a private Vercel Blob store**, because the function's disk
  keeps nothing; until one is connected, uploads are refused with a message.
  From a folder linked to the API project, run
  `vercel blob create-store <name> --access private --region lhr1 --yes --environment production`.
  That adds `BLOB_READ_WRITE_TOKEN`. Then set `STORAGE_DRIVER=vercel-blob` and
  redeploy. The store must be private: then only the API, which holds the
  token, can read a document, through its permission-checked and audited
  download endpoint.
- **Uploads are capped at 4MB on Vercel**, not 25MB: Vercel refuses any
  request over 4.5MB before the API sees it. The documents page reads the
  limit from the API, so it warns before sending.
- **Turn Vercel Authentication off on the API project.** The browser and the
  web server call it directly; the API checks its own tokens. For the web
  project, Vercel's default protection covers only the per-deployment
  addresses: the production address (`<project>.vercel.app`) is public. Check
  it with a request that carries no cookies before relying on it.
- `TRUST_PROXY_HOPS=1`. Vercel replaces `X-Forwarded-For` with the caller's
  address, so one hop is right; check with `/api/v1/health/whoami`.
- Neon through the Vercel Marketplace: use its `POSTGRES_PRISMA_URL` as
  `DATABASE_URL` and `DATABASE_URL_UNPOOLED` as `DIRECT_URL`. Run
  `prisma migrate deploy` and the first-run setup from a machine, with the
  production `FIELD_ENCRYPTION_KEY` in the environment.

Moving the API to Render later needs no code change: unset `JOB_SCHEDULER`,
point `NEXT_PUBLIC_API_URL` at Render and rebuild the web app. Documents can
stay where they are: copy `BLOB_READ_WRITE_TOKEN` across and keep
`STORAGE_DRIVER=vercel-blob`. Off Vercel, the 25MB upload limit applies again.

