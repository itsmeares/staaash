# Architecture

Staaash is a modular monolith with a separate worker for background work. The
web app handles requests, and the worker handles durable work that must not
depend on a request staying open. Storage and recovery come first: the design
stays small until it has a reason to grow.

Guides for people running Staaash are at
[staaash.org/docs](https://staaash.org/docs/), built from
[`apps/site`](../apps/site/src/content/docs/docs/). This page and the others in
`docs/` are for contributors.

## Parts

### Web app

- a Vite single-page app (TanStack Router and Query) served by a Hono server
  on Node; the server adds link-preview tags to share pages
- auth, files, sharing, search, restore, sync, and admin request flows
- public routes are described in `apps/web/openapi.json`; see [API](api.md)

### Worker

- cleanup, reconciliation, media derivatives, zip archives, and other queued
  work, visible in admin health
- one general job slot, one small-archive slot, one small-media slot, one text
  slot and one backup slot per worker process, with separate lease owners and
  health records
- the small-archive slot accepts ZIPs of at most 32 directly selected files and
  8 MiB of source data, using metadata from the authorized selection
- folders and unknown sizes stay in the general slot; batch-move recovery keeps
  its own separate limit

All five job slots use the default database queue. The small-media slot accepts
thumbnail and photo preview jobs, including existing queued jobs and retries,
and finishes poster jobs left by older releases without generating anything. Full video
previews and unknown payload kinds stay in the general slot. Payload validation
rejects unsupported media kinds before starting a handler. Media decoders, filters
and encoders use one thread each. Probes have a one-minute limit and individual
frame captures have a two-minute limit. Cancellation reaches input and output
probes as well as encoding, and a child that ignores termination is killed after
five seconds. Full conversions retain their six-hour job limit. Before publishing
generated output, the worker uses the existing bounded storage-admission wait
for brief resource conflicts. Accepted journal work keeps control of its bytes
and recovery; a job does not rebuild an artifact merely because another save
briefly owns the account lock. Archive selection also waits through brief source
locks and reloads its metadata before reading bytes. Persistent locks still stop
the archive, and cancellation stops the wait.

Small archives have priority 1
and the general slot excludes those marked ZIP jobs. Older workers still drain
the same queue after a rollback. Already queued jobs without the marker keep
their original general-slot behavior. Retry preserves the marker. Source bytes
are measured at enqueue time, so these limits bound the known selection, not
execution time. The slots share one notification connection that retries
every second after PostgreSQL restarts, and each slot keeps polling as a
fallback. The process starts the periodic scheduler and move recovery once.

The text slot runs only `file.text.read`, so reading a new drive's text for
hours never holds up other jobs. One run reads every live file that has no
current text, newest first, in batches of 50. Then it scans PDF pages without
text, one page at a time, and pictures when the owner turns that on. A file
someone is waiting for, such as one an AI app asked to read, goes first. Each
scanned page is saved, so a restart goes on from the next page. A run stops
after 15 minutes and the next one starts at once while work is left; otherwise
one runs every 10 minutes and after each upload. Poppler reads PDFs and
Tesseract reads scans, on one thread, with 60 seconds per file and two minutes
per scanned page. Files over 100 MB, other than plain text, are not read. Each
file keeps at most 1 MiB of text. A worker without Poppler or Tesseract skips
what needs it and says so in its health record.

The backup slot runs only `backup.run`, since a first backup can take hours.

### PostgreSQL

The system of record for metadata: users, sessions, files and folders, shares,
the mutation journal, and other durable records.

### Storage volume

An app-managed local disk that holds original files in a readable layout. It
needs atomic rename within the volume and working file and directory `fsync`.

## Storage model

- PostgreSQL stores metadata, and the disk stores bytes.
- Logical paths are the same in metadata and on disk.
- Rename, move, trash and restore move real paths under a durable mutation
  journal in PostgreSQL.
- Uploads wait under `UPLOAD_LOCATION/tmp/` until their checksum is verified.
- Replaced content stays as an older version under `versions/<storageId>/`.

PostgreSQL holds the intent, and the filesystem holds the bytes. Prepared
mutations recover forward after a restart, except that a single user operation
rejected before any metadata commits (quota, overlong path, an item that
changed before the first step, or exhausted retries) is rolled back and
aborted. How the journal works is in
[storage recovery](storage-recovery.md).

## Rules

These rules protect stored files and the promises Staaash makes. Change one only
with a reason that beats the one given.

1. Active originals live at `files/<storageId>/<logical hierarchy>`.
   Why: the disk stays readable without Staaash, and restore can compare paths
   with metadata.
2. Every rename, move, trash, restore and upload commit goes through the
   mutation journal.
   Why: a crash at any step leaves a state recovery can finish.
3. An ambiguous outcome keeps every possible byte and fails closed. Staaash
   resolves it alone only when one answer keeps every byte, and then only by
   renaming to an unused name or removing empty folders. Every other case
   waits for the instance owner to choose on the review page.
   Why: guessing can destroy a file, and stopping only delays it.
4. Newly trashed roots use isolated readable paths below `.trash/<storageId>/`.
   Why: trashed bytes never collide with active files, and restore knows
   exactly what to put back.
5. Generated derivatives and archives stay below `derivatives/` and
   `archives/`.
   Why: they can always be rebuilt, so they never mix with originals.
6. Content that a replace, a kept conflict copy, or a version restore takes
   off a file moves in the same journal entry to
   `versions/<storageId>/<versionId><extension>` and gets a `FileVersion`
   row, unless the new bytes match the old checksum. Versions count toward
   the owner's storage, stay until the admin's retention days pass after
   they were replaced or until 100 newer ones exist, and are purged with
   their file. A version restore checks the version's bytes first, then
   swaps them, so the current content becomes a version in turn.
   Why: overwriting never destroys bytes, and the id keeps every version path
   unique through renames, moves and trash.
7. Resumable uploads reserve bounded database capacity before staging, then
   verify the checksum and move the reservation to committed metadata
   atomically.
   Why: a half-finished upload never counts as a file and never breaks quota.
8. Share links bind to files or folders by stable IDs.
   Why: renaming or moving an item keeps its links working.
   An item can have many links. A link that stops being upload only gets a new
   address in the same write.
   Why: people who could only send files never see the folder.
9. Search is case-insensitive, accent-insensitive, and path-token aware, for
   names and for words inside files.
   Why: people search for a name, or a line they remember, the way they
   remember it.
10. Text read from files lives only in the database, tied to the checksum and
    size of the bytes it came from.
    Why: it can always be read again, it never touches storage, and text from
    older bytes never matches.
11. Preview-capable media is viewed from original bytes, except photos the
    browser cannot draw (camera RAW, HEIC, TIFF). Those are viewed from a
    JPEG the worker makes after upload, when shared, or when someone opens one
    without it. HEIC and TIFF keep their full size. A RAW file gives the JPEG
    its camera stored, or a half-size decode when that JPEG is under 1440
    pixels. LibRaw reads RAW files and FFmpeg the rest. The web
    server never decodes a photo. Restore does not regenerate derivative
    previews.
    Why: a missing preview never blocks opening a file for long, and a browser
    is never handed bytes it cannot draw.
12. Thumbnails supply file lists and link-card pictures, follow the Thumbnails
    setting, and are queued after upload, when a single file is shared, or when
    a private list or a share page finds one missing. Smaller video copies
    follow their own setting and its upload, first-play and share triggers.
    On first play, a video of any size gets a copy when the browser shows no
    picture for it.
    Photo previews have no setting, since without one the photo cannot be
    opened. Thumbnails and photo previews stay until their file is purged, as
    do posters from older releases; only smaller video copies expire after the
    unused-copy retention days.
    Why: lists stay fast, and only the costly copies expire.
13. A link card offers a video only with a ready picture and either a ready web
    copy or an MP4 or WebM original below the web-copy threshold.
    Why: chat apps are never pointed at a large original.
14. Admin health includes database reachability, storage writability, worker
    heartbeat, queue backlog, disk warnings, and version or update status.
    Why: the owner sees a problem before members do.
15. Restore requires reconciliation instead of silent best effort.
    Why: a database and a files folder restored from different moments must not
    be trusted blindly.
16. Owner authority is operational. It is not a bypass into members' private
    files.
    Why: members trust the drive with private files.

### Stored names and totals

Search name candidates use `File.searchName`, derived with the same PostgreSQL
normalization as the name query. A database trigger updates it in the same
transaction as inserts and name changes, including journal and worker writes.
The trigram index covers active, available files. Folder paths remain computed
from current metadata, so moving a folder does not rewrite descendant search
names. Changing the normalization rules requires backfilling the stored values.
The initial migration backfills names and builds the index under an exclusive
`File` table lock. Startup waits for that migration before serving requests.

`FileText` holds what the text slot read: the text, PDF pages separated by
form feeds, and a word index that a trigger builds from it with the
`staaash_text` search configuration. Words are runs of letters and digits,
lowercased, without accents and without stemming, since a drive holds every
language. A search word matches the start of a word, every word must match,
and a quoted phrase must appear in order. One GIN index holds the owner and
the words, so a common word does not scan every drive. A word index holds at
most 1 MB, so the trigger cuts text full of unique long words, such as a hex
dump, until it fits, and marks the row as cut. A row counts only while its
checksum and size match the file's. Text matches rank after name matches,
newest first among more than 1,000.

`Folder.treeSizeBytes` holds the complete size of active files below an active
folder, including nested folders and missing originals. File and folder statement
triggers update it in the metadata transaction, so the web app, worker, and
journal recovery share one rule. File and folder writes take the same exclusive
hierarchy lock before row locks. This serializes metadata changes across accounts
and avoids lock upgrades in transactions that write files before folders. Folder
moves and deletion changes update affected folders and ancestors from their saved
totals. Restored folders and existing cycles read their direct live files when the
old total cannot supply that contribution. Unchanged branches use their saved
totals. Reads use the stored value. The migration locks folders and files
while it backfills totals. Restore reconciliation rebuilds these display totals
after the committed-usage audit succeeds. Display totals do not control quota.

`User.committedStorageBytes` counts all retained file rows, including trash and
missing originals, and every `FileVersion` row. Statement triggers apply size and owner changes atomically,
once per affected owner in ID order. Name-only and status-only changes do not
update the owner row. Upload and journal reservations remain separate and keep
their existing expiry and staging-release rules. The initial migration locks
users and files while it backfills and verifies totals.

Web and worker startup, and restore reconciliation, compare stored usage with
file metadata. A mismatch sets affected totals to NULL. A startup audit failure
blocks service for the entire instance, even if only one account is affected:
the worker exits, and the web process fails server preparation and returns 500.
A restore audit failure stops reconciliation. This policy stops startup before
recovery can change files while accounting is inconsistent. NULL also blocks
quota admission and file growth in an already running process. An operator must
investigate and rebuild usage with all writers stopped. See the repair procedure in
[resumable uploads](resumable-uploads.md#repairing-committed-usage).

## The files folder

A disk that is not mounted leaves an empty folder in its place, and Staaash
would fill it. So `.staaash` in the files folder holds an ID that
`Instance.filesFolderId` has too. It is Staaash's own file and not in the
journal.

- **No match closes the drive.** The web server answers only the health checks
  and the page that says so, and the worker starts no work. Each looks again by
  itself: the web server every five seconds, the worker before each job.
- **A folder without that ID is still taken, and marked,** when at least half of
  a sample of 100 known files is in it, whatever its mark says: the paths hold
  random user IDs, so the files prove more than the mark. It is also taken
  when there are no files yet and no folder was ever marked. That covers setup,
  updates and a mark deleted by accident. Files that are listed as missing
  count, because a missing disk may have caused that. A file that a stopped
  change has moved already counts at its new path.
- **An empty mark is the owner's yes** to a folder without the files.
- **A restore marks the folder it filled.** It leaves an empty mark before it
  fills the database, so it can't finish on another folder. Backups leave the
  mark out.
- **Long work looks twice.** A backup or restore check that found files missing
  asks again before it reports them.

## Backups

The worker copies everything to the drives the owner picked. Each drive is a
folder under `/backups`, one mount per drive, or an entry in `BACKUP_FOLDERS`
on the Windows server.

- **One folder per backup.** `library/` mirrors `UPLOAD_LOCATION`,
  `database.dump` is a `pg_dump` archive, `files.jsonl` lists every file with
  its checksum, and `backup.json` describes the backup. `backup.json` comes
  last and the folder gets its name in one rename, so a folder with a date for
  a name is always complete.
  Why: people can open a backup without Staaash.
- **One copy per content.** Backups on a drive share files through hard links,
  matched by checksum. A renamed or moved file is not copied again. A drive
  that cannot hold hard links is refused.
  Why: a history costs only what changed.
- **Files and database match.** Most files are copied while the drive is in
  use. Then the worker takes the storage admission lock, waits up to three
  seconds until no journal change is halfway, exports a database snapshot and
  lets go. The dump and the last files come from that snapshot. If a file left
  its path or was replaced before it was copied, the worker takes a new
  snapshot.
- **Unsettled changes go along.** Files of a change that waits for a retry or
  for the owner are copied where they are, so it can be settled after a restore.
- **Previews and ZIP files are left out.** They can be rebuilt.
- **An unplugged drive is never written to.** `staaash-backups.json` marks the
  drive as soon as the owner picks it. When the mark is gone, the folder is taken for the
  empty mount point and the run fails.
- **Space.** 25 GB stays free, or a tenth of a drive smaller than 250 GB. The
  oldest backups are deleted for room, but only after counting that it is
  enough, and never the newest.
- **Damage.** Each run reads one part in 28 of the copies it would use again.
  When one is damaged, the new backup gets a fresh copy from the live file.
  Older backups keep the damaged one, and files that only they have are not
  checked. The same part of the live files is read too. One that no longer
  matches its checksum gets `File.storageDamagedAt`, as after a failed download
  or a restore check, and can still be downloaded. New content clears the
  mark, and so does a read that finds the right bytes.
- **Repair.** A damaged file whose size and date still match its copy on the
  drive went bad by itself, so the run puts the copy back through the journal.
  The damaged bytes become an older version. A file with another size or date
  was changed by a program, and only its owner's **Check again** replaces it.

## Restoring a backup

The welcome screen of a Staaash that nobody uses yet can fill it from a backup.

- **Only an empty Staaash.** Starting a restore and setting up an account take
  the same table lock, so one of them loses. Files that are already in the
  files folder stop the restore.
  Why: it is the one place that writes files without the mutation journal, so
  there must be nothing it could write over.
- **Its state is beside the tables.** The restore replaces every table, so what
  it is doing is kept in the schema `staaash_restore`, which exists only while
  one is asked for and is in no backup. The web server answers nothing but the
  restore page while it is there, and the worker runs nothing else.
- **Files first, then the database, then the drive opens.** Files are copied to
  `tmp/restore/` and compared with their checksums. The database comes back in
  one transaction, under the lock that migrations take. Then newer migrations
  run and the files are renamed into place. A stop before the database is there
  goes on with the files that are missing. A stop after it only goes forward.
- **Damaged files still come back.** Their bytes are all there is. The restore
  check, which starts by itself, lists them for the owner.
- **What a backup remembers of its moment is settled.** Browser sessions,
  unfinished uploads, previews, ZIP files and running backups are dropped.
  Desktop devices and API keys stay.
- **The change log starts above every old one.** Its numbers go on from the
  time of the restore in milliseconds, so putting the same backup back twice
  still gives two starts. A cursor from before the restore gets a 410 that says
  so, and the desktop app starts each folder over as if it was new.
  Why: a file that the backup does not have looks like one that was deleted,
  and the app would delete the last copy of it.

## Locked

Locked is one PIN-gated folder per person.

- Locked is a real folder, `files/<storageId>/.staaash-locked`, and every
  change inside it goes through the journal like any other. The name is
  reserved, so no one can make or rename a file or folder to it.
- `Folder.locked` marks Locked and everything under it. Database triggers keep
  it right on insert and on every move, so no writer has to remember it.
  `TrashEntry.locked` remembers that an item was trashed from Locked, so it
  stays in Locked's trash and restores into Locked, never into Files.
- Locked opens per browser session (`Session.lockedUntil`) and closes after 15
  minutes without a click or key press. Desktop devices and API keys never
  open it. Every route that reads or changes an item checks the item's mark
  against the session, and lists and search leave Locked out unless asked for
  it while it is open.
- Wrong PINs and wrong passwords on Forgot PIN share one counter per person:
  5 free tries, then waits of 1, 5, 15 and 60 minutes. A try is counted in the
  same row update that checks the wait, so tries sent together cannot skip it.
- Forgot PIN needs proof the open browser alone can't give: the account
  password, or, with no password or passwords off, a new sign-in with the
  provider as the same identity. The trip asks the provider to sign in again (`prompt=login`,
  `max_age=0`) and refuses a sign-in older than 5 minutes, so a remembered
  provider session is not enough. That sign-in lets only that session pick
  one PIN within 10 minutes (`Session.lockedResetUntil`), and a new PIN ends
  any such window in other sessions.
- Moving something in needs a browser but no PIN. The move deletes its share
  links, favorites and recent history in the same commit, and picks
  "name (1)" when the name is taken.
- Owners see "Locked item" instead of names on review, reconciliation, and
  admin pages, and can clear a member's PIN without seeing the files.
  Clearing signs the member's browsers out, so only a fresh sign-in picks the
  next PIN. Owners can never clear their own; that goes through Forgot PIN. Setup always gives
  the owner a password, so if the provider can't do a fresh sign-in, turning
  passwords back on lets them reset with it.

Why: a person can hide private files from someone at their open browser, while
every storage rule above still holds inside Locked.

## Two-step sign-in

- The code comes after the right password, in the same request. No session
  exists before both are right.
- A code works once: the statement that accepts it also moves
  `User.twoStepLastSlot` on, or takes the recovery code's hash out.
- Wrong codes have their own counter, with the same waits as wrong passwords.
  A right password never clears it, or someone who knows the password could
  guess codes without end.
- The secret is saved only after a code proves that the app has it. A setup is
  signed together with the secret it replaces, so it works once and never
  after a newer one or a turn-off. The secret is stored as it is, because the
  key that would encrypt it is in the same database. Recovery codes are stored
  as hashes.
- When the owner asks everyone for it, `getRequestSession` refuses a browser session
  of someone without it. Only the entry page and the setup routes accept such
  a session. Sessions made by single sign-on, desktop devices and API keys are
  left alone.
- The way back in never depends on one thing: ten recovery codes, the owner
  for a member, and a command on the server for the owner.

Why: a stolen password alone must not open a drive, and a lost phone must not
close one.

## Passkeys

- A passkey stands in for the password and the code, so the device must check
  the person each time (`userVerification: required`). The server refuses an
  answer without it.
- It belongs to one host name. `Passkey.host` keeps it, because the browser
  never uses it anywhere else.
- The challenge carries its own end time and signature, so the server keeps
  nothing until someone answers. Each answer works once. A challenge for
  signing in is no good for adding a passkey, or for another person, and a
  restart ends all of them.
- Adding one asks for the password, unless they signed in within the last 10
  minutes.
- The password stays a way in. With passwords off, passkeys are off too, or
  someone removed at the provider could still sign in.
- A password reset by the owner ends sessions and keys but keeps passkeys. The
  owner can delete them with it, for an account that someone else got into.

## Removing an account

- `User.disabledAt` turns an account off. The same transaction revokes every
  session, key and invite. New sessions are refused in `createSessionForUser`,
  any left over in `getSession`, and public share links in their lookup.
- Delete needs a turned-off account and the person's email. It sets
  `User.deletingAt` and queues `account.delete`. From then on the journal
  refuses every new mutation for that owner except `account_delete` and a
  review keep.
- The job waits until the owner's other mutations and upload staging are done,
  then deletes `files/`, `.trash/`, `versions/` and `derivatives/` of that
  person with one `delete_tree` each, plus their zips, in one `account_delete`
  mutation holding `owner:<id>`. Each manifest mirrors the disk and takes
  checksums from metadata, so known originals are not read again.
- Rows go after the bytes, the `User` row last. A retry deletes what is left.
- Bytes in their folders that metadata does not know stop the delete before
  anything is removed (`User.deleteStopJson`). Only the owner's Delete anyway
  reads and deletes them; Keep account clears the delete. A stopped mutation
  of theirs stops it too, until it is fixed on the review page.

Why: bytes first means an unclear result still has every row, so nothing is
lost and the owner decides. Rows first would leave bytes with no drive to keep
them in.

## Desktop sync

- a desktop app signs in through the browser: a loopback redirect with PKCE
  gives it a device token, sent as a Bearer header; device tokens cannot reach
  admin routes, and signing the device out also ends its app window session
- every journal commit appends one `StorageChange` per top-level item in the
  same transaction; a folder entry covers what moved with it
- `seq` order is commit order: writers hold one advisory lock until commit, so
  a client that has read up to a cursor never misses an earlier change
- the log keeps 90 days; an older cursor or one from before a restore gets 410,
  and the client takes a new snapshot. After a restore the 410 says so, and the
  client also forgets what it had synced, so nothing is deleted on the device
- `ifRevision` on rename, move, trash, and upload commit refuses a change to an
  item that moved on, and every journal update bumps `storageRevision` by one
- keeping the device's copy after a conflict is one journal entry: the file
  keeps its id, its old bytes become an older version, and the conflict copy's
  row goes away. The server accepts only a copy beside the file whose name
  `buildConflictCopyName` could give it, which it checks by building that name
  again. It cannot tell a real conflict copy from another file with such a name
- nothing inside Locked reaches the log. An item moved in reads as `deleted`
  with `reason: "locked"`; two-way pairs trash their copy, and upload-only
  pairs keep it and never upload it again. An item moved out reads as a move
  with no previous path

The desktop app (`apps/desktop`) syncs pairs: one local folder with one server
folder, two-way, download only, or upload only. Pairs never overlap.

- it decides each path from three states: the computer, the server, and the
  last state both agreed on. Content changes are compared by SHA-256, so a
  revision bump from a parent's rename is not a conflict
- a file changed on both sides is never merged or overwritten: the local
  version is renamed to `name (conflict, <device>, <time>).ext`, with a long
  `name` cut short to fit, and both sync. In an upload-only pair the local
  version replaces the server's, which stays as an older version
- deletes go to the trash on both sides, and an edit beats a delete;
  upload-only pairs work like a backup and never delete on the server
- downloads land in a temporary file beside the target, are checked against
  the server's checksum, and replace the file in one rename
- if a pair's local folder is missing, or every file of a big pair vanishes on
  one side, that pair stops until the person says what they meant
- only a path that is confirmed gone counts as deleted. Ignored names, links,
  names the computer cannot hold, and anything that could not be read are
  left alone on both sides, and a folder holding one is never trashed
- the sync history is saved after each file or server change, so a stop in
  between leaves both sides changed and the history behind; the next run
  finds both sides equal and records them without moving bytes
- passes, conflict choices, and forgetting removed pairs run one at a time in
  the order asked. A settings change or a stop takes effect before the next
  action, and stopping aborts transfers, which resume on the next run

## Limits

Not planned:

- a microservice split
- an S3-compatible storage backend
- collaboration permissions or shared workspaces

Not yet: a phone app. It is planned for later.

## Related docs

- [API](api.md): public routes, signing in, large folder changes, and health
  checks
- [Storage recovery](storage-recovery.md): the mutation journal, recovery, and
  upgrade cutover
- [Resumable uploads](resumable-uploads.md): upload admission, quota, and
  cleanup
- [Guides](../apps/site/src/content/docs/docs/): install, back up, update,
  and run Staaash
