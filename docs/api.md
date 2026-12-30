# API

`apps/web/openapi.json` describes every public route. Within a major version,
the API only gains routes and fields: nothing is renamed or removed, and an
older client keeps working. `GET /api/version` reports the server version and
the oldest desktop client it supports.

## Signing in

Browsers use the session cookie. A request that changes something must come
from the same address it was sent to: the server compares the `Origin` host
with the `Host` header. The desktop app signs in through the browser and sends
its device token as `Authorization: Bearer <token>`. Device tokens cannot use
admin routes.

API keys are sessions made by hand in Settings and sent the same way. They
start with `stsh_`, and only their hash is stored. A key works only on `/mcp`
and the `/api/files`, `/api/uploads`, `/api/shares`, `/api/search` and
`/api/sync` routes; anywhere else it counts as signed out. An `ai` key works
only on `/mcp`. A read-only key may only read, plus `POST /api/files/archives`
to pack a zip. Keys never work as a cookie, on device-only routes, or on admin
routes.

`/mcp` serves the Model Context Protocol over Streamable HTTP, statelessly, and
takes keys only. Its tools name files by path from the key's root: the key's
folder, or the whole drive. A path is walked down from that root, so nothing
outside it can be named. Changes go through the same services as the web app,
and nothing there deletes for good or makes share links.

## Locked

Items in a person's Locked folder never reach keys, devices or `/mcp`. Lists,
search, the sync snapshot, move status and the change feed leave them out,
and a request that names one answers `404 NOT_FOUND`, as for a missing item.
A browser gets `403 LOCKED` instead, so it can ask for the PIN. Only the batch
move (`POST /api/files/move`) takes items into Locked without the PIN; the
single-item moves answer `LOCKED` until Locked is open. An item moved into Locked shows in the
change feed as `deleted` with `reason: "locked"`. It still exists, so a client
keeps its copy and does not upload it again. An item moved out of Locked shows
as `moved` with no previous path. A client that starts over from a snapshot
after the feed answers `410` can send the ids it knew to `POST /api/sync/locked`.
The answer lists which of those ids are now in Locked, and nothing else.

## Large folder changes

A folder change sent with `Prefer: respond-async` whose tree holds more than
2,000 items answers `202` with a `FolderOperation`. Poll
`GET /api/files/folders/operations/{id}` until it reports `succeeded`,
`failed` or `recovery_required`. Without the header, or for a smaller tree,
the change runs in the request and answers `200`. How the journal applies
these changes is in [storage recovery](storage-recovery.md#large-folder-changes).

## Health checks

`GET /api/health/live` answers `200` while the web process runs. The Docker
health check uses it.

`GET /api/health/ready` answers whether the web instance may receive traffic.
Its `ok`, `checks` and `failures` fields describe readiness; HTTP status is 200
when ready and 503 otherwise. The database, writable storage, settings and
reconciliation checks each block readiness, and so does a stale worker
heartbeat. A change that waits for the owner closes only the files it holds, so it is
an incident: `operational.incidents` holds `STORAGE_RECOVERY_REQUIRED`, and the
answer stays 200.

Failed, dead or stale background jobs are operational incidents, not proof that
this web instance cannot serve files. A corrupt video's failed preview therefore
does not remove file access from traffic. This applies to historical failures of
maintenance jobs too: a historical failed job remains visible for investigation.
Unknown job kinds follow the same observation-based policy.

Queue query availability is checked separately. An unsuccessful queue probe is
unknown, returns `checks.queue: "error"` and adds `QUEUE_PROBE_UNAVAILABLE` to
readiness failures. Successful queue observation reports `checks.queue:
"healthy"`, even when its recorded jobs need attention.

The response adds an `operational` object with `status` and incident codes:
`DEAD_JOBS`, `FAILED_JOBS`, `STALE_JOBS`, `WORKER_WARNING`,
`RECONCILIATION_WARNING`, `STORAGE_WARNING` and `STORAGE_RECOVERY_REQUIRED`, as
applicable. Readiness failures
also appear there. Operational status is `error` when readiness is blocked,
`warning` when nonblocking incidents exist, and `healthy` otherwise. The public
endpoint exposes no job IDs, paths, database errors or account details.

Admin Overview displays **Serving traffic** separately from **Operational
health**, alongside the queue counts and a link to jobs. The authenticated admin
health endpoint retains full queue diagnostics, including its original job
severity and the new `queue.probeStatus`. Alert on operational incidents
independently of the routing probe. Do not cancel or delete a dead job merely to
make readiness succeed.

For example, one dead optional preview with healthy dependencies returns:

```json
{
  "ok": true,
  "checks": { "queue": "healthy" },
  "failures": [],
  "operational": { "status": "warning", "incidents": ["DEAD_JOBS"] }
}
```

This example omits the other unchanged checks. A storage mutation requiring
operator recovery also answers 200, with `STORAGE_RECOVERY_REQUIRED` in
`operational.incidents` and an error in `checks.storageMutations`.
