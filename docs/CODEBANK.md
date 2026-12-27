# Codebanks

A codebank is one private repository per product. Its `main` branch is the healthy base product in every stack it supports. Each ticket lives on its own branch, `<type>/<ID>`, which adds to `main` and is never merged into it:

- a **feature** (`feature/LIB-1`) adds a feature
- a **bug** (`bug/LIB-2`) puts a bug in, then fixes it
- a **hotfix** (`hotfix/LIB-7`) puts a production-style bug in, then fixes it

Learners get the starter: `main` merged with the branch, minus the ticket's fix. The answer keeps the fix. Older codebanks keep problems on `main` instead ([Problems on main](#problems-on-main)).

Codebanks live in the `reneplane` GitHub organisation, named `codebank-<id>`. Locally they sit in a `codebanks/` folder next to the service repositories: the layout that `--codebanks ../codebanks` (README) and the engine README's commands expect. `reneplane-local codebank check` enforces everything on this page.

**Starting one.** Run `reneplane-local codebank new` and answer its questions: the product's name, the folder, the frontend, and one or more backend + database pairs (only combinations in `src/codebank/stacks.ts`; `reneplane-local codebank stacks` lists them). It copies the Notes template (`templates/` in this repository): a tiny notes list with pinning, on each stack you pick, and an example problem (NOTE-1). Then it makes the first commit, offers to run the full check, and offers to create the private GitHub repository. The template passes `codebank check` from its first commit (CI proves it on every change to the templates). Replace Notes with your product and keep the structure. Every question has a flag for unattended runs (`--name`, `--stack`, `--check`, `--github`, `--yes`); `codebank init` is the bare template copy without git, check or GitHub. Stacks with templates: `node-postgres`, `python-postgres`, `java-mysql`, `dotnet-sqlserver`; others follow [ADDING-A-STACK.md](ADDING-A-STACK.md), then get an entry in `src/codebank/stacks.ts`.

## Layout

```
codebank-shopkart/
├── codebank.yaml                     the product, its stacks, shared folders, the seed
├── shared/frontend/                  copied into every stack's learner tree as frontend/
├── shared/seed/seed.json             one seed for every stack, generated into each engine's SQL
├── stacks/<stack-id>/                one stack's healthy product, laid out as the learner sees it
│   ├── .reneplane/workspace.yaml     how Reneplane Local runs it on a learner's computer
│   ├── .reneplane/grade.yaml         how the grader builds and runs it (never shipped to learners)
│   └── backend/ db/ README.md …
├── problems/<ID>/                    on the ticket's own branch (on main only for problems on main)
│   ├── problem.yaml                  the problem: title, type, branch, allowed files, hidden suite
│   ├── brief.md                      the ticket the learner reads
│   ├── hidden/behaviours.mjs         hidden black-box checks (never shipped to learners)
│   └── <stack-id>/break.patch        a problem on main whose bug never existed in the history
├── history/<stack-id>/*.patch        the git log learners see (git format-patch series)
└── .github/workflows/reneplane.yml   checks on push and PR, compiles on release tags
```

**Stack ids are the variant ids learners pick:**

| Codebank | Stack ids |
|---|---|
| ShopKart | `node-postgres`, `python-postgres`, `java-mysql`, `dotnet-sqlserver` |
| SQL codebank | `postgres`, `mysql`, `sqlserver` |

## codebank.yaml

```yaml
format: 1
id: shopkart                     # the repo is reneplane/codebank-shopkart
name: ShopKart
description: Home goods for 40,000 customers.
stacks:
  node-postgres: { adapter: node, label: Node · Express · PostgreSQL, engine: postgres, seed: db/seed.sql }
  dotnet-sqlserver:
    adapter: dotnet              # node | python | java-maven | dotnet | sql
    label: .NET · ASP.NET Core · SQL Server
    engine: sqlserver            # postgres | mysql | sqlserver
    seed: db/seed.sqlserver.sql  # where the generated seed goes in this stack's tree
    template:                    # SQL Server only: the pool can't run migration tools
      run: dotnet tool restore && dotnet ef migrations script --idempotent --project ShopKart.Api --output "{{out}}"
      cwd: backend
    layers:                      # optional: learner paths whose layer the check would guess wrong
      database: [backend/ShopKart.Api/Data/**]
mounts: { frontend: shared/frontend }
seed: shared/seed/seed.json
```

## The Reneplane contract (every stack)

