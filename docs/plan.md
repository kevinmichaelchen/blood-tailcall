# Plan

**Recommendation: go**, as an experiment. Blood has the hard parts (sockets, HTTP parsing, threads), the missing part is GraphQL itself, and Tailcall left clear room to be both safer and closer to the specification.

## Design

One event loop per CPU core. Each loop owns its client connections, upstream connections and cached query plans. Loops share one table, behind a lock, with the names of the work in progress. It lets a loop join a `dedupe` request that another loop has already sent. Without it, ten loops made ten times the upstream calls and lost to Tailcall on N+1.

| Package | Holds | Does no I/O |
|---|---|---|
| `tape` | JSON as a flat list of nodes that point into the original bytes | yes |
| `gql` | GraphQL lexer and parser, for schemas and queries | yes |
| `rpc` | Protobuf: `.proto` files, descriptors, messages to and from JSON | yes |
| `login` | Passwords and signed tokens for `@protected` | yes |
| `script` | JavaScript for `@js`, `onRequest` and `onResponseBody`, in BloodJS | yes |
| `schema` | Turns config files into a checked schema. Directives, templates, N+1 detection | yes |
| `engine` | Validates queries, plans them, says which upstream calls are needed, writes the response | yes |
| `server` | The event loop: clients, upstreams, timeouts, limits | no |
| `cli` | `start` and `check` | no |

`engine` never touches a socket. It hands out upstream requests and takes back replies, so it can be tested without a network.

Why it could be fast: query plans are cached, upstream JSON is never turned into a tree of objects, and scalar values are copied from the upstream bytes straight into the response.

## First scope

- GraphQL queries and mutations: variables, fragments, aliases, `@skip`, `@include`, introspection, full validation.
- `@server`, `@upstream`, `@http` (GET and others, URL templates, `query`, `headers`, `body`, `batchKey` on GET, `dedupe`), constant and templated `@expr`.
- `check`, with N+1 detection.
- Anything else in a config is an error that names the directive or option.

Not in the first scope, and added since: everything else in [research.md](research.md). What is still missing is in [differences.md](differences.md).

## Steps

1. Packages `tape`, `gql`, `schema`, `engine` with unit tests and random-input tests.
2. `server` and `cli`.
3. Run the same requests against Tailcall 1.6.14 and this server, and compare.
4. Measure both with the same local upstream.

## When to stop

Stop if the event loop cannot beat Tailcall on the simple `posts` query, or if hostile input can still crash the server after a fix attempt.
