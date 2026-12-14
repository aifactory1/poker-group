# How the Poker Group app works

A technical overview for someone curious about what's under the hood. It describes the
design, not any particular server or account, so it leaves out hostnames, addresses,
credentials and configuration values.

## 1. What it does

The app runs one recurring game: a nickel-dime poker night every Monday, 7:30–10 PM
Arizona time. It also handles occasional one-off get-togethers, called **special events**
(for example a quarterly dinner).

- Players get an email invite with one-tap **Yes / No** links. The link opens a
  private RSVP page, and nobody has to sign in.
- The organizer signs in to a dashboard to see who's coming, change an RSVP, resend an
  invite, cancel a night, send announcements and manage players.
- Scheduled jobs send the weekly invite, the reminder, a game-day summary and, when too few
  people are coming, an automatic cancellation.

## 2. The stack

| Piece | Choice | Why |
|---|---|---|
| Runtime | Node.js 22 | Built-in SQLite driver (`node:sqlite`), so there are no native modules to compile |
| Web framework | Express 5 | Small, well known, and it handles async errors |
| Templates | EJS | Plain HTML with a little embedded JavaScript, rendered on the server |
| Database | SQLite file (Postgres is also supported through a small adapter) | One file, no separate database server, easy to back up |
| Email | Resend (HTTP API), or "log only" in development | Reliable delivery, with SPF/DKIM set up on the sending domain |
| Front end | A little plain JavaScript and one CSS file | No build step. Pages work without JavaScript and get nicer with it |

Everything is rendered on the server. There's no single-page-app framework.

## 3. How the code is laid out

```
src/
  index.js            starts the server and the scheduler
  app.js              builds the Express app: sessions, flash messages, routes
  config.js           reads settings from environment variables
  db.js               database access (SQLite, or Postgres) and the base schema
  migrate.js          adds new tables and columns on startup, safely and repeatedly
  services.js         the business logic for the Monday game, players, RSVPs, announcements
  events.js           the business logic for special events (kept separate on purpose)
  jobs.js             the every-minute scheduler that runs the timed jobs
  notify.js           sends email (Resend or log-only) and writes a log of every send
  email-templates.js  builds the subject, text and HTML for each kind of email
  dates.js            date and time helpers, all in America/Phoenix
  holidays.js         computes U.S. and Jewish holidays so holiday Mondays can be skipped
  auth.js             organizer login, sessions, CSRF protection, owner vs temporary organizer
  routes/
    auth.js           login, logout, first-time setup
    admin.js          dashboard, players, calendar, announcements, settings
    rsvp.js           player-facing RSVP pages (game and special events)
    events.js         organizer pages for special events
views/                EJS templates for each page, plus shared partials (header, footer)
public/               styles.css and app.js
tests/                node:test suites
```

The usual flow is: a route reads the request, calls a function in `services.js` or
`events.js`, and renders a view or redirects with a short flash message ("Invite sent to
Mike."). The business logic never deals with HTTP, which makes it easy to test directly.

## 4. Data model

The main tables:

- **players**: name, email, optional phone, active flag, and a long random `rsvp_token`.
  That token is the player's personal key for the RSVP links.
- **game_nights**: one row per Monday (`game_date`, start and end time, status of
  scheduled, skipped or cancelled, host).
- **rsvps**: one row per player per game night (status, party size, message, and whether
  the message is private to the organizer or shared with the group).
- **hosts**: places the game can be held, with address and phone. One can be the default.
- **settings**: one row with the schedule (invite day and time, reminder day and time,
  auto-cancel cutoff, minimum number of players).
- **announcements** and **scheduled_announcements**: messages sent now or later.
- **job_runs**: a record of which scheduled job has already run for which game, so a restart
  can't send the Friday invite twice.
- **job_logs**: a history of emails and jobs, shown in Settings.
- **admin_users**, **sessions**, **setup_tokens**, **temp_organizer_grants**: organizer
  accounts, login sessions, one-time setup links, and temporary organizers.

Special events have their own tables so they can't interfere with the Monday game:

- **events**: title, date, start time, venue, notes, RSVP-by date, status, a
  `reminder_sent_at` flag, and an `event_type` (`event`, or `poker` for an extra poker night).
- **event_rsvps**: one row per player per event.
- **event_invites**: which players have actually been **emailed** an invite.
- **event_invitees**: which players are **on the invite list** for an event. The organizer
  picks this list with a checklist when creating or editing the event.

The list and the sent log are separate on purpose. Someone can be on the list before the
invite goes out, and someone taken off the list after being emailed is remembered as having
been emailed.

### Schema changes

On every startup the app creates any missing tables and adds any missing columns
(`migrate.js` checks first, so running it twice is harmless). For example, the invitee
selection added a new `event_invitees` table (and the player cap added `settings.max_players`, `game_waitlist` and `game_full_notices`) and an `events.invitees_customized` flag.
Events created before that feature have the flag at 0, which means "everyone", so they keep
behaving exactly as they did.

## 5. How a player RSVPs

1. The invite email has two buttons: Yes and No. Each is a link like
   `/rsvp/<player token>?choice=yes`.
2. Opening it saves that answer right away and redirects to the RSVP page, so the choice
   isn't saved twice if the page is refreshed.
3. On the page the player can change their answer, set a party size (for Yes), and leave a
   message. They choose whether the message is **only for the organizer** (the default) or
   **visible to everyone**.
4. The page saves in the background with JavaScript when available, and falls back to a
   normal form submit without it.

### Player cap, "game is full" and the waitlist (Monday game)

- **Max players** (Settings) caps the headcount: Yes players plus their guests, the same
  count auto-cancel uses. Blank or 0 means no limit (the default). The dashboard shows
  "X of Y spots filled" when a cap is set.
- **Checked inside the save.** `saveRsvp` runs one save at a time (an in-process lock) and
  re-checks the headcount after writing, so two simultaneous Yes taps can't overfill the game.
  A blocked save returns HTTP 409; the page shows "This week's game is full" and a **Put me on
  the waitlist** button. No is always allowed. Lowering the cap never removes anyone: existing
  Yeses stay, only new Yeses and extra guests are blocked.
- **Game-full email:** when a save makes the headcount reach the cap, `syncGameCapacity` emails
  the players who haven't answered (once per game, claimed in `job_runs` as `game_full`; each
  recipient is recorded in `game_full_notices`). The Sunday reminder is skipped entirely for a
  full game, and skips anyone who got that email or is on the waitlist.
