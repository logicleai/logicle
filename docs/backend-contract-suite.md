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
CONTRACT_SERVER_COMMAND="$PWD/path/to/server" pnpm run test:contract:run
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

Hosts whose URLs are fixed in the server (Google, Vertex AI, Perplexity,
Replicate) are reached through `HTTPS_PROXY`. The proxy is played by the tests
and presents a throwaway certificate, named in `NODE_EXTRA_CA_CERTS` and
`SSL_CERT_FILE`. A server under test must honor the proxy and one of the two.

The MCP server on standard input and output is a small Node program, so `node`
runs next to the server under test. The built frontend is played by files in
`apps/frontend-vite/dist` under the working directory. That test starts the
server from a temporary directory, so `CONTRACT_SERVER_COMMAND` needs an
absolute path.

## Known gaps in the current behavior

The suite records what the backend does today, including this. A new
implementation must first reproduce it. Change it later, on purpose.

Chats:

- Stopping a run waits for the tool that is running.
- An error of a Google model in the middle of an answer is not shown. The answer
  just ends.
- A LiteLLM tool call with broken arguments disappears without an error.
- LiteLLM receives the reasoning effort twice, under two names, and tool results
  wrapped in `{"type": ...}`.
- `POST /api/v1/responses` answers `200` with no parts when the model fails.
- A message id that already exists gives `500`.
- `media` results in the second message format are read as a file with an empty
  id. Their conversation cannot be continued.
- `gpt-4o` and `gpt-5` are counted with the older `cl100k_base` tokenizer.

Tools:

- `logicle.web_search` changes nothing in the requests to the OpenAI, Anthropic
  and Google models that declare it. Only models reached through the chat
  completions API would receive its options.
- Google models never receive `includeServerSideToolInvocations`.
- MCP `resource_link` results reach the model as JSON and are not read.
- An OpenAPI answer that is empty and has no content type is reported as
  "Unexpected end of JSON input". A `multipart` answer counts as a success even
  when its status is an error.
- To list its functions, a sandboxed MCP command is started with all the
  environment of the server, `DATABASE_URL` and `NEXTAUTH_SECRET` included. The
  process that serves a conversation is not.

Files and access:

- When the stored content of a file is lost, a chat reports "Internal error", and
  a download stays open for some seconds before it fails.
- The token estimates accept any file id, so they reveal the approximate size of
  a file the user cannot read. Its content is never revealed.
- The scopes of an API key are enforced only for satellites.

Telemetry has the outgoing requests and the log, but no span for the incoming
request, so the user of a trace is unknown. Each trace is sent twice, as JSON and
as protobuf. The log includes the arguments and results of tools.

## Coverage

To see which backend lines the suite runs, start the servers with V8 coverage:

```sh
CONTRACT_SERVER_COMMAND="NODE_V8_COVERAGE=/tmp/coverage node dist-server/server.js" \
  pnpm run test:contract:run
```

The server has to exit by itself on `SIGTERM` to write its data, and code that
runs in worker threads (text extraction, file analysis, tokenizers) is not seen.
Measured this way, the suite runs about 88% of the lines, not counting the
workers. What remains is mostly the handling of errors that cannot be caused from
outside.

## Not covered

- The real services. Meilisearch, the providers and the object store are played
  by the tests with the part of their API that the server uses.
- Orphan cleanup, which is disabled in the current backend.
- The pages of the frontend. Only the way they are served is covered.
- Migrations of a database that already has data. Upgrade it with this backend
  before moving to another one.
- `HttpReadOnlyStorage` and `DbBlobStorage`, used only by the evaluation scripts.
- Redacted thinking of Anthropic models.
