# Poker Group

A small web app for Eric’s Monday nickel-dime poker night. It replaces a Punchbowl-style invite with a recurring Monday calendar, private RSVP links, and an organizer admin panel.

Invitation, reminder, game-day summary, auto-cancel, and announcement jobs run on a schedule in America/Phoenix when `RUN_JOBS=1`. Email is log-only unless `EMAIL_PROVIDER=resend` is set. SMS remains log-only.

## Features (phase 1)

- Organizer login (single admin, hashed password, session cookie)
- Player add / edit / delete, optional phone, private RSVP token per player
- Recurring Monday calendar: skip or restore a night, edit times
- U.S. federal holidays and major Jewish holidays are **computed** for any year (including weekend observance, and Jewish holidays that start at sundown the evening before). Holiday Mondays start as suggested skips and can be restored
- Private RSVP page (no sign-in): Yes / No, party size, optional message, visibility “Only the organizer” (default) or “Everyone in Poker Group”
- “Who’s playing” view shows public messages only
- Dashboard tallies for the next scheduled game. Guests count toward the minimum
- Max players (Settings, blank = no limit): when the game is full new Yeses are blocked, non-responders get a one-time "game is full" email, and people can join a waitlist that is emailed when a spot opens. The Sunday reminder is skipped for a full game
- Settings: group name (Poker Group), Friday 10:00 invites, Sunday 10:00 reminders to non-responders, auto-cancel on by default at 4:00 PM game day, minimum 5
- Special events (Events tab): one-off get-togethers such as a quarterly dinner, with their own tables, invite, Yes/No RSVP page, roster, automatic reminder (about 2 days before, or the day before the RSVP-by date if sooner), cancellation and change-notice emails. They can also be an "Extra poker night" on a non-Monday. They never touch the Monday game or its jobs
- [How the program works](docs/how-the-program-works.md): a technical overview of the design
- Announcements: choose coming / not coming / everyone, see a recipient count and preview, “send” is log-only

## How to run locally

You need Node.js 20 or later.

```bash
cd poker-group-app
cp .env.example .env   # optional; defaults work for local use
npm install
npm start
```

Then open [http://localhost:3000](http://localhost:3000).

The first start creates a SQLite database at `data/poker-group.db`, seeds sample `@example.com` players, and creates the organizer account.

**Organizer login** can be set through a one-time setup link at `/setup/<token>`. The first start creates a single-use token (48-hour expiry) and writes the path to `data/setup-link.txt` (gitignored; the token is stored hashed in `data/setup-token.json`). Open that page, choose your login email (default `eric@example.com`) and a password of at least 8 characters. After it is used, the link no longer works.

For purely local development, a generated password may also be written to `data/admin-credentials.txt` (gitignored). Do not share either file or any password in chat. If the credentials file already exists from a previous seed, the password is not rotated until you use the setup link.

```bash
npm test          # automated tests
npm run seed      # re-apply seed data (does not wipe existing players)
npm run remove-sample-players   # delete @example.com sample players only
```

## Configuration

See `.env.example`. The important variables:

| Variable | Purpose |
| --- | --- |
| `PORT` | Listen port (default `3000`) |
| `SQLITE_PATH` | Local SQLite file (default `./data/poker-group.db`) |
| `DATABASE_URL` | If set to a `postgres://` URL, the app uses Postgres instead (install optional `pg`) |
| `SESSION_SECRET` | Cookie signing secret — set a long random value before deploying |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Used only when creating the first admin |
| `BASE_URL` | Absolute origin used in RSVP links in invites and other email |
| `RUN_JOBS=1` | Start the in-process scheduler (America/Phoenix; idempotent per game) |
| `EMAIL_PROVIDER` | `log` (default, no mail is sent) or `resend` |
| `RESEND_API_KEY` | Resend API key (required when `EMAIL_PROVIDER=resend`) |
| `EMAIL_FROM` | From header, e.g. `Poker Group <rsvp@myfavoritehand.com>` |
| `EMAIL_REPLY_TO` | Optional reply-to address |
| `EMAIL_TEST_TO` | If set, all outgoing mail is sent only to this address, with `[TEST -> original]` in the subject |
| `TEST_MODE=1` | Show the TEST SITE banner/footer and prefill the login email. Off by default. |
| `SEED_SAMPLE_PLAYERS=0` | Skip inserting sample `@example.com` players on a first boot with an empty players table |

Times are always America/Phoenix (Arizona does not observe daylight saving).

See [BACKUPS.md](BACKUPS.md) for downloading a copy of the database, nightly server backups, and restore steps.

## Deploying later (Railway)

This is ready to deploy later; nothing has been purchased or signed up in this phase.

1. Create a Railway project and a Postgres plugin when you are ready.
2. Set `DATABASE_URL`, `SESSION_SECRET`, `BASE_URL`, `ADMIN_EMAIL`, and `ADMIN_PASSWORD`.
3. The start command is `npm start` (or the included `Procfile`).
4. Add a cron or keep `RUN_JOBS=1` for Friday 10 AM invites, Sunday 10 AM reminders, the Monday 9 AM game-day summary, and the 4 PM auto-cancel. Set `EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, and `EMAIL_FROM` to send real email. Start with `EMAIL_TEST_TO` pointed at your inbox, then remove it when you are ready to mail players.

Until then, keep using Punchbowl (paid through June 2027) and develop locally for free.

## Project layout

```
src/           Express app, database, services, routes, jobs
views/         EJS pages (admin + RSVP)
public/        CSS and a little RSVP/calendar JavaScript
tests/         Holiday math, services, and HTTP flow tests
data/          SQLite database and admin-credentials.txt (local)
screenshots/   Captured page shots from a local run
```

## Sample data

On a first boot with an empty players table (and `SEED_SAMPLE_PLAYERS` not set to `0`), the app seeds Eric (organizer), Mike, Dave, Tom, Joe, Sam, and Chris, all `@example.com`, plus a few RSVPs for the next Monday. Later starts never wipe existing players or invent new sample RSVPs.

To drop the sample players later (real players, games, settings, and the organizer login are left alone):

```bash
npm run remove-sample-players           # or add --dry-run to preview
```

You can also delete them one by one in Players. The TEST SITE banner is hidden unless `TEST_MODE=1` is set.

## Hosting on Render (test site)

The test site runs on Render's free plan with a free Render Postgres database
(the web service disk is temporary, so all data lives in Postgres).

- Build: `npm ci --omit=dev` · Start: `npm start` · Health check: `/health`
- Environment (set in the Render dashboard, never in the repo): `DATABASE_URL`,
  `SESSION_SECRET`, `SETUP_TOKEN`, `BASE_URL`, `NODE_ENV=production`, `RUN_JOBS=0`,
  `TZ=America/Phoenix`
- On first boot with an empty database the app seeds sample `@example.com` players and
  next-Monday RSVPs. No organizer password is generated; instead `/setup/<SETUP_TOKEN>`
  works once (7-day expiry) so the organizer can choose a password.
- Free-tier notes: the service sleeps after ~15 minutes idle and takes up to a minute to
  wake; free Postgres databases expire after 30 days.

Run the test suite against Postgres with `TEST_DATABASE_URL=postgres://... npm test`
(the target database's tables are wiped).