- **Waitlist** (`game_waitlist`, in the order people joined): when a Yes becomes a No, guests
  drop, or the cap is raised, everyone waiting who hasn't been told yet gets "A spot opened —
  first to click gets it" with a link to their RSVP page. They are told once per opening;
  when the game fills up again that resets. Answering No, or getting the spot, takes someone
  off the list.
- **Organizer override** on the dashboard can still set someone to Yes past the cap, after a
  confirm that says it's over the max.
- **No Maybe.** The option is gone. Old Maybe rows are left in the database and read as "no
  response" (`tallyForGame` and `getRsvp`), so those players are still reminded.

Because the link is personal, the app knows who is answering without a password. Rotating a
player's token, from the Players page, makes old links stop working.

**Who's playing** is a separate page listing everyone's RSVP and any *public* messages.
Private messages to the organizer are never shown there. For special events, that page only
opens after the player has answered, so nobody waits to see how others vote before
deciding.

## 6. Email

All outgoing email goes through `notify.js`. It:

- sends through Resend when email is configured, or just records the message in
  development and tests (nothing is sent);
- skips placeholder `@example.com` addresses;
- can redirect all mail to one test inbox when a test address is configured;
- paces sends and retries when the provider says it's busy;
- writes every attempt to `job_logs`.

`email-templates.js` builds each email as plain text plus HTML in the same green-and-cream
style. The kinds include the game invite, reminder, game-day summary, cancellation,
reinstatement, announcements, and the organizer's copy of a player's private note.

Private-note emails to the organizer set **Reply-To** to the player, so the organizer can
hit Reply and answer that player directly. Those notifications are **debounced**: when a
player types a note, the app waits about 2 minutes after the last change before emailing
the organizer, so edits don't turn into a pile of emails. The pending time is stored in the
database, and the every-minute scheduler sends it when it's due.

Special-event emails are worded so they clearly aren't the Monday game. For example:
"Quarterly Dinner: Thu Jan 15, 6:30 PM — can you make it?" They also carry a small
"Special event" label.

## 7. The scheduler

When enabled, `jobs.js` runs once a minute and compares the current Arizona time with the
schedule in Settings:

| When (Arizona) | Job |
|---|---|
| Friday 10:00 AM | Send the invite for the coming Monday |
| Sunday 10:00 AM | Reminder to players who haven't answered |
| Monday 9:00 AM | Game-day summary to the organizer |
| Monday 4:00 PM (configurable) | Auto-cancel if fewer than the minimum said Yes |
| Thursday 10:00 AM | Heads-up to the organizer if next Monday is skipped |
| Every minute | Send scheduled announcements and debounced private-note emails |

Each game job first "claims" its run in `job_runs` with a unique (job, game) pair. If the
claim already exists, the job does nothing. That makes the jobs **idempotent**: running
twice, or restarting the app, can't double-send.

