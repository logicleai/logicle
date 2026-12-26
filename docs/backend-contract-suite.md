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

The database is SQLite unless `CONTRACT_POSTGRES_URL` names a PostgreSQL server.
The user in that URL must be allowed to create databases: every server under
test gets a new one, dropped when it stops. CI runs the suite on both.

```sh
docker run -d --rm --name contract-postgres -p 5432:5432 \
  -e POSTGRES_USER=admin -e POSTGRES_PASSWORD=admin postgres:16
CONTRACT_POSTGRES_URL=postgresql://admin:admin@localhost:5432/postgres \
  pnpm run test:contract:run
```

To verify another server, pass the command that starts it. It runs from the
repository root and receives its configuration through the usual environment
variables (`PORT`, `DATABASE_URL`, `FILE_STORAGE_LOCATION`, `APP_URL`, ...):

```sh
CONTRACT_SERVER_COMMAND='./path/to/server' pnpm run test:contract:run
```

No external API is used. Each test file starts its own server with an empty
database. The server gets an explicit list of variables, so exported
provider keys never reach it, and a dead proxy makes any request that leaves the
machine fail. Providers, the OpenID provider, the SAML identity provider and the
MCP authorization server are all played by the tests on localhost. `openssl`
must be installed: it creates the throwaway certificate they use.

## Golden files

Expected results are in `contract/__snapshots__`. Values that differ between
runs (ids, dates, ports) become placeholders such as `<id:2>`, numbered by first
appearance within a test, so relations between entities are still checked.

Both databases share the same golden files, so a difference between them fails
the suite. The schema is the exception: `schema.sqlite.json` and
`schema.postgres.json`, each updated by a run on its own database.

After an intended change, run the suite with `-u` and review the diff. An
unexpected difference is a regression until shown otherwise.

A run with `CONTRACT_REQUIRE_ALL_ENDPOINTS=1`, as in the scripts above, also
fails when an endpoint never answered successfully. If a success path cannot be
reached offline, record the reason in `contract/coverage-exceptions.ts`.

## Differences between the databases

There are no known differences in the answers. `contract/dialects.contract.ts`
covers requests that the two databases would treat differently by themselves:
empty lists in a query, nulls in an order, letter case beyond ASCII, NUL
characters, integers beyond 32 bits and invalid dates.

`GET /api/users` has no defined order: on PostgreSQL an updated user moves.

## Services and their URLs

A server under test must honor the variables that redirect external services to
the tests. Some belong to the SDKs the current backend uses, not to Logicle:
`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`, `TOGETHER_BASE_URL` and
`AWS_ENDPOINT_URL`.

Text recognition is played by small scripts named in `TESSERACT_BIN`,
`PDFINFO_BIN` and `PDFTOPPM_BIN`. The command lines are part of the contract,
the quality of the recognition is not.

## Not covered yet

- Direct Google AI Studio, Vertex AI and Perplexity backends, and image
  generation with Google and Replicate, whose URLs cannot be redirected.
- MCP over SSE and stdio, and tools that need a confirmation from the user.
- Meilisearch, telemetry and usage metering. Orphan cleanup is disabled in the
  current backend.
- Contents of generated Word files, and PDFs with a complex layout.
- The static frontend and its page access rules, which `smoke.ts` covers.
