# A Reneplane codebank

This repository holds a product, on one or more stacks, and the problems learners solve in it on Reneplane Workspace. It started from the Notes template (`reneplane-local codebank new`): a tiny notes list with pinning, and one example problem, NOTE-1. Replace Notes with your product, keep the structure.

```
codebank.yaml             the codebank: its stacks, the shared frontend, the seed data
shared/frontend/          one React app, mounted into every stack as frontend/
shared/seed/seed.json     development data; turned into SQL for each database when compiled
stacks/<stack>/           the product's backend on one stack, with how it runs (.reneplane/)
problems/<ID>/            a problem: problem.yaml, the ticket (brief.md), hidden checks
.github/workflows/        checks every push, and releases on v* tags
```

## Working on it

```sh
reneplane-local codebank check --quick    # structure only: seconds
reneplane-local codebank check            # everything: boots every stack, runs every problem (SQL Server needs Docker)
reneplane-local codebank check --stack python-postgres --problem NOTE-1   # one problem on one stack
```

`check` ends with `Reneplane-ready` or `Not ready`, and shows the step, command and last output of anything that failed.

Everything `check` asks for is in `docs/CODEBANK.md` of [reneplane-sandbox-agent](https://github.com/reneplane/reneplane-sandbox-agent): the pinned runtime, the lockfile, migrations, configuration only from the environment, `GET /api/health`, and JUnit or TRX test output.

## Adding a ticket

Each ticket lives on its own branch, `<type>/<ID>` (`feature/LIB-1`, `bug/LIB-2`, `hotfix/LIB-7`), and is never merged into `main`.

1. On `main`, the product works and its visible tests pass. Start the branch from it: `git switch -c hotfix/LIB-7 main`.
2. A bug or hotfix first puts the bug in, in a commit with no trailer.
3. `reneplane-local problem new` writes `problems/<ID>/` from the branch's name. Fill in the brief and the hidden checks, write the visible tests that should fail, and commit them with `--trailer "Reneplane-Tests: <ID>"`.
4. Commit the fix with `--trailer "Reneplane-Problem: <ID>"`. Learners start from `main` + the branch without the fix.
5. Push the branch: CI runs the full check of that ticket.

To build on a finished ticket, branch from it or merge it in; `check` finds the dependency from its trailers.

NOTE-1 lives on `main` and uses `problems/NOTE-1/<stack>/break.patch`, because that bug never existed in this history. Delete NOTE-1 once you have a ticket of your own.

## Releasing

Tag a commit on `main` `v2026.11.1` (or `v2026.11.1-rc1` for staging). CI checks everything, compiles the release, and uploads it; the grader verifies that each problem's starter fails and its reference passes on every stack. The new versions then show in the admin portal under Workspace › Problems, ready to publish.

The first push makes the codebank appear in the admin portal under Workspace › Codebanks as Detected; connect it there before its first release.
