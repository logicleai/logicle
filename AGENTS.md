# AGENTS.md

## Environment

- Node.js version: **24**

## Monorepo structure

The repository is structured as:

- `apps/frontend/` — Next.js frontend (pages, components, hooks, services)
- `apps/backend/` — Backend API server (routes, models, DB, scripts)
- `packages/core/` — Shared types, DTO schemas, and generated manifests used by both apps

## API and server

- API endpoints live under `apps/backend/api/**/route.ts` and should be declared with `operation(...)` from `apps/backend/lib/routes.ts` (including `authentication` and `responseSpec`/`errorSpec` with Zod schemas). Export each HTTP method as a named export: `export const GET = operation({...})`.
- For auth, rely on `operation({ authentication: 'public' | 'user' | 'admin' })` and the route helpers in `apps/backend/lib/routes.ts` (do not hand-roll auth checks inside handlers).
- Declare return shapes via `responses: [responseSpec(...), errorSpec(...)] as const` so `operation(...)` can validate output; prefer shared DTO schemas and `errorSpec(...)`/`errorResponseSchema` for failures.
- For failures, return typed errors with `error(...)`, `notFound(...)`, `forbidden(...)`, `conflict(...)` from `apps/backend/lib/routes.ts` rather than throwing raw errors.
- Runtime API traffic is handled by the custom Node server; Next should only handle HTML and asset requests.
- File uploads (chat attachments, assistant/tool knowledge files) always create the `File` row `USER`-owned and upload content while it's still `USER`-owned; ownership transfers to its final owner (`CHAT`/`ASSISTANT`/`TOOL`) server-side afterward, as a side effect of saving the entity it's attached to. Read and write access to a file are different permissions (see `apps/backend/lib/files/authorization.ts`) — see [`docs/file-ownership-and-upload-security.md`](docs/file-ownership-and-upload-security.md) before changing anything in `apps/backend/lib/files/**` or the upload flow in any frontend component.
- Knowledge boxes (`knowledge_box` tools) index their attached files at ingestion time — chunks for BM25 search, plus LLM answers to admin-defined questions — so the model can search them instead of loading them. `apps/backend/lib/knowledge/**` owns ingestion and retrieval; `KnowledgeBoxDocument.configHash`/`ingestVersion` drive re-ingestion the way `analyzerVersion` does for `FileAnalysis`. Read [`docs/knowledge-box.md`](docs/knowledge-box.md) before changing anything there, and bump `knowledgeIngestVersion` when chunking or projection prompts change.
- `canAccessFile` treats a `File` row with no `ownerType`/`ownerId` as readable by any authenticated user. This is intentional, documented legacy-migration-window behavior for rows that predate per-file ownership, not a bug — the migration window is still open, so do not "fix" it by tightening that check. Do not re-flag this in future security reviews without first confirming with the user whether the window has since closed.
- **After adding or removing any `route.ts` file**, regenerate the backend route manifest via `npm run generate:backend-route-manifest` (updates `apps/backend/lib/backend/routes.generated.ts`). Do not edit the generated file by hand. Do not ask the user to do it, just do it.
- When API schemas or routes change, regenerate the OpenAPI spec via `npm run generate:openapi` (updates `apps/frontend/public/openapi.yaml`). Do not edit the OpenAPI file by hand. Do not ask the user to do it, just do it.
- Shared types live in `packages/core/src/types/**` and `packages/core/src/types/dto/**`; keep API request/response shapes aligned with these schemas.

## Database migrations

- Migration files live under `apps/backend/db/migrations/` and are named `YYYYMMDD-description.ts`.
- The DB schema types live in `apps/backend/db/schema.ts`; add a new interface and register it in the `DB` map when adding a table.
- **After adding a new migration file**, regenerate the migration manifest via `npm run generate:migration-manifest` (updates `apps/backend/db/migrations.generated.ts`). Do not edit the generated file by hand. Do not ask the user to do it, just do it.

## UI and client

- Client-side API calls should go through `apps/frontend/lib/fetch` and the thin wrappers in `apps/frontend/services/**` instead of ad‑hoc `fetch` in components.
- UI primitives live in `apps/frontend/components/ui` and are built on Radix UI + `class-variance-authority` variants. Extend variants there and reuse from app code.
- App-agnostic UI belongs in `apps/frontend/components/ui`; app-specific composition lives in `apps/frontend/components/app` or page-local `apps/frontend/app/**`.
- Streaming chat uses server-sent events; keep message-part handling consistent with `apps/frontend/services/chat.ts` when changing chat payloads.

## Static export and client-side navigation

