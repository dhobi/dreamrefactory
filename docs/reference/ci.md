# Continuous integration

*Prerequisite: [Tests](tests.md) — which suite covers what.*

Every suite this project has runs on a pull request, but not on the same
machine, and the split is forced by one fact: **the suites read the original
game files.** A `gamefiles/` copy is a ~7 GB CD rip. It is gitignored, it will
never be in the repository, and so no GitHub-hosted runner can ever open it.

| | Suites | Tests | Runs on |
|---|---|---|---|
| **without the rip** | everything not excluded | pass or skip, ~8 s | GitHub's machines — any pull request, forks included |
| **needs the rip** | the exclusion list below | fail without it | the self-hosted runner, same-repo branches only |

The portable job is `npm run test:portable`, which sets `NO_GAMEFILES=1`. The
suites that fail without a rip are Titanic's, and `taoot/vitest.config.ts` drops
them when the variable is set (`NEEDS_THE_RIP`); a package that grows one
honours the same variable in its own config. The list is an
**exclusion**, so a suite added later runs on GitHub's machines by default and,
if it needs the rip, fails loudly and gets added to the list. An inclusion list
would skip it in silence.

Everything else builds its own fixtures with
[the write path](../engine/formats/README.md#writing-one-back) instead of
reading the game, which is why it travels — including all of `engine/tests/` and `site/tests/`, plus the suites that
[skip](tests.md#dust-s-suites-—-dust-tests) rather than fail without a disc.

The rip-reading suites fail rather than skip on purpose — `text.ts` asserts that
it found language trees, because a suite that silently checks nothing lets the
table rot behind a green tick.

## What a change decides for itself

One thing in `tests.yml` looks at the diff: **which games' machine suites run**. The
automatic suite is not filtered, for arithmetic reasons. Measured on the run that merged #333, the job is
168 s: about 80 s of checkout, rip-linking and `npm ci` that no filter can touch,
~15 s of automatic suite, and **73 s of Titanic's machine suites, which belong to one game**. So
a change confined to Dust's package would pay 73 s for Titanic's route and gain
nothing, while filtering the suite would save a fifth as much and risk the one
failure this repository cannot afford — a change landing green with its tests
unrun.

The rule is deliberately blunt. Only a diff confined to GAME PACKAGES — or to
prose — narrows anything; `engine/`, `site/`, `tools/`, a root config, a workflow
or anything else runs every game, because everything depends on those. A change
confined to Skull Cracker's package runs Skull Cracker's machine suites and no
other game's.

Prose is dropped before any of that: a machine suite drives the rip and asserts a
recorded trace, and neither is reachable from `docs/` or from markdown anywhere.
Whatever does read those — the front-door and manifest suites walk the tree — is
in the automatic suite, which is never filtered. Measured over the last forty
commits on master, three were prose alone and three were confined to a game
package, so this narrows six of forty and leaves the rest unchanged.

And it decides rather than skips. A `paths:` filter that skips the job would make
the required status check never report, and a pull request waits on that forever
with every job green (see the note on the `full` job's name).

Each game is a step of its own ("Titanic machine suites", "Dust machine suites",
and so on for every game), and a change that cannot reach a game shows its step as
skipped.

## The workflows

| Workflow | Trigger | What |
|---|---|---|
| [`tests.yml`](https://github.com/dhobi/dreamrefactory/blob/master/.github/workflows/tests.yml) | every PR, push to master | `portable` and `lint` on GitHub's machines ([lint](#lint)); `full` (whole auto suite + every package's playthrough) self-hosted, and in it Skull Cracker's, Timelapse's, RedJack's, Lunicus's and Jump Raven's machine suites — each game stood up headless on its rip ([Skull Cracker's](../skullcracker/verification.md), [Timelapse's](../timelapse/README.md#machine-suites), [RedJack's](../redjack/README.md#machine-suites), [Lunicus's](../lunicus/README.md#machine-suites), [Jump Raven's](../jumpraven/README.md#machine-suites)). The `full` job's NAME is a required status check — renaming it blocks every PR |
| [`browser.yml`](https://github.com/dhobi/dreamrefactory/blob/master/.github/workflows/browser.yml) | nightly from 02:17 Swiss time, manual, or a `full-run-<game>` label on a PR | that game's browser suite — ~39 min for Titanic's, because it costs what the game costs |
| [`docs.yml`](https://github.com/dhobi/dreamrefactory/blob/master/.github/workflows/docs.yml) | push to master under `docs/` | publishes this site to `/dreamrefactory/docs/`, over the same FTP mirror the builds use. Not versioned against a game — [why](deploy.md#the-documentation-is-not-a-release) |
| [`coverage.yml`](https://github.com/dhobi/dreamrefactory/blob/master/.github/workflows/coverage.yml) | nightly 01:17 Swiss time, manual | every suite of every game with V8 coverage on, self-hosted, and the badges on the README — [coverage](#coverage) — then the [SonarQube Cloud](#sonarqube-cloud) analysis. Not a check: it gates nothing |
| [`sonar.yml`](https://github.com/dhobi/dreamrefactory/blob/master/.github/workflows/sonar.yml) | every push to master, manual | the [SonarQube Cloud](#sonarqube-cloud) analysis of master with the last nightly's coverage report, on GitHub's machine, so the Sonar badges follow each merge. Not a check |
| [`human-controlled.yml`](https://github.com/dhobi/dreamrefactory/blob/master/.github/workflows/human-controlled.yml) | every push to master, weekly, manual | the README's Human/AI badge — [human-controlled](#human-controlled). Not a check |
| [`deploy.yml`](https://github.com/dhobi/dreamrefactory/blob/master/.github/workflows/deploy.yml) | a `site-v*`, `taoot-v*`, `dust-v*`, `timelapse-v*`, `skullcracker-v*`, `redjack-v*`, `lunicus-v*` or `jumpraven-v*` tag, or manual | builds that one package and uploads it — a tag naming none of the seven is an error rather than a default. [Releasing and deploying](deploy.md) |

The browser suite is off the per-PR path deliberately. Add a
**`full-run-<game>`** label — `full-run-taoot`, `full-run-dust`,
`full-run-skullcracker` — to pull that game's in for that PR. The label names the
package directory and nothing else: the workflow reads the game out of it and
derives the rest (which rip to link, which Vite config to serve, which package
the suite is a script of), so a game added later needs a label rather than an
edit. Two games labelled on one PR are two runs and do not cancel each other.

## Coverage

`npm run coverage` ([`tools/coverage.mts`](https://github.com/dhobi/dreamrefactory/blob/master/tools/coverage.mts))
runs every package's automatic suites and every game's machine suites in one
vitest run with V8 coverage on
([`vitest.coverage.config.ts`](https://github.com/dhobi/dreamrefactory/blob/master/vitest.coverage.config.ts)),
and sums what ran by directory: the engine's `src/` without `web/`, which is the
browser shell a node suite can mostly not reach, and each game's own `src/`,
measured by every suite that runs it. The numbers are lines, and a file nothing
loads counts, at 0. The table lands in `coverage/summary.md`.

A game's badge is its own `src/` and nothing else, so it reads differently for
the two kinds of game. Lunicus, Jump Raven and Skull Cracker are ported from
their executables, and their `src/` is the game. Titanic, Dust, Timelapse and
RedJack are run by the engine's interpreter: their game is their data and the
engine, which is where their suites count, and their `src/` is mostly the page
around it, which a node suite does not reach.

[`coverage.yml`](https://github.com/dhobi/dreamrefactory/blob/master/.github/workflows/coverage.yml)
does the same every night at 01:17 Swiss time (about twenty minutes, too long to hold
the one runner on every merge), on the runner that holds the rips, and
force-pushes the badge files — one [shields.io endpoint](https://shields.io/badges/endpoint-badge)
JSON a badge, `coverage-<key>.json` — to the `badges` branch as a single commit.
The README's badges are `img.shields.io/endpoint?url=` that file's raw URL, so a
new number shows a few minutes after the run, once shields' and GitHub's caches
turn over, and are at most a day behind master. A run with a failing suite
publishes nothing, and it runs everything rather than the games a change
reaches, so a badge is always a whole run's. `gh workflow run coverage.yml`
runs it now.

## human-controlled

The README's Human/AI badge asks a different question from the coverage and Sonar
ones: not how good the code is, but whether an AI-built project is under human
control. [`dhobi/human-controlled`](https://github.com/dhobi/human-controlled)
reads that from the repository's own history over its last 90 days — whether a
policy says how AI is used ([collaboration.md](../collaboration.md) is the one it
finds), whether changes land through PRs, are small enough to review, are
reviewed by someone other than their author, and whether the machine checks gate
them. Its README has the checks, their weights and the verdicts.

[`human-controlled.yml`](https://github.com/dhobi/dreamrefactory/blob/master/.github/workflows/human-controlled.yml)
runs it after every merge and on Monday mornings, on GitHub's machine with the
workflow's own token, and force-pushes the one badge file, `badge.json`, to the
`human-controlled` branch as a single commit. Its own branch rather than
`badges`, which coverage.yml replaces whole every night. The run's summary page
has the full report.

## Lint

`npm run lint` runs ESLint with the SonarJS rules SonarCloud gates a pull
request on, so a finding turns up before the push instead of after a CI run.
`eslint.config.js` sorts them three ways: errors for mechanical defects (an
unused import, a dead store, a block without braces), warnings for shape
(cognitive complexity, nesting, regexes that can backtrack), and off for the
repository's own idioms and for the security rules SonarCloud keeps as hotspots
for a person to review. The file says why each rule is where it is.

The `lint` job in `tests.yml` lints the files a pull request changes and fails
on errors only, so code a change does not touch never blocks it. A push to
master lints the whole tree.

## SonarQube Cloud

[SonarQube Cloud](https://sonarcloud.io/project/overview?id=dhobi_dreamrefactory)
analyses master as the last step of that same nightly run, and reads the LCOV
report the run has just written (`coverage/vitest/lcov.info`), so coverage is
measured once. Sonar's figure is not the badges' figure all the same: a badge
counts lines, and Sonar's Coverage counts lines and branches together (lines
run plus branches taken, over lines plus branches), so it reads lower whenever
branches lag lines; its Line Coverage is the badges' number. Between nightlies,
`sonar.yml` scans master after every merge, on GitHub's machine, with the report
the last nightly kept as an artifact (`lcov`, fourteen days): the badges follow
the merge, and the coverage figure stays last night's rather than going blank.
`gh workflow run sonar.yml` runs it by hand.
[`sonar-project.properties`](https://github.com/dhobi/dreamrefactory/blob/master/sonar-project.properties)
says what it looks at: the code that ships, not the suites, the hand-run tools
or generated tables. It also leaves out of the coverage figure what the coverage
run does not measure (the browser shell, the site, the bedsit), which it would
otherwise count as untested.

It needs two things set outside the repository: a `SONAR_TOKEN` secret (a token
from the project's Administration → Analysis Method page), and Automatic
Analysis switched off on that page, since Sonar refuses a CI scan while it is
on. A pull request from this repository gets the scan alone, as `tests.yml`'s
`sonar` job, without coverage: measuring it there would mean the whole
coverage run per change. The job leaves every file out of coverage
(`sonar.coverage.exclusions=**/*`), so the gate's coverage condition has no lines
to judge; without that, Sonar counts a file with no report as 0% covered. A fork's pull
request is not scanned, since it cannot read the token.

The rules the code breaks on purpose are switched off in that same file
(`sonar.issue.ignore.multicriteria`), each with its reason beside it: Unicode
string methods on strings that are bytes, awaits that must run in order, `void`
on a promise left unawaited on purpose, `| 0` as the original's integer
conversion, the complexity of a function that ports one routine of an original
executable, Skull Cracker's exported game state, `Math.hypot` (which rounds
differently from the original's square root), type aliases that name a
meaning, and, in single files, the bedsit geometry builder's corner
parameters, `.dataset` where the suites' DOM misreads it, top-level await in
the games' boot modules, the speedrun panel's contrast over a backdrop Sonar
cannot see, `tabindex` on the collection's box and booklet, and the two
`!important` rules that must beat every other. Nothing is marked in the
code (`NOSONAR`) or accepted in Sonar's UI: a finding is fixed, or its rule is
switched off there, where a pull request can see the decision.

Every workflow installs with `npm ci --ignore-scripts`, so no dependency's
install script runs on a runner. Nothing here needs one: our packages declare
none, and the two dependencies that do (esbuild and fsevents) work without
theirs. Playwright is run as `node_modules/.bin/playwright`, never through
`npx`, which could fetch a package that is not in the lockfile.

## Setting the runner up

```bash
tools/setup-runner.sh /srv/taoot/gamefiles
```

That downloads the pinned runner (checksum-verified), registers it against this
repository with the label **`dreamrefactory-gamefiles`**, records the rip's path in the
runner's `.env` as `TAOOT_GAMEFILES`, warms Playwright's Chromium, and installs
the runner as a service. Pass `--no-service` to run it in the foreground
instead.

Self-hosted runners are **free on every plan**, private repositories included,
and they consume none of the 2,000 GitHub-hosted Actions minutes.

**The runner version has a floor.** Every `actions/*` step in these workflows is
on the majors that run under Node 24 — `checkout@v7`, `setup-node@v7`,
`upload-artifact@v7` — because GitHub is retiring the Node 20 runtime, and a
node24 action needs a runner of **2.327.1 or newer**. A runner under the floor
does not warn — it fails at the first `actions/checkout` of the job — so
`tools/runner/runner.env` must never be pinned below that.

**The runner updates itself**, as GitHub's own machines do. GitHub stops sending
jobs to a runner a few releases behind it — the log says *Runner version vX is
deprecated and cannot receive messages*, the listener exits 0 and the container
restarts into the same refusal for ever. The container once registered with
`--disableupdate` and that is how its 2.337.0 image ended. Now it does not: an
update is offered to an idle runner, never in the middle of a job, and the
runner restarts on the new version by itself. The version in `runner.env` is
only where a fresh container or install starts; bumping it and rebuilding the
image is optional, and saves that first download. A rebuild IS needed when the
Playwright version changes (see `runner.env`).

### On a machine of its own

The usual case — the runner belongs on a box that is always on, not on a
laptop, because the nightly runs need it awake from 01:17 to about 06:00 Swiss
time.

**That host needs no clone.** The runner makes its own checkout under `_work/`
on every run, so a clone beside it would only go stale. Two things have to be there: the runner and the rip.

```bash
# 1. the rip — anywhere OUTSIDE the runner's directory, so no checkout can
#    clean it. ~7 GB, once.
rsync -a --info=progress2 gamefiles/ runner-host:/srv/taoot/gamefiles/

# 2. the script, on its own
scp tools/setup-runner.sh runner-host:~

# 3. a registration token, minted here, valid one hour, single use
gh api --method POST repos/dhobi/dreamrefactory/actions/runners/registration-token --jq .token

# 4. on that host
ssh runner-host
chmod +x ~/setup-runner.sh
./setup-runner.sh /srv/taoot/gamefiles --token PASTE_TOKEN_HERE
```

`--token` exists so the runner host never needs `gh` installed or a login on
it. If it happens to have both, drop the flag and the script mints its own.

What that host needs: **node 22+**, npm, curl, tar, and about 5 GB free beyond
the rip for the checkout, `node_modules` and Chromium. Headless is fine — the
browser suite runs Chromium headless, and `--with-deps` pulls the system
libraries it wants. The script checks the Node version and warns about the disk
before it registers anything.

Worth doing once the rip is over: make it unwritable to the runner's user, since
every suite only ever reads it.

```bash
sudo chown -R root:root /srv/taoot/gamefiles && sudo chmod -R a-w /srv/taoot/gamefiles
```

Then confirm from anywhere:

```bash
gh api repos/dhobi/dreamrefactory/actions/runners \
  --jq '.runners[] | {name, status, labels: [.labels[].name]}'
```

`status: "online"` and a `dreamrefactory-gamefiles` label is the check — the
workflows select that label, not a hostname, so a replacement machine needs no
change here.

The Playwright warm-up is skipped when the script runs without a checkout beside
it. That is harmless: `browser.yml` installs Chromium itself, so the first
nightly run is a few minutes longer and no later one is. The warm-up
deliberately refuses to run bare `npx --yes playwright`, which would fetch a
newer browser than the one the suite pins.

### The rips are linked in, never copied

One rip per game package: each game's Vite config resolves `gamefiles/` inside
its own root, so Titanic's tree goes to `taoot/gamefiles` and Dust's disc to
`dust/gamefiles`. The runner's `.env` names both.

Titanic's is **required**. Dust's automatic suites skip the disc rather than
failing without it (`dust/tests/` passes with no rip present), but Dust's
machine suites (`dust/vitest.machine.config.ts`) do NOT skip: a run that
reports its rungs passed having played none is the one result they exist to
prevent. So an unset `DUST_GAMEFILES` is only a warning for the automatic
suites, and a hard failure, from the "Dust machine suites" step, for any change
that touches `dust/`. The same holds for every game: a machine-suites step that
runs without its rip fails with an error rather than skip.

Set it beside `TAOOT_GAMEFILES` in the runner's own `.env` — not in GitHub; no
secret and no repository variable is involved — and restart the service, which
reads that file at startup:

```bash
echo 'DUST_GAMEFILES=/srv/dust/gamefiles' >> .env   # in the runner's directory
sudo ./svc.sh stop && sudo ./svc.sh start
```

The path it names must hold the two directories the suites resolve inside it:
`dustcd/` (the CD) and `save/` (the `.rtd` files the playthrough is checked
against).

`tests.yml`'s `full` job and `coverage.yml` both run
[`tools/runner/link-rips.sh`](https://github.com/dhobi/dreamrefactory/blob/master/tools/runner/link-rips.sh)
after the checkout, which does, for each game:

```yaml
- uses: actions/checkout@v7
- run: |                                        # AFTER the checkout
    ln -sfn "$TAOOT_GAMEFILES"        taoot/gamefiles
    ln -sfn "$DUST_GAMEFILES"         dust/gamefiles
    ln -sfn "$SKULLCRACKER_GAMEFILES" skullcracker/gamefiles
    ln -sfn "$TIMELAPSE_GAMEFILES"    timelapse/gamefiles
    ln -sfn "$REDJACK_GAMEFILES"      redjack/gamefiles
    ln -sfn "$LUNICUS_GAMEFILES"      lunicus/gamefiles
    ln -sfn "$JUMPRAVEN_GAMEFILES"    jumpraven/gamefiles
    ln -sfn "$KITCHEN_GAMEFILES"      kitchen/gamefiles     # after mkdir -p kitchen
```

Titanic's is required; the others are warnings, because those suites skip a
missing rip rather than failing on it (Dust's playthrough excepted, above).

*My Disney Kitchen* (DreamFactory 5, 1998) is the one rip with no game package
behind it. Only engine tests read it, for the v5 features no shipped game here
uses, so `link-rips.sh` creates `kitchen/` before linking `kitchen/gamefiles`.

The link must come after the checkout: `actions/checkout` cleans with
`git clean -ffdx`, and `-x` deletes *ignored* files too, so a link made before
the checkout is gone by the time the tests run. Remaking it costs nothing; the
8 GB never moves.

`browser.yml` links ONE rip — the game it was dispatched for. It names no game
anywhere: `<GAME>_GAMEFILES` follows from the `game` input, so adding a game
there is a label rather than an edit.

**Every game has a variable and a volume, and `tests.yml` links every one.**
Timelapse's must hold all four discs (`TLAPSE1`–`TLAPSE4`) and `save/`: its
machine suites play the whole game, and the last world is on the fourth.

Do not add a new game's volume before its rip is on the host: a bind mount of a path
that does not exist does not fail, it makes Docker CREATE it, empty and
root-owned, and an empty rip is harder to diagnose than a missing one. The
opposite mistake — a variable set but its volume left out — names a path that
exists on the host and not in the container, and `browser.yml` reports
**"SKULLCRACKER_GAMEFILES (/srv/skullcracker/gamefiles) is not a directory — set
it in the runner's .env"**, pointing at the one file that is already right.
Check <span v-pre>`docker inspect <container> --format '{{range .Mounts}}...'`</span>,
not the `.env`.

<!-- v-pre, because VitePress compiles the rendered HTML as a Vue template and
     `{{ ... }}` is an interpolation even inside a code span: without it the
     build throws "Cannot read properties of undefined (reading 'Mounts')". -->

### The runner is called `dreamrefactory-runner`

The older name is `taoot-runner`, from when the repository was `taoot-web`. The
unit file, the image, the container and the default runner name all use the new
name; **the `TAOOT_GAMEFILES` variable does not** — it names Titanic's rip, not
the runner, and `taoot/tools/gamefiles.ts` reads it under that name.

The label is `dreamrefactory-gamefiles` (formerly `taoot-gamefiles`). **A label
rename has two halves deployed by different hands**: `runs-on:` changes when a
pull request merges, and a runner's labels change when the container is
redeployed. Change either alone and every job queues forever against a label
nothing answers to. Rename in two passes: give the runner BOTH names, move
`runs-on:` once a runner answering to the new one is online, then drop the old
name from these files.

Upgrading an existing box: stop and disable the old unit before enabling the new
one. Two runners registered for one repository both take jobs, and which one gets
a given job is a race.

### The dev server does not get port 5175

The browser suite drives a live server and does not start one, so `browser.yml`
starts it — on **5199**, with `--strictPort`, and reachable through `APP_URL`.
Two reasons it must not be 5175, which is Titanic's own port and the driver's
default:

- the runner shares a machine with a person, and 5175 is where their own
  `npm run dev -w taoot` lives;
- without `--strictPort`, Vite hops to the next free port and the suite would
  quietly test *their* working tree instead of the checkout.

It has to be the **dev** server, not `vite preview`: the `/gamefiles` middleware
is a `configureServer` hook (`tools/vite-gamefiles.ts`), which preview never
runs. It is started with `--config taoot/vite.config.ts`, because the play page
is served from Titanic's root and no other. Cleanup kills the
recorded pid — never `pkill -f vite`, which on a shared machine takes the
owner's server with it.

## The rip's directory must be named `gamefiles`

A constraint, not a convention; getting it wrong fails exactly one test.

`gamefilesRoot()` in `taoot/tools/gamefiles.ts` is `process.env.TAOOT_GAMEFILES`
falling back to `taoot/gamefiles` resolved from that file — not from the working
directory, because the two differ (`npm test` runs from the repository root, a
build from `taoot/`). **The project already reads that variable**, so the
harness enumerates
the shipped saves at whatever real path it names, and `SHIPPED_SAVE` in
`taoot/src/save-seed.ts` matches them on a literal `gamefiles/` segment:

```js
const SHIPPED_SAVE = /(?:^|\/)gamefiles\/(?:[^/]+\/)*save\/(.+\.ti)$/i;
```

Point it at `/srv/taoot-gamefiles` and the regex sees `taoot-gamefiles/` — the
`gamefiles` is preceded by a hyphen, not a slash — so it matches nothing and one
test fails on its own:

```
the dev-server manifest's shipped saves are all recognised for seeding
  → manifest=109 matched=0
```

So use `/srv/taoot/gamefiles`. Both `setup-runner.sh` and the container's
entrypoint check the basename and refuse to start otherwise, rather than leave
it to one red assertion in `savegame.ts`.

## The runner in a container

Everything for it is in
[`tools/runner/`](https://github.com/dhobi/dreamrefactory/tree/master/tools/runner).

```bash
docker build -f tools/runner/Dockerfile -t dreamrefactory-runner .   # from the repo root
```

Or take the published one, which is the same bytes — `danielhobi/dreamrefactory-runner`,
public, tagged both `latest` and by runner version:

```bash
docker pull danielhobi/dreamrefactory-runner:2.338.2
```

It carries no game files and no registration, so there is nothing in it that is
not in this directory. Pulling costs 1.2 GB compressed against a ~2.4 GB pull
from Microsoft if you build instead; the reason to prefer it is a pinned set of
bytes rather than speed. If you do pull it, `dreamrefactory-runner.service` passes
`--pull=never` on purpose — change that to `--pull=always` only if you want a
restart to pick up a newly published image, which also means a rebuild can
change what runs without you asking.

The image is built on `mcr.microsoft.com/playwright:v1.61.1-noble`, whose tag
**must** equal the Playwright version in `package-lock.json` — the browsers come
from the image, and a mismatch means the suite drives a browser it was never
recorded against. `runner.env` holds that pin, the runner version and its
checksum, and is shared with `setup-runner.sh` so the two cannot drift.

Three things are deliberately absent from the image:

- **the game files.** A 7 GB rip in an image layer would be copied into every
  rebuild, and one `docker push` would publish copyrighted material. It is a
  read-only bind mount, which makes that mistake impossible rather than
  unlikely.
- **any registration.** `config.sh` runs at start-up, so the image holds no
  credential and no identity, which also allows one registration per job.
- **a clone of the repository.** The runner checks out its own copy per job.

### One job per container

The entrypoint registers with `--ephemeral`: the runner takes exactly one job,
de-registers, and the container exits. A supervisor starts the next one. This
stops a job leaving anything behind for its successor — no files, no stray
process, no half-installed dependency.

Because each start needs a fresh registration token and those live one hour, an
unattended runner cannot be handed one at setup. It needs `GITHUB_PAT` (a
fine-grained PAT with *Administration: Read and write* on this repository) to
mint them per start. `RUNNER_TOKEN` covers a single manual start with no PAT on
the box, but such a container will not survive a restart.

Two supervisors, and they are **not** equivalent:

| | What restarts | Isolation between successive jobs |
|---|---|---|
| [`compose.yml`](https://github.com/dhobi/dreamrefactory/blob/master/tools/runner/compose.yml) | `restart: always` restarts the container, **reusing its writable layer** | from the host, yes; from the previous job, no |
| [`dreamrefactory-runner.service`](https://github.com/dhobi/dreamrefactory/blob/master/tools/runner/dreamrefactory-runner.service) | `docker run --rm`, a **brand new container** each time | complete — a pristine filesystem per job |

Use the systemd unit if you want the stronger property; compose is the quick
way to try it.

### Under Portainer

[`portainer-stack.yml`](https://github.com/dhobi/dreamrefactory/blob/master/tools/runner/portainer-stack.yml)
is the same service adjusted for a web-editor stack. *Stacks → Add stack → Web
editor*, paste it, and add one environment variable underneath:

```
GITHUB_PAT = github_pat_...
```

Keeping the PAT in Portainer's variables box rather than in the stack text is
why the file reads it as `${GITHUB_PAT}` — the value stays out of the stack
definition and out of git.

Three things differ from `compose.yml`, and each is a thing Portainer cannot do:

- **no `build:`** — there is no checkout to build from, so it pulls
  `danielhobi/dreamrefactory-runner:latest`, so a rebuilt image is one
  *re-pull and redeploy* away, with no edit to the stack;
- **no `env_file:`** — that wants a file beside the compose file, which a
  web-editor stack has not got;
- **`RUNNER_EPHEMERAL=0`** — the container stays up and takes job after job.
  In ephemeral mode the runner exits after *every*
  job, and Portainer draws that as a container restarting every few minutes,
  which at a glance is indistinguishable from a crash loop. Staying up trades
  the pristine-filesystem-per-job property for a supervisor display that means
  something.

The trade costs little: `actions/checkout` still runs
`git clean -ffdx` at the start of every job, so what carries between jobs is the
npm cache and anything a job wrote outside the workspace. Set
`RUNNER_EPHEMERAL: "1"` if you would rather have the isolation and read the
restarts as normal.

The stack assumes **standalone Docker**. Under Swarm, `mem_limit` and `cpus`
have to be rewritten as `deploy.resources.limits`.

Portainer puts it one click away, but **do not mount `/var/run/docker.sock`**
(see below).

The PAT goes in a root-owned `0600` file — `/etc/dreamrefactory-runner.env` for systemd,
`tools/runner/runner.secret` for compose. The latter is gitignored by pattern
(`/tools/runner/*.secret`), because a token that can register runners must never
be committable.

### What the container gives up

`cap_drop: ALL`, `no-new-privileges`, a non-root `runner` user, the rip mounted
`:ro`, memory and CPU ceilings so a runaway job cannot take the host down, and
`shm_size: 1g` because Playwright needs more than Docker's default 64 MB.

**No docker socket, ever.** Mounting `/var/run/docker.sock` hands any job root on
the host and makes every other line here decorative.

## Who can make this runner execute code

The answer is not about the runner itself: **the runner runs whatever this
repository's workflows tell it to, so the question is who can write to the
repository.**

| Who | Can they run code on it? |
|---|---|
| You | yes — that is the point |
| Anyone with push access | yes. The collaborator list *is* the access list |
| A fork's pull request | **no.** Both rip-reading jobs require `head.repo.full_name == github.repository` |
| A stranger, while the repo is private | no — they cannot see it, let alone open a PR |
| Someone who steals the PAT | they can register *their* machine as a runner for this repo, and read it. They cannot execute on yours. Still: treat it as a repo-admin credential |

Two things that are **not** protections, and are easy to mistake for them:

- **Labels are not a boundary.** Any workflow in the repository can target
  `self-hosted`. What keeps a fork out is the `if:` guard in the job, not the
  label.
- **"Require approval for first-time contributors"** — the default — is weaker
  than it sounds: one merged typo fix makes someone permanently trusted. Use
  **all external contributors**.

## What the plan does and does not give you

Running the tests on a pull request is free. **Requiring them to pass before a
merge is not**, while the repository is private:

```
GET /repos/dhobi/dreamrefactory/branches/master/protection
GET /repos/dhobi/dreamrefactory/rulesets
→ 403 "Upgrade to GitHub Pro or make this repository public to enable this feature."
```

So on Free + private the checks are advisory: a red X you can see and merge past
anyway. Two ways to get the hard gate — GitHub Pro, or **make the repository
public**, which enables branch protection and rulesets at no cost.

## Going public, and the one setting this changes

Public is what makes required checks free. It also makes the self-hosted runner
dangerous, because a fork's pull request is untrusted code and the machine it
would run on holds the rip. GitHub's guidance is blunt: *"we recommend that you
only use self-hosted runners with private repositories."*

Three things keep the pairing safe, and only two of them are in this repository:

1. **The rip-reading jobs refuse fork pull requests.** Both workflows guard on
   `github.event.pull_request.head.repo.full_name == github.repository`. A fork
   gets the `portable` job, which needs no rip and holds no secrets.
2. **No secrets reach those jobs**, and `permissions: contents: read`.
3. **The setting you must make by hand**, the day the repository goes public:
   *Settings → Actions → General → Approval for running fork pull request
   workflows from contributors →* **Require approval for all external
   contributors**. The default, *first-time* contributors only, is weaker
   (see above).

Never add `pull_request_target` to a workflow that checks out the PR head. That
combination hands a fork write-scoped credentials on your machine, and it is the
most common way self-hosted runners get compromised.

## Adding a test that reads the rip

Add it and let it fail. A new file runs in `portable` by default, and if it
opens `gamefiles/` it fails there loudly — then add its name to the exclude glob
in `tests.yml`. The list is written as the *inverse* (the suites that need the
rip) so that a missed entry fails visibly rather than going silently untested.

Dust's automatic suites make the other bargain and **skip** without a disc. Its
machine suites do not, by design: a suite that runs for a change that reaches
the thing it checks must not be able to report a pass it did not earn.

Back to the [reference index](README.md).
