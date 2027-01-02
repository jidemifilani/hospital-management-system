# CareSync HMS

[![CI](https://github.com/jidemifilani/hospital-management-system/actions/workflows/ci.yml/badge.svg)](https://github.com/jidemifilani/hospital-management-system/actions/workflows/ci.yml)

A hospital management system for one hospital or a group of branches. It covers the front desk, wards, lab, radiology, pharmacy, billing, HMO claims, accounting and payroll. Staff work in a web console, patients have their own portal, and there is a public website.

Built by [Olajide Filani](https://portfolio.irisservice.com.ng) with TypeScript, NestJS, Next.js and PostgreSQL.

- **API:** 514 REST endpoints in 68 feature modules
- **Database:** 125 tables and 32 migrations
- **Access control:** 12 staff roles and 115 permissions
- **Tests:** 604 unit, 260 integration and 89 browser tests
- **On every push:** GitHub Actions runs the type checks, lint and all the tests, builds the Docker images, and restores a fresh backup to prove it works

Counted from the code in January 2027.

## What it does

| Area | What is built |
|---|---|
| Front desk | Patient registration with duplicate checks, appointments that block double-booking, outpatient queue, triage, referrals, visitors |
| Clinical care | Vitals, notes, diagnoses, prescriptions with allergy warnings, medication rounds, care plans, ward rounds, shift handover, theatre, consent, rehabilitation, discharge, follow-up recalls |
| Wards | Admissions, beds, nightly bed charges, diet orders, blood bank, mortuary |
| Lab and radiology | Orders, results, and a warning when the same lab test was ordered in the last day |
| Pharmacy and stock | Dispensing, batch and expiry tracking, reorder rules, supplier quotes, purchase orders matched to deliveries and invoices, in-house production, point of sale |
| Money | Invoices, online payment through Paystack, HMO contracts, claims and statements, double-entry accounts, bank reconciliation, several currencies, tax, budgets, asset depreciation |
| People | Staff records, roster, attendance, leave, payroll, appraisals, training |
| Operations | Equipment and maintenance, ambulances, incidents, helpdesk, feedback, documents, staff messaging, scheduled reports, a custom report builder |
| Hospital groups | Several branches in one system, combined financial statements, and a ledger for dealings between branches |
| Patient portal | Appointments, results, prescriptions, bills and an online pharmacy |

## If you're reviewing the code

These are good places to start:

- [`common/tenancy`](apps/api/src/common/tenancy): keeps each hospital's records separate, in the queries and again with database triggers
- [`clinical-safety.service.ts`](apps/api/src/clinical-safety/clinical-safety.service.ts): allergy and duplicate-medicine checks before a prescription is saved
- [`consolidation.service.ts`](apps/api/src/group/consolidation.service.ts): combined accounts for a group of branches
- [`field-cipher.ts`](apps/api/src/common/crypto/field-cipher.ts): encryption of patient data
- [`ci.yml`](.github/workflows/ci.yml): the full test pipeline

## Tech stack

- **API:** NestJS 10, Prisma 5, PostgreSQL 16, Redis 7 and Socket.IO
- **Web:** Next.js 14, React 18, Tailwind CSS, Radix UI, TanStack Query and NextAuth
- **Payments and messages:** Paystack, Termii SMS and email over SMTP
- **File storage:** local disk, any S3-compatible bucket, or Vercel Blob
- **Tooling:** Turborepo, Jest, Playwright, Docker and GitHub Actions

```
apps/
  api/        NestJS API, database schema and migrations
  web/        Staff console, patient portal and public website
packages/
  config/     Roles, permissions and shared settings
  types/      Shared TypeScript types
  utils/      Shared helper functions
e2e/          Browser tests
scripts/      Encrypted backup and restore
docs/         Guides for deployment, encryption, backups and auditing
```

## Run it on your computer

You need Node.js 20 or newer, npm 10 or newer, and Docker with Compose v2.

### 1. Get the code

```bash
git clone https://github.com/jidemifilani/hospital-management-system.git
cd hospital-management-system
npm ci
```

### 2. Add your settings

```bash
cp .env.example .env
```

Change these values in `.env`:

| Setting | Value |
|---|---|
| `DATABASE_URL` and `DIRECT_URL` | `postgresql://caresync:caresync_secret@localhost:5432/caresync` |
| `REDIS_URL` | `redis://:redis_secret@localhost:6379` |
| `FIELD_ENCRYPTION_KEY` | The output of `openssl rand -hex 32`. The API won't start without it. |
| `JWT_ACCESS_SECRET` | The output of `openssl rand -hex 32`, run again |
| `NEXTAUTH_SECRET` | The output of `openssl rand -base64 32` |

Prisma and Next.js each read settings from their own folder, so copy the file to both. Do this again whenever you change it.

```bash
cp .env apps/api/.env
cp .env apps/web/.env.local
```

### 3. Start PostgreSQL and Redis

```bash
docker compose up -d postgres redis
```

### 4. Create the tables and add demo data

```bash
cd apps/api
npx prisma migrate deploy
npx prisma generate
npx prisma db seed
cd ../..
```

The last step prints two demo sign-ins, an administrator and a doctor. They are public, so never add this demo data to a database that holds real records.

### 5. Start the app

```bash
npm run dev
```

| Page | Address |
|---|---|
| Public website | http://localhost:3000 |
| Staff sign-in | http://localhost:3000/auth/login |
| Patient portal | http://localhost:3000/portal |
| API base address | http://localhost:4000/api/v1 |
| API reference (development only) | http://localhost:4000/api/docs |

## Run the tests

```bash
npm test                          # unit tests
npm run lint
npm run test:int -w @hms/api      # separation between hospitals; needs step 4
npx playwright install chromium   # only needed once
npm run e2e                       # browser tests; the app must be running
```

Before the browser tests, set `LOGIN_RATE_LIMIT=1000` in `.env`, copy the file again as in step 2, and restart the app. The tests sign in many times with one account and would otherwise be locked out.

## Security and privacy

- **Access:** staff and patient routes refuse anyone who isn't signed in, and nearly every staff route also checks a named permission. The only open routes are sign-in and sign-out, health checks, website content, the pharmacy's catalogue, and the two addresses Paystack uses.
- **Sign-in:** passwords are hashed with bcrypt (12 rounds), staff can turn on two-factor codes, and repeated attempts are limited per account. Access tokens last 15 minutes and refresh tokens last 7 days.
- **Patient data:** ID and insurance numbers, addresses, allergies, next of kin and clinical notes are encrypted with AES-256-GCM. Names, phone numbers and email addresses are not, because search depends on them.
- **Separate hospitals:** each request sees only the hospital the person is signed in to, and database triggers reject links between hospitals.
- **Audit trail:** every change is recorded and kept for seven years, and no API route can edit or delete an entry.
- **Payments:** a payment notice from Paystack counts only if its signature is valid, and the same notice is recorded only once.
- **Backups:** backups are encrypted with a different key from the patient data.

## Deploy it

**On managed services** (Vercel, Render, Neon, Upstash and S3-compatible storage), follow [docs/deploying-managed.md](docs/deploying-managed.md).

**On one server with Docker Compose**, follow these steps.

### 1. Generate the keys and passwords

Put each one in `.env`:

```bash
openssl rand -hex 32      # FIELD_ENCRYPTION_KEY
openssl rand -hex 32      # BACKUP_ENCRYPTION_KEY (a different one)
openssl rand -hex 32      # JWT_ACCESS_SECRET
openssl rand -base64 32   # NEXTAUTH_SECRET
openssl rand -hex 24      # POSTGRES_PASSWORD
openssl rand -hex 24      # REDIS_PASSWORD
```

- **Keep a copy of the keys somewhere other than the server.** If you lose `FIELD_ENCRYPTION_KEY`, every encrypted patient record becomes unreadable, including in the backups.
- **Don't skip the two passwords.** The defaults are public, and the Compose file opens the PostgreSQL and Redis ports.

### 2. Set the public addresses before you build

`NEXT_PUBLIC_API_URL` is built into the browser code, so changing it later means building again.

```
DOMAIN=hms.example.ng
NEXT_PUBLIC_API_URL=https://hms.example.ng
NEXTAUTH_URL=https://hms.example.ng
WEB_URL=https://hms.example.ng
CORS_ORIGINS=https://hms.example.ng
```

### 3. Start everything with HTTPS

Point the domain at the server first, and open ports 80 and 443.

```bash
docker compose --profile tls up -d --build
```

Caddy gets and renews the HTTPS certificate. The database migrations run first and the API waits for them. An encrypted backup runs every day at `BACKUP_HOUR`.

Set `TRUST_PROXY_HOPS=1` once port 4000 can't be reached from outside, then check the result at `/api/v1/health/whoami`.

### 4. Create the first hospital

Don't use the demo data here. The seed script refuses to run in production, because its passwords are public.

```bash
docker compose exec \
  -e BOOTSTRAP_HOSPITAL_NAME="St. Mary's Hospital" \
  -e BOOTSTRAP_ADMIN_EMAIL="you@hospital.ng" \
  -e BOOTSTRAP_ADMIN_FIRST_NAME="Ada" \
  -e BOOTSTRAP_ADMIN_LAST_NAME="Obi" \
  api node dist/cli/bootstrap.js
```

It prints the administrator's password once, and refuses to run if the database already has a hospital.

### 5. Connect Paystack

Skip this if you don't take payments online. Put your secret key in `.env` as `PAYSTACK_SECRET_KEY` and run the command in step 3 again. Then add this webhook address in your Paystack dashboard:

```
https://hms.example.ng/api/v1/billing/webhooks/paystack
```

Paystack reports each payment there. Without it, an invoice paid online stays unpaid.

### 6. Encrypt the disk

Before you store real patient records, encrypt the server's disk as well. [docs/encryption-at-rest.md](docs/encryption-at-rest.md) explains why.

## Guides

- [Deploying to managed services](docs/deploying-managed.md)
- [Encryption at rest](docs/encryption-at-rest.md)
- [Backup and restore](docs/backup-and-restore.md)
- [Audit retention](docs/audit-retention.md)

## Not built yet

- Video calls: an appointment can be marked as telemedicine, but there is no call screen
- A DICOM viewer: scan files can be stored and downloaded, but not opened in the browser
- A direct link to lab analysers (HL7)
- A controlled-drugs register
- Payment providers other than Paystack
