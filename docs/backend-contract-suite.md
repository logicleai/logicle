# Backend contract suite

`contract/` describes what the backend does as seen from outside: HTTP
responses, SSE streams, the satellite WebSocket, stored rows, the database
schema and the requests sent to model providers. It never imports backend code.
The same files can therefore verify a different implementation of the API, which
is what makes replacing the backend possible without guessing.

## Running it

```sh
pnpm run test:contract                  # build the server, run everything
pnpm run test:contract:run              # reuse the existing dist-server build
npx vitest run -c vitest.contract.config.ts contract/chat   # one file
```

To verify another server, pass the command that starts it. It runs from the
repository root and receives its configuration through the usual environment
variables (`PORT`, `DATABASE_URL`, `FILE_STORAGE_LOCATION`, `APP_URL`, ...):

```sh
CONTRACT_SERVER_COMMAND='./path/to/server' pnpm run test:contract:run
```

No external API is used. Each test file starts its own server with an empty
SQLite database. The server gets an explicit list of variables, so exported
provider keys never reach it, and a dead proxy makes any request that leaves the
machine fail. Providers, the OpenID provider, the SAML identity provider and the
MCP authorization server are all played by the tests on localhost. `openssl`
must be installed: it creates the throwaway certificate they use.

## Golden files

Expected results are in `contract/__snapshots__`. Values that differ between
runs (ids, dates, ports) become placeholders such as `<id:2>`, numbered by first
appearance within a test, so relations between entities are still checked.

After an intended change, run the suite with `-u` and review the diff. An
unexpected difference is a regression until shown otherwise.

A run with `CONTRACT_REQUIRE_ALL_ENDPOINTS=1`, as in the scripts above, also
fails when an endpoint never answered successfully. If a success path cannot be
reached offline, record the reason in `contract/coverage-exceptions.ts`.

## Defects recorded as current behavior

The suite fixes what the backend does today, including these defects. Correct
them in a change of their own, not as a side effect of other work.

- `GET /api/workspaces/{id}` answers 500, not 404, for a missing workspace.
- `GET /api/backends/{id}/models` always returns an empty list: it compares
  model ids with the provider type.
- `POST /api/tools` accepts an invalid MCP configuration that `PATCH` rejects.
- The default of `Session.createdAt` is the moment the migration ran.
- `getLastSentMessage` orders by `sentAt` alone, so two messages stored in the
  same millisecond make the shared "last message" ambiguous.

## Not covered yet

- PostgreSQL: the suite runs on SQLite only. `smoke.ts` covers both.
- Direct Google AI Studio, Vertex AI and Perplexity backends, whose URL cannot
  be redirected. Their models are covered through LogicleCloud.
- Tools that call external services (OpenAPI, MCP calls, web search, image
  generation, transcription, translation, code interpreter).
- S3, PGP and disk-cache storage, Meilisearch, provisioning, telemetry, orphan
  cleanup, knowledge box ingestion and context compression.
- Contents of generated Word files, and text extraction beyond a simple PDF.
- The static frontend and its page access rules, which `smoke.ts` covers.
