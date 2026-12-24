---
name: verify-staaash
description: "Verify Staaash through its web UI in a fresh Docker demo. Use it when a change needs proof that the real drive starts, accepts a user action, and keeps the result."
---

# Verify Staaash

Use this skill for a real web check of Staaash. The web container and worker
run from the current checkout. PostgreSQL and the file store are new for every
run.

The helper needs Bash, Docker, curl, OpenSSL, Node.js, and pnpm. On Windows,
run it from WSL. Each run builds its own image, which takes a minute or two.
The installed packages and the runtime around the app are kept in
`~/.local/share/staaash-qa/build-cache` for the next run, and removed a week
after their last use.
The helper uses Docker to choose free host ports, so it does not need `ss`.

The helper refuses to use the live `staaash` project. It creates a unique
project name, network, volumes, image tag, and Buildx builder. It uses fake
account data only. Never replace its project name with an existing one.

## Launch

Run these commands from the repository root:

```bash
RUN_ENV="$(.agents/skills/verify-staaash/run-demo.sh launch)" &&
  .agents/skills/verify-staaash/run-demo.sh doctor "$RUN_ENV"
```

If `launch` fails, it prints no path and `RUN_ENV` is empty. Stop there. An
empty value in a container filter or an address matches other apps.

`launch` builds the image and starts PostgreSQL, the web app and the worker. The
web app runs the migrations before it listens, and the worker waits for them in
its own code, with no deadline. Launch checks the usable first-run page and that
the worker finished its first look for backups. The worker registers in the
database only after the first account exists. An empty instance reports `503`
readiness until its owner exists. After setup, `doctor` requires the ready endpoint to return
`200`. Launch binds the web port to `127.0.0.1` by default and prints a localhost
URL. Docker chooses the host port and the helper records it with `docker port`.

To share a run on the current Tailscale network, use:

```bash
RUN_ENV="$(STAAASH_VERIFY_SHARE=tailnet .agents/skills/verify-staaash/run-demo.sh launch)"
```

This mode needs the `tailscale` command. It binds the web port to both
`127.0.0.1` and the Tailscale IPv4 address, then prints both URLs. Devices on
the same tailnet can open the tailnet URL.

Before launch, read the host's CPU count and available memory. Set the six
resource variables to values that leave enough headroom for the host:

```bash
STAAASH_VERIFY_WEB_CPUS=1.0
STAAASH_VERIFY_WEB_MEMORY=1g
STAAASH_VERIFY_WORKER_CPUS=0.5
STAAASH_VERIFY_WORKER_MEMORY=512m
STAAASH_VERIFY_DB_CPUS=0.5
STAAASH_VERIFY_DB_MEMORY=512m
```

Export them for the launch command or prefix the command with them. If they
are unset, the helper uses the values above as fallbacks.

The first page is the empty-instance owner setup. The Drive step below creates
the fake owner through that page and finishes onboarding. This is the seed for
the run. The launch output and the generated `run-info.txt` file contain the
project name, image, selected bindings, assigned ports, URLs, and evidence
directory.

## Doctor

Run `doctor` before driving the app and again after the drive:

```bash
.agents/skills/verify-staaash/run-demo.sh doctor "$RUN_ENV"
```

It checks the exact Compose project, the three running containers, the image
tag, the published ports requested by the run, both health endpoints, the
worker's work since its current container start, and the auth session. Before
setup that work is the look for backups, and after it the database registration.
It rejects wildcard bindings such as `0.0.0.0` and `::`. Before setup, it checks that the first-run page is present. After `drive` it checks the fake
owner session from a scratch cookie file. It writes the check results to the
evidence directory.

If the project, image, port owner, or URL is wrong, stop. Do not drive a
container that this run did not create.

## Drive

Install the Playwright browser once before the first drive:

```bash
cd apps/web
pnpm exec playwright install chromium
cd ../..
```

If Chromium is missing, `drive` stops and tells you to run that command.

The helper uses the repo's Playwright dependency and the app's real user
selectors. It completes owner setup, opens the New menu, creates a folder,
reloads the Files page, and checks the saved folder in PostgreSQL with a
read-only query:

```bash
.agents/skills/verify-staaash/run-demo.sh drive "$RUN_ENV"
```

The mapped recipes live in `features/`. Start from a new run for each recipe.
Do not call internal service functions or test-only endpoints to make a state
change. Use the page and its normal controls.

## Evidence

The helper saves evidence under the run's separate evidence directory. It
keeps the directory when cleanup removes the demo:

- `01-first-run.png` shows the first-run page before the action.
- `02-files-ready.png` shows the drive after onboarding.
- `03-new-menu.png` shows the user opening New.
- `04-folder-draft.png` shows the folder name before saving.
- `05-folder-created.png` shows the new folder after saving.
- `06-folder-reloaded.png` shows the folder after a page reload.
- `drive.log` records the URL, fake account, folder, and exit result.
- `db-folder-check.txt` records the read-only database result.
- `trace.zip` records the browser actions and page state.
- `compose.log` and `compose-ps.txt` are written before cleanup.

The proof must show the user action and its result. A final screenshot alone
does not prove the action worked. A visible row plus the reload and database
read prove that the folder survived the request.

## Cleanup

Run cleanup after every drive, including a failed drive:

```bash
.agents/skills/verify-staaash/run-demo.sh cleanup "$RUN_ENV"
```

Cleanup uses only the saved project, container names, volumes, image tag, and
Buildx builder from that run. It removes the containers, named volumes,
network, image, builder, and scratch state directory. It does not remove any
other Docker object. It never stops containers by name pattern.

Cleanup does not remove the evidence directory. The helper prints its exact
path before it removes the scratch state. Save that path, then check the proof
after cleanup:

```bash
test -s "$EVIDENCE_DIR/drive.log"
test -s "$EVIDENCE_DIR/trace.zip"
test -s "$EVIDENCE_DIR/db-folder-check.txt"
```

## Helpers

The skill ships two executable helpers:

- `run-demo.sh` launches, diagnoses, drives, and cleans one isolated run.
- `drive-folder.mjs` is the Playwright journey called by `run-demo.sh drive`.

The normal invocation is:

```bash
RUN_ENV="$(.agents/skills/verify-staaash/run-demo.sh launch)"
.agents/skills/verify-staaash/run-demo.sh doctor "$RUN_ENV"
.agents/skills/verify-staaash/run-demo.sh drive "$RUN_ENV"
.agents/skills/verify-staaash/run-demo.sh doctor "$RUN_ENV"
.agents/skills/verify-staaash/run-demo.sh cleanup "$RUN_ENV"
```

Update this skill when routes, selectors, startup, or user journeys change.