| Rule | Why |
|---|---|
| **Pinned runtime:** `.nvmrc` 22, `.python-version` 3.12, `<java.version>21`, `global.json` 10.x with `rollForward: latestFeature` | The same build on every computer and in the grader |
| **Locked dependencies:** `package-lock.json`, `uv.lock`, pinned `pom.xml` versions, `packages.lock.json` | Repeatable installs, and the shared cache gets reused |
| **Config only from the environment:** `DATABASE_URL`, `PORT`, `ConnectionStrings__Default` | The agent injects the database and ports. Hard-coded hosts and ports fail the check |
| **Migrations committed, with the stack's own tool:** plain SQL, Alembic, Flyway, EF Core | Fixes that change the schema must be migrations |
| **Seed from `seed.json`** | One seed for all stacks |
| **`GET /api/health`** | The agent knows when the backend is ready |
| **Tests write JUnit XML (or TRX)** | One parser for every stack |
| **Visible tests in the stack; hidden checks in `problems/<ID>/hidden/`** | Hidden checks never ship |
| **No outside network calls at runtime** | Works offline, and in the grader's sealed network |
| **Boots from clean in under 3 minutes after install** | Learners aren't kept waiting |
| **`* text=auto eol=lf`, no symlinks or submodules, plain ASCII paths, no names differing only by case** | Windows, macOS and Linux all see the same tree |
| **The frontend's dev server reads its host and allowed hosts from the environment** | Cloud sessions serve it on a public host |

## Problems

### problem.yaml

```yaml
id: SHOP-142                       # on a ticket branch: the ID in its name
slug: shop-142-cancel-restock      # the platform's mission id
kind: app                          # app | sql
type: bug                          # bug | feature | hotfix; on a ticket branch: the type in its name
title: Cancelled orders never restore stock
difficulty: intermediate           # beginner | intermediate | advanced (easy, medium, hard are refused)
layers: [backend, database]        # frontend | backend | database: `codebank check` works it out from the fix
priority: P1                       # optional: P0-P3 (default: hotfix P0, bug P1, feature P2)
estimateMinutes: 60                # optional (default: beginner 30, intermediate 60, advanced 120)
skills: [Transactions, SQL migrations]
brief: brief.md
branch: bug/SHOP-142               # the learner's branch; on a ticket branch: that branch's name
preview: /orders/1042              # where the preview opens
minAgentVersion: 0.3.0
history:
  head: { message: "…", author: "Meera Iyer <meera@shopkart.example>", date: "2026-11-15T10:20:00+05:30" }
stacks:
  node-postgres:
    allow: [backend/src/**, backend/test/**, db/migrations/*.sql, frontend/src/**]
    expectFailing: [refuses to cancel an order that is not placed]   # optional
hidden: hidden/behaviours.mjs
# SQL problems also have:
# files: { answer.sql: "{stack}/answer.sql", expected.json: example-output.json }
# sql: { columns: [month, orders, …], orderMatters: true }
```

### One ticket is one branch

The branch is named `<type>/<ID>`: `feature/LIB-1`, `bug/LIB-2` or `hotfix/LIB-7`. One branch per ID. Its commits are marked by trailers, the last paragraph of the message:

| Commit | Trailer | What it holds |
|---|---|---|
| The bug (bug and hotfix only) | none | the code that puts the bug in; learners start with it |
| The tests | `Reneplane-Tests: <ID>` | the visible tests that should fail, and `problems/<ID>/` |
| The fix | `Reneplane-Problem: <ID>` | the code, migration and frontend change; one or more commits, after the tests |

Merge commits carry no trailer. A commit never carries both trailers. Other commits on the branch are fine: learners get them in the starter and the answer.

```sh
git switch -c hotfix/LIB-7 main
git commit -am "Lend without locking the copy row"                # the bug, unmarked
reneplane-local problem new                                       # problems/LIB-7/ from the branch's name
git add problems/LIB-7 backend/test/loans.test.ts
git commit -m "LIB-7: visible tests" --trailer "Reneplane-Tests: LIB-7"
git commit -am "Lock the copy row before lending" --trailer "Reneplane-Problem: LIB-7"
reneplane-local codebank check --problem LIB-7
```

**`problem new`** runs on the ticket branch and reads the ID and type from its name. It writes `problems/<ID>/problem.yaml` (id, type and branch filled in; it asks for the title and difficulty, or takes `--title` and `--difficulty`; every stack with a default allow list), `brief.md` (Steps to reproduce, Expected, Actual, Acceptance criteria) and a `hidden/behaviours.mjs` to fill in. It runs no git command and refuses any other branch or an existing folder.

