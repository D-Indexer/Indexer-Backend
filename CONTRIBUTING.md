# Contributing

Thanks for helping build Folder. This repo is the API and event indexer; the contract lives
in [Indexer-Contract](https://github.com/D-Indexer/Indexer-Contract) and the UI in
[Indexer-Frontend](https://github.com/D-Indexer/Indexer-Frontend).

## Find something to work on

Open issues are labelled by difficulty: `good first issue`, `difficulty: medium` and
`difficulty: hard`. Each one lists context, files, acceptance criteria and the tests expected.
Comment on an issue before starting so work isn't duplicated.

## Set up

Requirements: Node 22+ (Active LTS), Docker. The repo pins the runtime in `.nvmrc`, so
`nvm use` (or `fnm use`) picks the right version.

```bash
git clone https://github.com/D-Indexer/Indexer-Backend.git && cd Indexer-Backend
nvm use                         # reads .nvmrc (Node 22)
npm install
cp .env.example .env            # preset for testnet
docker compose up -d postgres ipfs
npm run db:migrate
npm run dev:indexer             # terminal 1: indexes the testnet contract
npm run dev                     # terminal 2: API on http://localhost:3000
```

Dev servers and CLI scripts run through [`tsx`](https://tsx.is/), which strips types on
load instead of type-checking them, so startup is fast. Type checking is a separate step
(`npm run typecheck`). Or run everything in containers with `docker compose up --build`
(see the README).

### Seeded local dataset

To get realistic volume without waiting on testnet (or when testnet RPC is down), generate a
synthetic event history and apply it through the real handlers:

```bash
npm run cli -- dev seed --folders 50000 --seed 42
```

The seed is deterministic for a given `--seed`, marks the database
(`indexer_state.dataset = synthetic`) and refuses to run against non-local DSNs. Seeding
50k folders takes under two minutes. To run it automatically, use the `seeded` compose
profile:

```bash
docker compose --profile seeded up --build
```

### Rebuilding projections

Derived tables can be rebuilt from the event log without re-indexing:

```bash
npm run cli -- projections rebuild <name>
```

### Dev container

Prefer not to install anything locally? Open the repo in GitHub Codespaces or in VS Code
with the [Dev Containers](https://code.visualstudio.com/docs/devcontainers/containers)
extension. The configuration in [`.devcontainer/`](.devcontainer) starts a Node 22 workspace
container alongside Postgres and Kubo (IPFS), and installs the Stellar CLI at the same
pinned version CI uses (see the nightly workflow). `TEST_DATABASE_URL` and the `.env`
defaults are preset, and `npm ci` plus `npm run db:migrate` run automatically on creation,
so `npm run check` (including the Postgres tests) passes with no manual steps.

The services are reachable exactly as in the local setup above: Postgres on
`localhost:5432` and Kubo on `localhost:5001`.

If something doesn't work, run `npm run doctor` first. It checks the environment, database,
RPC and Kubo node end to end, prints a table with timings and a hint for each failure, and
exits non-zero if anything is broken. `npm run doctor -- --json` prints the same results as
stable JSON (see [`docs/operations.md`](docs/operations.md#doctor)). Secrets are never
printed and URLs are redacted.

## Checks

CI runs these on every pull request. Run them before pushing:

```bash
npm run typecheck   # tsc --noEmit
npm run lint        # ESLint + Prettier check; `npm run format` fixes
npm test
```

`npm run check` runs the full CI pipeline locally: typecheck, lint, unit tests, the
Postgres and IPFS suites, config docs drift, fuzz, route/docs parity and the Docker build.
It starts the required service containers itself
(`docker compose --profile test up -d --wait`) and sets `TEST_DATABASE_URL` and the IPFS
variables automatically, so no manual setup is needed. CI calls the same `npm run` scripts,
so a clean `npm run check` locally means a green CI on the same commit.

### Pre-push hook (opt-in)

To catch the most common failures before pushing, enable the
[`lefthook`](https://lefthook.dev/) pre-push hook, which runs the fast subset (typecheck,
lint, unit tests):

```bash
npx lefthook install
```

The hook is opt-in; skip it with `LEFTHOOK=0 git push` if needed.

`npm run build` bundles the API, indexer and CLI with esbuild into `dist/` (single files
with source maps, native modules externalised). Production runs those bundles; stack
traces map back to the TypeScript sources via the emitted `.map` files. `src/db/migrate.ts`
resolves `SCHEMA_PATH` relative to the bundle, so run migrations from the repo root or the
container's working directory.

## Tests

| Suite                                               | Runs                                          | Needs                                  |
| --------------------------------------------------- | --------------------------------------------- | -------------------------------------- |
| Unit tests (`src/__tests__/*.test.ts`)              | always                                        | nothing; DB and RPC are faked          |
| Postgres tests (`*.db.test.ts`, `simulation/`, …)   | when `TEST_DATABASE_URL` is set; always in CI | a throwaway database (it is wiped)     |
| Kubo integration (`ipfs.integration.test.ts`)       | when `IPFS_INTEGRATION=1`; in CI              | a Kubo node at `IPFS_API_URL`          |
| Testnet integration (`testnet.integration.test.ts`) | when `TESTNET_INTEGRATION=1`; nightly in CI   | `TEST_DATABASE_URL` and network access |

Run the Postgres tests locally against the compose database's server, using a separate
database:

```bash
docker compose exec postgres createdb -U folder folder_test
TEST_DATABASE_URL=postgresql://folder:folder@localhost:5432/folder_test npm test
```

Run the live testnet test:

```bash
TEST_DATABASE_URL=postgresql://folder:folder@localhost:5432/folder_test npm run test:integration
```

Without `SMOKE_*` variables it checks the smoke run recorded at deployment, which only works
while the RPC still retains those ledgers (about 7 days after a smoke run). The nightly
workflow ([`.github/workflows/nightly-testnet.yml`](.github/workflows/nightly-testnet.yml))
runs Indexer-Contract's `scripts/smoke-testnet.sh` first and passes `SMOKE_START_LEDGER`,
`SMOKE_OWNER` and `SMOKE_FOLDER`.

Event fixtures in `src/__tests__/fixtures/testnet-events.json` are real `getEvents` output
from the testnet contract. Prefer them, or `makeEvent()` in `eventFixtures.ts`, over
hand-written XDR.

All tests run on Jest and live under `src/__tests__/`. ESLint rejects test-framework imports
anywhere else, because production images don't install them. Gate a suite that needs Postgres
with `describeDb`, and wait for a condition with `waitFor`, both from `testUtils.ts`.

What we expect from a change:

- Bug fixes come with a test that fails without the fix.
- Indexer changes that touch SQL get a case in `indexer.db.test.ts` or `handlers.db.test.ts`.
- New endpoints validate their input with Zod (`src/validation/schemas.ts`) and are
  documented in [`docs/api.md`](docs/api.md) with request, response and error examples.
- Changes to a response or a parameter also go in `src/openapi/contract.ts`. Then run
  `npm run client:generate` and `npm run client:check`, and commit the generated files. CI fails when
  a change breaks `@d-indexer/client`; if that is intended, update
  `packages/client/test/contract.ts` and release a new major version.
- New configuration goes in `src/config/env.ts`, `.env.example`,
  [`docs/configuration.md`](docs/configuration.md) and `env.test.ts`.

## Releases

Releases are automated with [Changesets](https://github.com/changesets/changesets).

- **Every PR that changes `src/` needs a changeset.** Run `npx changeset`, pick the
  affected packages and the bump type, and commit the generated markdown file under
  `.changeset/`. CI fails when `src/` changes without one. Docs-only, CI-only and test-only
  PRs don't need a changeset.
- **Release PRs.** The release workflow
  ([`.github/workflows/release.yml`](.github/workflows/release.yml)) keeps a "Version
  Packages" PR open. It bumps `package.json` and writes `CHANGELOG.md` from the pending
  changesets. Merging that PR is the release: the workflow tags `vX.Y.Z`, builds and pushes
  multi-arch images, and creates a GitHub Release with the changelog notes and SBOM
  attachments. No manual steps are needed.
- **Rollbacks** target a published `vX.Y.Z` tag or image digest.

### Semver policy

| Change                                                              | Bump  |
| ------------------------------------------------------------------- | ----- |
| Breaking HTTP API change (removed/renamed field, changed status)    | major |
| Breaking database schema change (dropped/renamed column or table)   | major |
| Breaking configuration change (removed/renamed env var, new required var) | major |
| New endpoint, new optional field, new optional config               | minor |
| New indexer event or handler                                        | minor |
| Bug fix, performance fix, docs, dependency bump                     | patch |

If a change touches more than one of these, use the highest bump. Deprecations should be
announced one minor release before removal.

## Dependencies

[Renovate](https://docs.renovatebot.com/) (`renovate.json`) keeps dependencies current.

- Updates are grouped (`@types/*`, ESLint, Jest, Docker images, GitHub Actions) and
  scheduled weekly outside working hours. Security advisories are raised immediately.
- Patch updates to `devDependencies` automerge once CI is green. Runtime dependencies and
  major bumps always need review.
- Docker images are pinned by digest and GitHub Actions by commit SHA; Renovate updates
  both. Validate config changes with `npx renovate-config-validator`.

## Preview environments

Add the `preview` label to a PR to deploy an ephemeral stack (API, indexer against testnet,
Postgres, Kubo) and get the URL commented on the PR. Previews are torn down when the PR is
closed or merged and expire automatically. They are only available to PRs from branches in
this repository — fork PRs never receive secrets.

## Contract changes

The event format is owned by Indexer-Contract
([`docs/EVENTS.md`](https://github.com/D-Indexer/Indexer-Contract/blob/main/docs/EVENTS.md)).
When it changes, update `src/indexer/decode.ts`, `src/indexer/handlers.ts`,
`database/schema.sql`, the tests and the event table in
[`docs/architecture.md`](docs/architecture.md#events) in one PR.

## Releases

`@d-indexer/client` has the same version as the API. Set the new version in `package.json` and
`packages/client/package.json`, run `npm install` and `npm run client:generate`, and merge. Pushing
the tag (`v1.2.0`) then publishes the client to npm with provenance
([`release.yml`](.github/workflows/release.yml)). This needs an `NPM_TOKEN` repository secret that
can publish to the `@d-indexer` scope.

## Pull requests

- Branch from `main`. Keep PRs focused; several small commits beat one large one.
- Use [Conventional Commit](https://www.conventionalcommits.org/) prefixes (`feat:`, `fix:`,
  `docs:`, `test:`, `chore:`, `ci:`).
- Describe what changed and how you tested it. Link the issue (`Closes #12`).
- For bug reports, include the output of `npm run doctor` (or `npm run doctor -- --json`).
  It gives maintainers the configuration and dependency state needed to help.
- Never commit `.env` or secrets.

The `main` branch should use GitHub's merge queue with the required checks on the merge-group
result: typecheck, lint, tests, Docker build, and the route boot smoke. When the queue is
enabled, merge changes through it so those checks run against the combined result.

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE).