The frontend builds with `output: 'export'` (see `apps/frontend/next.config.ts`) — there is no live Next server at runtime, only the static files `next build` writes plus `apps/backend/lib/staticFrontend.ts`, which serves them, runs the auth gate, and injects env/brand bootstrap data. Two consequences follow, and both are already handled — read this before touching navigation, routing, or `staticFrontend.ts`:

- **Static routes (no dynamic segment) get real Next soft navigation, for free.** `next build` writes an RSC "flight" payload file (`<route>.txt` / `<route>/index.txt`) for every statically-known route. Next's client router (`fetchServerResponse`) requests that file on every link click/`router.push`; `staticFrontend.ts` serves it as `text/plain` (the content type static-export's client explicitly accepts) when it exists on disk. This is what keeps layout state (sidebar scroll position, open panels, etc.) intact across page-to-page navigation, e.g. between `/admin/*` pages. If the file is missing or the request doesn't match, the handler falls through to a 404 and Next's router transparently falls back to a full page load — so this degrades safely, it never breaks navigation, it just makes it clunkier. **Do not delete or "simplify away" the `.txt`-serving block in `staticFrontend.ts`** — that's the entire mechanism.
- **Dynamic segments whose value only exists at runtime (e.g. a chat id, a user id) can never have one of these files** — there's no server left to generate one on demand. Linking to one with `next/navigation`'s `<Link>`/`useRouter()` still gets intercepted by Next's client router, which unmounts the current page before it discovers it has to fall back to a hard navigation — that unmount is what shows as a blank flash on click. Two fixes exist, and which one applies depends on whether the _source_ page needs to survive the navigation:
  - **The common case — a list page linking to its own detail route** (`admin/users` → `admin/users/[userId]`, `admin/tools` → `admin/tools/[id]`, etc.): just avoid Next's router for that link entirely so the browser does a normal navigation (keeps the current page painted until the new one loads — no unmount, no flash). `apps/frontend/components/ui/link.tsx`'s shared `Link`/`AvatarLink` takes a `native` prop for exactly this — pass it on any link whose `href` embeds a runtime id. If you're not using that wrapper, render a plain `<a href>` instead of `next/link`'s `<Link>`.
  - **The rarer case — the source page's own state must survive the navigation** (only `/chat` today: sending a message must not blow away the sidebar/compose state): use `apps/frontend/lib/clientRouter.tsx` (`useClientPathname()` / `useClientNavigate()`), a `history.pushState` + React-context primitive that changes the URL and re-renders without any navigation at all. See `apps/frontend/app/chat/components/ChatSection.tsx` (merges what used to be separate `/chat` and `/chat/[chatId]` page trees into one persistently-mounted component). Don't reach for this by default — it requires merging the source and target pages into one component, which is real structural cost; use `native` unless you specifically need state to survive.
- When adding a genuinely new dynamic route, don't reach for `useRouter()`/`<Link>` for links into it — decide between `native` and `clientRouter.tsx` using the rule above.

## Maintenance

- If you notice missing, outdated, or incomplete instructions here, propose specific additions or edits to the user.
- To verify type correctness, run `npm run check-types`.
- Benchmarking Logicle's retrieval/context algorithms (knowledge box vs everything-in-context, and future ones) is done with the goal-driven harness in `apps/backend/lib/eval/**`, run via `apps/backend/scripts/eval.ts`; production-turn replay uses `apps/backend/scripts/eval-replay-production-chats.ts`. Read [`docs/evaluation-harness.md`](docs/evaluation-harness.md) before changing or running either path. In particular:
  - The simulated user must never receive the scenario rubric or answer key, or every arm passes.
  - A knowledge-box test requires a turn whose answer depends on assistant knowledge and is not already recoverable from chat history. Establish that requirement before running the model. A `knowledge_box__*` call proves retrieval occurred; no call on an eligible turn is a strategy failure that must stay in the results, not a reason to discard the candidate.
  - A context-compression test must hold the knowledge strategy fixed, compare compression off vs on for the same message/model, and confirm `inspection.triggered` plus a real history-token reduction. `context-retrieve__*` calls are evidence of history retrieval, not knowledge-box use.
  - A combined knowledge-box + compression claim requires a 2×2 comparison: assistant knowledge vs knowledge box, each with compression off and on. Before running, establish that the selected turn triggers compression and requires a source fact absent from history. In the knowledge-box + compression cell, report retrieval-call rate; a missing `knowledge_box__*` call is a combined-strategy failure, not grounds to drop the run.
  - Production-response judgments are references, not factual answer keys. Ground quality claims in reviewed source facts, and keep production bundles, raw responses, and tool-result logs out of the repository and shared transcripts.
  - For a real-chat investigation, follow the **Real-chat failure investigation protocol** in [`docs/evaluation-harness.md`](docs/evaluation-harness.md): screen candidates with `--inspect-only`, retain every eligible 2×2 failure, and publish only the sanitized case ledger and aggregates.