**The branch name decides.** On `hotfix/LIB-7`, problem.yaml has `id: LIB-7`, `type: hotfix` and `branch: hotfix/LIB-7`, so the learner's branch is the author's. When a value is missing or different, `check` asks to write it (comments kept) and fails if you say no; in CI it fails. To reclassify a ticket, rename the branch (`git branch -m bug/LIB-2 hotfix/LIB-2`), run `check` on it, accept, and commit. The same goes for `layers`, which `check` works out from the files the fix changes (`--yes` accepts every change without asking).

**How the starter is built.** The answer is `main` merged with the branch (`git merge-tree`), so a later fix on `main` reaches every ticket. The starter is the answer with the ticket's fix commits taken back, newest first. A fix can't change `shared/seed/seed.json` yet: change it on `main`, or in the bug or tests commit, and keep its rows loadable on the starter's schema (none for a table or NOT NULL column the fix adds).

**Where the seed goes.** Everywhere a database is built for a ticket, it's the starting code's migrations, then the seed, then newer migrations (the learner's) on top of that data: on the learner's computer, in the grader, and in the visible tests. Only the agent knows which migrations are the starting code's (a ticket's fix adds some a learner writes again), so the generated seed names them in its second line:

```sql
-- Development data, generated from shared/seed/seed.json. Edit that file, not this one.
-- reneplane-seed-after: 0001_create_library.py
```

A learner tree gets its starter's list on both the starter and the answer side, so the seed is the same file in both and never in the reference patch. Every stack's test setup reads the line (python `backend/tests/database.py`, node `backend/test/helpers.ts`, java `TestDatabase.java`, dotnet `TestDatabase.cs`). A seed without the line keeps the old order (every migration, then the seed). Migrations run in the order of their numbers, and new ones must keep it: see [MIGRATIONS.md](MIGRATIONS.md).

**When something gets in the way.** If the branch conflicts with `main`, or a later commit changes the fix's lines, `check` says which: merge `main` into the branch and resolve it there.

**Never into `main`.** A ticket's trailer commits or `problems/<ID>/` on `main` fail the check, and CI refuses a pull request from a ticket branch into `main`.

**What the check reads.** Tickets are read from their branches as committed (local branches first, then `origin`'s), as CI builds the release. On a ticket branch, `main` is checked as committed too, and uncommitted changes get a warning: right after `problem new`, after editing the fix, or after `check` wrote into problem.yaml. Commit what `check` writes as a plain commit with no trailer (`git commit -m "LIB-7: problem.yaml" problems/LIB-7/problem.yaml`); a `Reneplane-Tests` commit after the fix fails.

**Branches it leaves out.** Every branch under `feature/`, `bug/` and `hotfix/` is read, locally and on `origin`, not only those `problem new` ran on. One whose name isn't `<type>/<ID>` (a scratch copy such as `feature/LIB-7-try2`, a typo such as `feature/LIB7`, a teammate's `origin/hotfix/fix-login`) is left out with a warning, so a ticket with a mistyped branch never drops out of a release unnoticed. Rename it (`git branch -m`), delete it, or leave it.

### Tickets that build on other tickets

Branch from a finished ticket (`git switch -c feature/LIB-4 feature/LIB-3`), or merge one in (`git merge feature/LIB-3`, or `git pull origin feature/LIB-3`). Nobody writes the dependency down: every other ID in a trailer in `git log main..<branch>` is one, so LIB-4's starter holds LIB-3's finished code. The release stores all of them (`needs`); the Missions card shows the direct ones ("Builds on LIB-3"). Branch names never say what a ticket builds on.

| `check` finds | Result |
|---|---|
| A trailer naming an ID with no branch and no problem on `main` (a typo) | fails |
| Two tickets that contain each other's commits | fails |
| Another ticket's tests without its fix | allowed (it still builds on that ticket): those tests may fail on this ticket's starter, but its own fix must make them pass on the reference (the full check runs them) |
| An older copy of another ticket (it got commits since) | warns: merge it again for the latest |
| Another ticket's fix without its commits (a squash merge, a copy) | warns: merge it normally |

### Problems on main

Codebanks from before ticket branches keep `problems/<ID>/` on `main`, and still work:

