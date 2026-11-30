# Backups

The organizer can download a consistent copy of the SQLite database from **Settings → Download backup**. Nightly copies can also be stored on the server.

Times are America/Phoenix. Automatic backups are kept for 30 days.

## Download a backup

Sign in as the main organizer (not a temporary organizer), open Settings, and click **Download backup**. The file is named like `poker-group-backup-2026-11-30-0300.db`.

## Nightly backups on the server

From the app directory (usually `~/poker-group`), install a 3:00 AM cron job as `eric`. The line below replaces any previous `poker-group/scripts/backup.sh` entry and does not duplicate it:

```bash
mkdir -p "$HOME/poker-group-backups"
(crontab -l 2>/dev/null | grep -Fv 'poker-group/scripts/backup.sh'; echo "0 3 * * * TZ=America/Phoenix $HOME/poker-group/scripts/backup.sh >> $HOME/poker-group-backups/backup.log 2>&1") | crontab -
```

Run one backup now to confirm it works:

```bash
~/poker-group/scripts/backup.sh
ls -lt ~/poker-group-backups
```

Backups are written to `~/poker-group-backups/poker-group-backup-YYYY-MM-DD-HHMM.db`. Copies older than 30 days are deleted automatically.

You can also run the Node script directly:

```bash
node ~/poker-group/scripts/backup.js ~/poker-group-backups
```

## Restore

Restoring replaces the live database. The script stops the `poker-group` service, copies the current file aside, installs the backup, and starts the service again.

```bash
~/poker-group/scripts/restore.sh ~/poker-group-backups/poker-group-backup-YYYY-MM-DD-HHMM.db
```

The previous database is saved next to the live file as `poker-group.db.before-restore-YYYY-MM-DD-HHMMSS`.

If you prefer to do it by hand:

1. `sudo systemctl stop poker-group`
2. `cp -p ~/poker-group/data/poker-group.db ~/poker-group/data/poker-group.db.before-restore-$(TZ=America/Phoenix date +%Y-%m-%d-%H%M%S)`
3. `cp -p /path/to/backup.db ~/poker-group/data/poker-group.db`
4. `sudo systemctl start poker-group`

If the app uses a custom `SQLITE_PATH` in `.env`, restore to that file instead (the script reads `.env` for you).