- Two different layers own coverage: `apps/backend/scripts/smoke.ts`/`integration-baseline.ts` (real Docker deploy, CI) prove routes/auth/DB wiring end-to-end and should stay scoped to that, not be used to chase statement coverage; `vitest` unit tests under `__tests__/` are where statement coverage on pure logic (`packages/core/src/**`, `apps/backend/lib/**`) should be pushed up. See [`docs/testing-strategy.md`](docs/testing-strategy.md) before adding either kind — it lists what's legitimately untestable (type-only files, generated code, process bootstraps) versus the prioritized backlog of real gaps.
- `contract/` holds the black-box contract suite (`pnpm run test:contract`). Adding a route requires a successful contract test for it, and an intended change in observable behavior requires updated golden files; review their diff, do not regenerate them blindly. It must never import backend code. See [`docs/backend-contract-suite.md`](docs/backend-contract-suite.md).
- DTO naming convention: prefer `Entity`, `InsertableEntity`, `UpdateableEntity` in `packages/core/src/types/dto/**`.
- Avoid upsert endpoints unless explicitly requested; prefer create + update with explicit errors on duplicates.
- Use `PATCH` for update endpoints.
- `PATCH` request bodies should use partial DTOs (all fields optional).
- Prefer `DELETE` endpoints that target the entity ID (e.g., `/resource/{id}`).
- Process-level bootstrap belongs in `logicle/server.ts`. Initialize logging, telemetry, worker runtimes, and other Node entrypoint concerns there.
- `logicle/instrumentation.ts` has been removed; do not reintroduce it as a primary startup path.

## Blacklisted libraries

- `unpdf` is blacklisted in this repo. Do not add it as a dependency and do not use it for PDF parsing, extraction, rendering, or analysis.
- When a library is explicitly blacklisted here, do not reintroduce it indirectly as part of a refactor or dependency swap unless the user explicitly asks for it.

## Dependencies

- Adding a new dependency or replacing an existing library is a change that requires explicit user intervention.
- Before introducing a dependency, removing one, or swapping one library for another, stop and get explicit user confirmation unless the user has already asked for that exact change in the current conversation.
- Treat transitive reintroduction of a blacklisted library as a dependency change that also requires explicit user confirmation.

## Pull request guidelines

- When preparing a PR description, keep it concise and high-signal.
- Use Markdown headings with this structure (in order): `## Summary`, optional additional `##` sections as needed (for example `## Details`, `## Breaking changes`, `## Migration`, `## Risks`), and `## Tests`.
- In `## Summary`, use a short paragraph that describes the final merged result at a high level, including the user-visible or operational impact when relevant.
- In follow-up sections, use concise bullet points (`- ...`), one change, risk, or note per bullet.
- PR text must describe the net result after merge, not commit history, chronology, or intermediate refactors. Always derive the description from `git diff main...HEAD` — never from the conversation or the sequence of commits on the branch.
- In `## Tests`, list the exact validation already performed (commands run, scope, and outcome). This section records what was done, not future instructions. Use bullet points, not checkboxes. If tests were not run, simply skip the section.
- Use inline code formatting for env vars, flags, endpoints, and commands (for example `ENABLE_CSRF_PROTECTION`, `npm run check-types`).

## Branch guidelines

- Name branches as `<type>/<slug>` where `type` is one of: `feature`, `fix`, `chore`, `docs`, `refactor`, `test`, `ci`, `perf`, `revert`, `hotfix`, `release`.
- Use lowercase kebab-case for `<slug>` (letters, numbers, and `-` only). Avoid spaces, underscores, and uppercase letters.
- Keep branch names short and descriptive (`2` to `6` words in the slug is preferred).
- When a ticket exists, include it at the start of the slug (`feature/1234-add-csrf-toggle` or `feature/proj-1234-add-csrf-toggle`).
- Prefer `feature/*` for user-visible behavior changes, `fix/*` for bug fixes, `chore/*` for maintenance/tooling, and `docs/*` for documentation-only changes.
- Use `hotfix/*` only for urgent production fixes and `release/*` only for release-preparation work.
- Do not mix multiple unrelated scopes in one branch; split into separate branches if needed.

## Git workflow

- Do not run any git write operation unless the developer/user explicitly asks for it in the current conversation (for example `commit`, `push`, `merge`, `rebase`, `tag`, `reset`, `cherry-pick`).
- By default, stop after making local changes and report what changed; wait for explicit confirmation before creating commits or pushing branches.
- When changes are coherent and ready, you may proactively propose a commit message and scope, but still wait for explicit approval before executing any git write operation (`commit`, `push`, `tag`, `rebase`, etc.).