- **One squashed commit** on `main` carrying `Reneplane-Problem: <ID>`. The starter is `main` with that commit taken back, only the part that lands in each stack's tree. The visible tests belong on `main` before it. If a later commit touches the same lines, the revert stops applying and `check` names that commit.
- **`problems/<ID>/<stack>/break.patch`** for a bug that never existed in the history: applied forward to `main` (the Notes template's NOTE-1 does this).

### Hidden checks

`hidden/behaviours.mjs` exports `behaviours`. Each one is `{ id, name, category, layer, run(t) }` and calls the learner's running API, reads the database, or drives the page with Playwright.

- The same suite serves every stack.
- It must be plain ESM with no imports: it runs inside the grader's judge container.
- `t`, the judge's harness (`reneplane-grader/grade/judge/app.mjs`):
    - the API: `get(path)`, `post(path, body?)`, `put(path, body?)`, `patch(path, body?)`, `delete(path)`, `request(method, path, body?)`. Each returns `{ status, body }` (`body` parsed when it's JSON), or `{ status: 0, error }` when the backend doesn't answer. A body is sent as JSON.
    - the database: `db.query(sql, { name })` with `:name` parameters; `engine` says which; `column(table, column)` gives a column's `data_type` and `is_nullable`, or null.
    - the page: `open(path)` returns a Playwright page at the site's `path`, `page()` a blank one.
    - the verdict: `check(ok, message)` and `fail(message)`; the message is what the learner reads.
- SQL problems export `datasets` instead.

The grader runs them when a release is compiled: the starter must fail and the reference must pass. Publish stays blocked until both do.

`codebank check` (full level) runs them the same way before you tag: with `--grader <reneplane-grader folder>` (or `RENEPLANE_GRADER`), it calls the grader's own runner, `grade/run.mjs --local`, on each problem and stack it compiles, once on the starter and once with the reference. It needs Docker and `npm ci --prefix grade` in the grader checkout; without them the result is skipped and says why. Codebank CI has no grader checkout, so there they are skipped and release verification runs them.

### The learner's history

`history/<stack>/*.patch` is a `git format-patch` series replayed in order, keeping authors and dates. The problem's `history.head` commit then makes the tree exactly the starter.

- Learners never see the real history; it contains answers.
- The compiler refuses a starter whose history contains any reference file or a `Reneplane-` trailer.

## Where problems are added

**In the codebank**, by commit and pull request. The code, tests and hidden checks are reviewed together, and every later change to the product re-checks them.

**The admin portal does what isn't code:**
- connect a codebank
- review a Draft's check results
- Publish, Unpublish or roll back a version
- choose featured, hidden or beta

## Commands

```sh
reneplane-local codebank new                     # menus: stacks, template, first commit, check, GitHub repository
reneplane-local codebank new my-product --name "My Product" --stack node-postgres,python-postgres --check --no-github   # the same, unattended
reneplane-local codebank stacks                  # the stacks a codebank can use
reneplane-local codebank check --quick          # structure only (seconds), tickets and what they build on
reneplane-local codebank check                  # + every stack boots, + every problem's starter and reference
reneplane-local codebank check --stack java-mysql --problem SHOP-142 --keep   # one pair, keep the work folder
reneplane-local codebank check --yes            # write what the branch names and fixes say into problem.yaml
reneplane-local codebank check --grader ../reneplane-grader   # + the hidden tests, with the grader's runner (Docker)
reneplane-local codebank seed                   # stacks/<stack>/db/seed.sql in the working tree, for Docker or the tests on the raw checkout (not committed)
reneplane-local codebank compile --out dist --release v2026.11.1             # bundles + release.json (main and every ticket branch)
reneplane-local problem new --title "Lend the last copy once" --difficulty intermediate   # on hotfix/LIB-7
```

## How it reaches learners

1. **Push to `main`:** CI runs `check --quick`. The first report from a repository shows it in the admin portal as *Detected*; an admin clicks Connect. Only `main` and release tags set the codebank's health (ready / not ready).
2. **Push to a ticket branch:** CI runs the full check of that ticket and reports it as that ticket's row in the admin portal's Tickets list. One broken ticket never marks the codebank not ready.
3. **Pull request:** CI runs the full check on the stacks the PR changes; it isn't reported. A pull request from a ticket branch into `main` fails.
4. **Tag `v*`** (on `main`'s latest commit):
   - CI runs the full check and `compile` (every ticket branch included), and uploads the bundles to the engine.
   - The engine creates a Draft per problem.
   - The grader verifies each variant: the starter fails the hidden checks, and the reference passes them.
5. **Publish in admin.** Learners mid-attempt stay on the version they started.
