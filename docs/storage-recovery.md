# Storage recovery

Staaash keeps human-readable logical paths canonical on local storage. Every
supported path-changing operation first records complete intent, affected
entities, fingerprints, and ordered filesystem steps in PostgreSQL. After intent
is `prepared`, recovery rolls forward, with one exception: a single user
operation that can never succeed is rolled back before metadata commit (see
[Pre-commit rejection](#pre-commit-rejection)).

This page is for contributors. Owners whose drive shows "Needs a storage
check" should read the [Storage Check guide](https://staaash.org/docs/storage-check/).

## Supported filesystem

Storage writes require a local, same-volume filesystem with atomic rename and
working file and directory `fsync`. Startup probes these capabilities. An
unsupported mount reports unhealthy and web storage writes return
`STORAGE_FILESYSTEM_UNSUPPORTED`. Network/object storage mounts are unsupported.
External access is browse or backup only; external edits are unsupported and
reported by reconciliation.

## Recovery behavior

The worker claims expired mutations with a new monotonic fence token and renews
a 30-second lease every 10 seconds. A stale executor cannot commit metadata.
A `prepared` mutation belongs to the process that prepared it for the same 30
seconds, so the worker does not take a change its request is about to run. A
batch move or Empty trash is handed to the worker instead: its
`nextAttemptAt` is set when it is prepared, and the worker starts it at once.
Filesystem steps are idempotent:

- source present and target absent: apply. New bytes from `tmp/` have to match
  their checksum first. A stored file or folder moves as it is, so a damaged
  file can still be replaced, moved or deleted, and a file Staaash does not know
  moves along with its folder;
- source absent and valid target present: treat the step as already applied. A
  folder at the target is valid when it holds at least one of the first 50 files
  the metadata has inside it, by path and size, or when there are none;
- a folder about to be deleted for good: its names have to be exactly the ones
  listed when the delete was planned. Planning refuses a folder that holds a
  name without a row (`TRASH_HOLDS_UNKNOWN_FILES`), so it stays in the trash;
- a missing delete target: treat deletion as already applied. A delete does not
  look at the file's content;
- both paths, neither path when bytes are required, wrong type, or fingerprint
  mismatch: preserve all bytes and mark `recovery_required`.

Reads and writes for affected entities fail closed while recovery is active.
Unrelated owners remain available, and so do unrelated paths of the same owner. Never manually move or delete a mutation's
incoming, backup, quarantine, staging, or canonical paths.

## Large folder changes

A folder rename, move, trash or restore is one note: one journal entity, one
rename on disk, and `intentJson.tree` with the folder's old and new path and
trash state. Preparing it takes the same time whatever is inside. Files and
folders that arrive between planning and the locks are covered too, because
nothing inside is listed.

After the disk step, the rows inside follow. Up to 1,000 items change in the
metadata commit itself. A larger tree changes in chunks before it: folders
first, then every file whose path still starts with the old one. A chunk only
takes what is left, so a retry needs no saved position. Chunks start at 100
rows and grow to 10,000 while they stay fast, and shrink on a slow server.

Deleting a trashed folder for good is one note too, with
`intentJson.tree.deletes`. The disk moves the folder to `tmp/quarantine/`. Then
its files go 100 at a time: first the previews and older versions kept outside
the folder, then the rows that name them, so a retry finds what is left. The
folders inside follow, the deepest first, then the folder itself with its trash
entry, and the bytes in quarantine go last. Before the first preview is deleted
the mutation is marked as only going forward. When a file arrived in the folder
after planning, the delete is aborted and the folder stays in the trash.

A change that names more than 1,000 items, such as moving thousands of selected
files at once, is prepared in chunks. The first transaction takes the locks and
writes the mutation as `preparing`. The entities with their revision checks
follow a chunk per transaction, then the namespace checks, and the last
transaction marks it `prepared`. No executor runs a `preparing` mutation and
nothing on disk has moved, so a failed preparation deletes its rows and locks.
One left for 60 seconds belongs to a request that stopped: worker recovery
deletes it, and a retry with the same idempotency key starts over.

Moving several items at once is a parent with one child mutation per item. The
parent holds the selected items and the destination. A file inside a selected
folder stays readable until that folder's own move starts.

Every folder change prepared by 2.3 or older wrote one journal entity and one
metadata operation for every file and folder inside it. When there were more
than 1,000 operations, those for items inside the folder wait as
`StorageMutationOperation` rows. Recovery still finishes those changes:

- **Commit.** After the disk steps, the operation rows commit a chunk per
  transaction, in order. `metadataOperationsApplied` moves in the
  same transaction as each chunk, so a retry resumes where the last attempt
  stopped. The rows name paths, so completion deletes them a chunk at a
  time, as it clears entity snapshots. Until the metadata commit, a mutation
  that stops keeps every row, and a review Finish continues from them. Once
  completion has started deleting rows, no step reads them again.

For every folder change:

- **Order.** The folder's own change and any trash-entry removal commit last
  with the change feed. Creating a trash entry happens in the first chunk.
  From the first chunk on, the mutation only goes forward: it is
  never rolled back or aborted, because committed rows already point at the
  moved bytes.
- **Visibility.** Every item in the folder stays hidden until the mutation
  finishes, behind its journal entity or the note on a folder above it, so
  nobody reads a folder that is half moved. Sync refuses the whole snapshot
  while unfinished journal work affects its tree. Ancestor folder sizes can change between chunks.
- **Change feed.** It records one entry for the folder, which covers
  everything inside it, as it does for a small folder.

A folder change sent with `Prefer: respond-async` whose tree holds more than
2,000 files and folders answers `202` with a `FolderOperation` after its journal
is fully prepared. Invalid requests fail before acceptance. The web server
finishes accepted work in the background; worker recovery finishes it after a
restart. `GET /api/files/folders/operations/{id}` reads the saved journal and
reports `queued`, then `running` with the committed item count, then `succeeded`,
`failed`, or `recovery_required`. A retry validates the full request before
returning the same operation. Without the header, or for a smaller tree, the
request runs the change and answers `200` as before.

## Pre-commit rejection

Single user operations (folder create, file and folder rename, move, trash,
restore, and direct or resumable upload create and replace) end as `aborted`
instead of retrying when, before metadata commit:

- the commit-time quota check fails (`413 USER_STORAGE_QUOTA_EXCEEDED`);
- the filesystem reports `ENAMETOOLONG` (`400 STORAGE_PATH_TOO_LONG`);
- a step fails while nothing has moved yet, on the first attempt or after a
  restart: every item is still at its old path and nothing is at the new one.
  Then there is nothing to finish, so the item is not kept closed for a retry.
  The answer names the reason when it is known: `503 STORAGE_ITEM_IN_USE` when
  Windows refuses to move a file that is open,
  `507 UPLOAD_STORAGE_CAPACITY_EXCEEDED` on a full disk, otherwise
  `503 STORAGE_MUTATION_ABORTED`. An upload whose bytes are already here keeps
  retrying instead;
- nothing has moved yet and a rename source no longer matches the fingerprint
  taken when the operation was planned (`409 STORAGE_ITEM_CHANGED`);
- a transient failure persists for 11 attempts, about half an hour of backoff
  (`503 STORAGE_MUTATION_ABORTED`).

The executor reverses forward steps newest first, with the same fingerprint
checks as forward renames, then releases the mutation's resources and frees
its idempotency key. A rename that landed on disk before it was recorded as
applied is reversed too. If the undo finds anything unexpected, the
mutation becomes `recovery_required` as before. An item of a batch move ends
the same way, and the batch reports it as failed and goes on. Purges and worker
artifact publishes never abort. Neither does a large folder change once
any of its metadata chunks has committed (see
[Large folder changes](#large-folder-changes)).

A single user operation or a batch move that was never claimed also ends as
`aborted` (`STORAGE_MUTATION_ABORTED`) once its claim has failed on a database
error 10 times and it is at least 5 minutes old. Nothing on disk has changed
at that point, so its paths and items are released. Waiting behind another
running operation does not count as a failure.

Direct uploads reserve their bytes when the mutation is prepared, so an
over-quota upload is rejected with 413 before any bytes move. Name components
over 255 UTF-8 bytes and paths over 4095 bytes are rejected before preparation.

## Resource ownership

Every operation owns the storage paths its steps touch. A path also covers
everything below it, so an operation inside a folder waits for a rename of that
folder, while operations elsewhere in the same account proceed. A batch move
owns the current and destination path of each selected item. Thumbnail and
preview publishes and purges also hold the original file they were built from.
Emptying the trash and trash retention own each trashed item they
will purge. An operation that names no path and a trashed folder whose path is
not known own the whole account. A `recovery_required` entry
keeps what it owns, so it blocks only those paths.

## Operator actions

Admin health shows mutation ID, kind, owner, phase, oldest age, retrying count,
and recovery-required count. Correct transient database, permission, mount, or
space failures and let the worker retry. Admin retry is safe for transient
states.

## Review

`storage-review.ts` resolves `recovery_required` mutations. A read-only disk
check compares each path of the stopped step with the recorded fingerprints
and stores what it found in `reviewJson`. The check refuses to look past a
symlink, special file, unreadable path, or path outside the files root; those
cases wait until the operator fixes them on the server.

Each worker maintenance pass applies a fix by itself only when one answer keeps
every byte:

- the item matches at the target and the source holds only empty folders:
  remove the empty folders;
- the item matches at the target and the source still holds other files: keep
  the source as a recovered copy;
- the item matches at the source and an unknown item sits at the target: keep
  the unknown item as a recovered copy and finish;
- both paths hold identical copies: keep the second one as a recovered copy;
- a post-commit cleanup step finds bytes that differ from the plan: keep them
  as a recovered copy instead of deleting them.

Automatic fixes only rename to an unused name (`set_aside`) and remove empty
folders deepest first (`remove_empty_tree`). `set_aside` links the file at the
new name and then unlinks the old one, so it never replaces a file that
appeared at the target. On storage without hard links a rename could
replace such a file, so the review offers no choice that sets a file aside,
and the step stops if it runs anyway. A folder that gains a file fails
`remove_empty_tree` closed.

The instance owner resolves every other case on the review page: Finish, Keep
it as it is now, Undo, Remove the lost item, and Check again. The page offers a
choice only when the disk check says it fits. Admins can read the page.

A fix runs through the journal in two parts. A `storage_review_keep` mutation
first moves leftovers aside and creates their metadata rows in the change
owner's drive. Then the stopped mutation is rewritten in place and resumes as
`retrying` before commit or `finalizing` after it. Both parts are idempotent,
so a crash during a fix resumes like any other mutation. The keep mutation
records its copies in the stopped mutation's review in the same transaction
that prepares it, and the stopped mutation cannot resume until the keep ends.

A choice names the check the owner saw, and it is refused when the stopped
step or anything at its paths changed since then. Check again is the
exception: it reruns the stopped step as it is, and execution checks every
byte again before it acts. When something is in the way, Check again only
checks the disk again, because a cleanup step that resumed could delete it.

Recovered copies sit next to the original as
`<name> (recovered, YYYY-MM-DD HH-mm)`, using the time the change stopped,
with ` 2` and up added when the name is taken. They count toward quota and may
exceed it. Leftovers of a permanent delete go back to the drive, not to Trash.
The change owner gets a one-time notice with a link to the copy.

Undo is offered only before any metadata committed. It moves landed steps back
and ends the mutation as `aborted`.

`reviewJson` keeps the last check and every fix, automatic or chosen, on the
journal row for good.

Completed mutation path and fingerprint detail is redacted. Replay results stay
available for seven days; `recovery_required` records and their artifacts remain
until the worker or the instance owner resolves them.

The worker deletes `succeeded` and `aborted` records 30 days after they end, in
batches of 1,000 that each commit alone. These stay:

- a record that was reviewed, and every `storage_review_keep`;
- a child whose parent is unfinished, and a parent that still has children;
- a record an upload session links to;
- permanent deletes while any trash run is unfinished, because that run reads
  them to see what is already gone;
- the record that an account's folders were made.

`StorageUsedKey` keeps an MD5 of the idempotency key of each deleted request for
good, and of each file id an upload made, because files uploaded together share
one record. A late repeat finds its key there and is refused with
`STORAGE_IDEMPOTENCY_KEY_REUSED`. Without the list, a late repeat of Empty trash
would delete newer trash. Keys the worker makes for its own jobs are not kept, so
an old job can still run again.

Run restore reconciliation only after journal recovery. It classifies current
originals, older versions, derivatives, archives, mutation-owned transition
paths, unexplained orphans, missing originals, damaged versions, and
recovery-required mutations. A damaged version is only reported; nothing
deletes its row.

## Crash validation

The PostgreSQL integration suite exercises intent-only restart, filesystem
rename with a lost step commit, executor termination at that boundary, metadata
commit/finalization recovery, cleanup retry, expired-lease takeover, stale-fence
rejection, parent/child crash gaps, and the both-paths, neither-path,
wrong-type, checksum, and permission failure matrix. It also checks complete
tree metadata commits and preservation of untracked bytes. A real child-process
termination smoke test covers the rename boundary.

Windows does not provide a dependable chmod-based permission failure, so that
case is skipped locally and runs on Linux CI. Injecting a real host power loss,
kernel-level `fsync` failure, or PostgreSQL server crash is outside the
in-process suite; capability-probe failures and database prepare failures cover
the fail-closed paths, while deployment qualification should include mount and
database fault testing on the target platform.

## Transaction contention

Journal preparation tries quota and resource locks without waiting in a database
transaction. Preparation and metadata commits first join a per-account FIFO
queue in their process. A cancelled ticket does not let later requests skip an
active predecessor. Other accounts can proceed independently. Each retry uses
the same mutation ID, request hash and staged bytes. The database remains the
ownership authority across processes; the FIFO queue does not coordinate
separate runtimes.

New work and admitted work wait differently. New work is preparing a journal,
reserving an upload session, or beginning a session commit: nothing has
changed yet, so refusing it is safe. It waits at most 30 seconds in the queue,
then retries contention within a five-second window with jitter. At most 32 new
requests per process may wait in the queue or between attempts. Sustained
contention or a full queue returns `503 STORAGE_ADMISSION_BUSY` with
`Retry-After: 1`.

Admitted work continues something already accepted: every fenced step of a
claimed mutation, and the upload session steps that put a session back or end
it. Refusing it would turn a busy moment into a recovery, so it does not count
against the 32-request limit and retries contention for up to 60 seconds. A
fenced step also stops when its lease is lost.

Storage transactions use a separate pool with at most three connections
per process, so ordinary reads cannot consume their connections. This adds three
connections to the general pool's ten and the resumable-chunk pool's three.
Size PostgreSQL connection capacity for all web and worker processes.

The journal parent is awaited before its steps and resources, then its
entities, are inserted in the same transaction. This prevents nested child
writes from continuing after a parent transaction expires. Completion redacts
child details and releases resources after the fenced completion update. Any
command failure rolls back the transaction. Quota aggregation runs in one SQL statement under the
owner lock. Reservations, namespace checks, fencing and atomic publication are
unchanged.

Storage transactions have a five-second client ceiling. PostgreSQL 18 receives
transaction-local statement and full-transaction deadlines below that ceiling.
For new work, the five-second admission window bounds waiting and is checked
again when the transaction starts; it does not shorten the transaction's work
budget. A successful attempt may therefore use up to five seconds to gain
admission after its queue turn, and another five seconds to finish its database
work. Admitted work waits within the 60-second window described above instead,
and each of its attempts keeps the five-second transaction ceiling.
A transaction that never got a connection is retryable because none of its work
ran. Other transaction errors remain unavailable failures. The full-transaction
deadline ends the database session; it is not treated as a retryable lock refusal. Fallback lock
waits are limited to 100 ms. These settings do not change unrelated database
transactions or pool sessions.

Every step of a claimed mutation first locks the mutation's row without
waiting. When another transaction holds it, such as a lease renewal whose
commit waits on a slow disk, the step retries only its database transaction.
A busy metadata commit retries only its database transaction while the existing
journal retains ownership. Its 60-second admitted window limits contention
retries, while each attempt keeps the separate five-second transaction
ceiling. It does not repeat byte promotion or create a second upload. Other
failures leave the existing journal available to worker recovery.
Web logs retain the original preparation or execution error with the mutation
ID before returning a recovery response. Successful recovery clears the
journal's `lastError`, so use those logs to investigate a completed upload.
The browser shows **Finishing upload** after it has sent the bytes, and shows
completion only after the server confirms the save. Cancelling after all bytes
were sent stops waiting but cannot promise that an in-flight commit was undone.
Retry uses the original idempotency key to resolve that upload.
The expected replay result is stored with the prepared journal. If the worker
finishes the upload after the web request fails, it keeps that result so the
original key can still confirm the saved file. A prepared result is returned
only after the mutation succeeds.
This does not reconstruct replay results already lost by older versions.

Direct-upload staging cleanup is scheduled after saving without holding up the
success response. Scheduling failures are logged, and the worker's existing
periodic cleanup remains responsible for retention. A housekeeping failure does
not turn an already committed upload into a failed response.

An expired transaction or unknown commit result is not a blanket retry signal.
The node-postgres error for an already invalidated client is reported as
`503 STORAGE_TRANSACTION_UNAVAILABLE`, with the original error retained as its
cause. It is not an admission retry and does not receive a `Retry-After` header.
Web journal preparation has one narrower recovery attempt. If a fresh lookup on
the primary database confirms that no journal exists, preparation may retry once
with the same mutation ID, request hash, idempotency key and staged bytes. That
attempt has a fresh five-second admission window. A late commit cannot create a
second journal because the ID and key stay fixed. A prepared replay is claimed
atomically and keeps its original receipt. No filesystem step runs before
preparation succeeds. A failed lookup, running journal or second unavailable
attempt is not retried this way. Metadata commit and resumable-session creation
do not use this preparation retry.
Uncertain staging remains protected for recovery and retention cleanup. A proven
admission refusal or pre-prepare cancellation removes the request's unowned
staging. No schema migration is required for these changes.
