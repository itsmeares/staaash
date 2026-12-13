# Resumable Upload Capacity and Cleanup

Resumable uploads reserve database-authoritative capacity before Staaash creates
their staging file. This keeps concurrent admissions within user quota, session,
staged-byte, and physical disk-headroom limits.

## Default limits

The owner can change these values under **Admin > Settings > Uploads**:

| Setting                    | Default | Meaning                                                                   |
| -------------------------- | ------: | ------------------------------------------------------------------------- |
| Staged bytes per user      |  20 GiB | Active reservations plus unreleased staging liability for one user        |
| Staged bytes instance-wide | 100 GiB | Active reservations plus unreleased staging liability across the instance |

The number of open sessions has fixed caps that are not settings: 32 per user
and 128 across the instance. They only stop a broken or abusive client. The
staged-byte limits are what protect the disk.

Staging-file retention is also editable under **Admin > Settings > Uploads**.
The database setting is used by both web and worker when no
`UPLOAD_STAGING_RETENTION_HOURS` environment override is set. An explicit,
valid override must be supplied to both services, takes precedence over the
database setting, and requires a process restart when changed. Without an
override, a database change is used by the next staging-cleanup run.

The per-user staged-byte limit must allow one maximum-size upload. The instance
staged-byte limit must be at least the per-user limit.
Staaash also requires projected free disk space to remain at least 10% of the
storage filesystem after admitted resumable uploads reach their requested size.
A refused upload reports the free space, the margin, and how much to free. The
admin overview warns once free space is at or below the margin.

Active resumable reservations count with committed files against a user's
storage quota. A reservation admitted before a quota or limit reduction may
finish, but new sessions use the reduced value immediately. Ordinary uploads
join the same per-user quota lock when committed metadata grows.

## Lifecycle and retention

- A new database row starts as `allocating` with a 10-minute allocation lease.
- An empty staging file is then created; Staaash does not preallocate the full
  requested file size.
- Successful allocation changes the session to `created` with a 24-hour expiry.
- Completion transfers the active reservation to committed file usage in one
  database transaction linked to a durable storage mutation.
- Cancellation, checksum failure, allocation failure, and expiry become terminal
  before filesystem cleanup starts.
- Terminal chunks are deleted promptly. Lightweight terminal parent rows remain
  for 24 hours, then the staging-cleanup worker deletes them.

`stagingReleasedAt` is the release authority. Until it is set, the session's full
requested size continues to count against staged-byte limits. It is set only
after staging-file absence has been confirmed. Missing files are safe and count
as successful idempotent cleanup.

## Cleanup backpressure

One cleanup failure or overdue parent row does not disable resumable uploads.
An unreleased staging file consumes its normal user and instance staged-byte
capacity; it rejects new work only when that capacity or disk headroom is
actually exhausted.

Released parent rows consume no staging capacity. A finished session within its
24-hour retention is normal, so a client may upload many small files. To prevent
unbounded database growth during systemic database-cleanup failure, admissions
stop only when the rows past their retention reach:

- per user: `32 × 96`
- instance-wide: `128 × 96`

The factor 96 is one full 24-hour retention period at the 15-minute cleanup
cadence. Admissions resume automatically after cleanup lowers the backlog.

## Operations and recovery

Cleanup is idempotent and runs every 15 minutes. Individual failures are stored
on `UploadSession.cleanupAttemptCount`, `cleanupLastAttemptAt`, and
`cleanupLastError`. The worker also records a `cleanup_warning` job event and
logs the affected session IDs. A failed periodic job is retried; after its retry
budget is exhausted, the next periodic run is still scheduled.

If the worker cannot read the staging-retention setting, it skips only
generated-temp and orphan-file TTL deletion for that run and records a cleanup
warning. It does not guess a shorter retention period. Active or unreleased
upload sessions remain protected by the normal database lookup.

For persistent failures:

1. Inspect the latest `staging.cleanup` job events and worker logs.
2. Correct storage permissions, mount availability, or PostgreSQL availability.
3. Let the next scheduled cleanup retry. Missing staging files and already
   deleted rows are handled safely.