Special events hook into the same minute tick through `events.runEventJobs`, which catches
its own errors so a problem with an event can never stop the Monday jobs. An event gets one
automatic reminder at 10:00 AM on the earlier of two days before the event, or the day
before its RSVP-by date. The reminder goes to invitees who said Yes or haven't
answered, not to No. The event's `reminder_sent_at` is set atomically before sending, so it
goes out once. If the invite itself went out after the reminder time, the reminder is
skipped, since it would just repeat the invite.

## 8. Special events in more detail

- **Create:** title, date, start time, venue, optional notes, RSVP-by date (defaults to 2
  days before), and a **Who to invite** checklist of active players with an email, all
  checked by default, with Select all / Select none. A **Send invite** choice says when the
  invite goes out: **On a date** (the default: 7 days before the event at 10:00 AM Arizona,
  editable) or **Now**. If that default date has already passed, it defaults to Now.
- **Invite list:** invites, reminders, change notices and cancellation emails only go to
  players on the list. For example, if Dave is out of town, the organizer unchecks Dave and
  he gets nothing about that event.
- **Event page (organizer):** headcount, the roster of invitees with their answers, a
  per-player Resend invite, and Remove. Anyone not on the list is shown in a separate "Not
  invited" section with "Add & send invite". Removing someone who was already emailed asks
  for confirmation. Removing never sends an email.
- **Edit:** changing the date, time or venue offers an optional "notify players of the
  change" email, sent only to invitees who were emailed the invite.
- **Cancel:** sends a cancellation email to invitees who were emailed, and closes RSVPs.
- **Player page:** uses the same Yes / No design as the game. A player who isn't on
  the invite list sees that they aren't invited and can't answer.

### Scheduled invites ("set it and forget it")

- The chosen send time is stored in `events.invite_send_at` (Phoenix time, `YYYY-MM-DDTHH:MM`).
  `events.invite_batch_sent_at` is set once the invite has gone out to the list.
- The every-minute scheduler calls `runScheduledEventInviteJob`. When the send time arrives it
  claims the event with a conditional update on `invite_batch_sent_at`, so it sends once, and
  emails the invite list **as it is at that moment**. People added before the send date are
  included; people added afterwards are not emailed automatically. A failed send releases the
  claim so the next minute retries, skipping anyone already emailed.
- The event page shows "Invite scheduled for Fri Jan 1, 10:00 AM" with **Send now** and
  **Edit**. Afterwards it shows "Invites emailed Fri Jan 1". Before the send time, the
  per-player button reads "Send invite early"; using it doesn't stop the scheduled send.
- The invite must be scheduled before the RSVP-by date, and the RSVP-by date must be on or
  before the event date. If the event date moves while the invite is unsent, the send date is
  kept and checked again.
- The reminder is skipped while the invite is still scheduled, so it never precedes the invite.
- Cancelling an event before its invite went out cancels the scheduled send and emails nobody.
- Events that existed before this feature are not scheduled: unsent ones stay unsent until the
  organizer sends them.

### Themed Mondays and extra poker nights

- **Themed Monday:** the calendar lets the organizer give a future Monday a title and note
  (`game_nights.theme_title` / `theme_note`). It is still the regular game with the same
  jobs; the invite, reminder and summary emails and the RSVP pages simply lead with the title.
  Nothing is re-sent when a theme is added late; an optional "Send update to players" button does that.
- **Extra poker night:** an event with type `poker`. It defaults to the title "Poker Night"
  at 7:30 PM, its emails and RSVP page say "Extra poker night, in addition to our regular
  Monday game", and the calendar marks it with a spade. Everything else works like any
  special event.

## 9. Security basics

- Organizer passwords are hashed (bcrypt). Sessions are stored in the database.
- Every form that changes something carries a CSRF token, checked on the server.
- There are two organizer roles: the **owner** (full access, including Settings) and a
  **temporary organizer**, a player granted organizer access for a date range.
- Player links use long random tokens.

## 10. Testing

The tests use Node's built-in test runner (`npm test`) with an in-memory SQLite database.
They cover the services directly and the HTTP pages through a small client, including
login, RSVP links and form posts. Email is never really sent in tests: the mailer is in
log-only mode, or the HTTP call to Resend is replaced with a fake. The same suite can run
against a throwaway Postgres database to check the adapter.

## 11. Deployment

The app runs as a service on a Linux server behind a reverse proxy or tunnel that provides
HTTPS. To deploy, pull the latest code and restart the service. Database changes apply
themselves on startup. Nightly snapshots and an organizer download in Settings cover
backups.