4. If admission is backpressured, verify unreleased staged-byte totals and the
   terminal-row backlog before manually deleting anything.

Do not manually set `stagingReleasedAt` while a staging file may still exist.
Doing so would remove its capacity liability before physical deletion.

The linked storage mutation is the sole authority after a session enters
`committing`. Restart recovery validates staged, incoming, backup, and canonical
bytes by checksum. The completing request touches its committing session every
30 seconds while it verifies and commits. Once those touches have stopped for
five minutes, cleanup returns an unlinked session with intact staging to
receiving; an ambiguous linked mutation fails closed. Each commit attempt is
named by the expiry it set when it began. A request fails the session, removes
staging, or puts the session back to receiving only for its own attempt, so a
request that outlived its touches cannot end or reopen a newer commit.

## Upgrade ordering

The journal schema, web runtime, and worker must be deployed together. Stop the
old web and worker, apply migrations, then start the new worker in recovery-only
mode. Web storage writes remain unavailable until the worker completes cutover
and marks storage protocol version 2 ready. Mixed protocol versions are not
supported.

Application rollback alone is therefore unsafe after this migration. Prefer a
forward fix. A full rollback requires restoring the matching pre-upgrade
database backup and application version together.

The migration preserves unexpired active sessions and immediately counts them
under the new limits. Existing expired sessions become `expired`; existing
terminal chunks are removed. Completed sessions are treated as already released,
while failed or cancelled sessions remain staging liabilities until the worker
confirms file absence. An over-limit active session may still finish, but new
admissions wait for capacity.

## Repairing committed usage

Committed usage is database-maintained metadata. It includes trashed and missing
files and older file versions. A startup or restore audit compares each stored
total with file and version rows.
If they disagree, Staaash marks affected totals NULL. During startup, even one
mismatched account prevents service for the entire instance: the worker exits,
and the web process fails server preparation and returns 500. During restore,
the audit stops reconciliation. An already running process rejects quota
admission and file growth for accounts with NULL totals. Staaash does not guess
a smaller total or silently reset usage.

Stop both web and worker, and take a database backup before repairing a mismatch.
Investigate how the database became inconsistent. Restore a matching backup if
file metadata itself is incomplete. When the file rows are the correct source,
run this transaction against the instance database:

```sql
BEGIN;
LOCK TABLE "User", "File", "FileVersion" IN ACCESS EXCLUSIVE MODE;
ALTER TABLE "User" DISABLE TRIGGER "User_protect_storage_usage";
UPDATE "User" u SET "committedStorageBytes" =
  COALESCE((SELECT SUM("sizeBytes") FROM "File" WHERE "ownerUserId" = u.id), 0)
  + COALESCE((SELECT SUM("sizeBytes") FROM "FileVersion" WHERE "ownerUserId" = u.id), 0);
ALTER TABLE "User" ENABLE TRIGGER "User_protect_storage_usage";
COMMIT;
```

Restart web and worker. Both verify the totals before serving work. Run restore
reconciliation to check the stored originals too. This transaction changes only
derived usage, preserves timestamps, and does not release upload reservations.

## Busy admission

Admission uses the shared storage transaction deadlines and bounded waiting
outside transactions. Capacity rows use nonblocking locks, and only reserving a
new session takes the instance-wide settings row. Later session steps keep or
free reserved space, so they lock only their own session. After five seconds
of confirmed contention, session creation returns `503 UPLOAD_ADMISSION_BUSY`
with `Retry-After: 1`. Putting a refused commit back to receiving is admitted
work and waits past a busy moment instead. Transaction expiry and ambiguous commits are not automatically
repeated. Existing session reservations and recovery ownership remain intact.
Session creation reports `503 STORAGE_TRANSACTION_UNAVAILABLE` when its
transaction loses the database connection, without a busy retry header.
See [transaction contention](storage-recovery.md#transaction-contention)
and [health checks](api.md#health-checks).
