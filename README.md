# blood-tailcall

Runs [Tailcall](https://github.com/tailcallhq/tailcall) configurations: GraphQL in, REST calls out, no resolver code. Written from scratch in Blood 0.0.28.

**This is an experiment.** It has had no security review. Do not use it in production.

```sh
export PATH=$HOME/.blood/bin:$PATH
blood build cli.main --release -o ./blood-tailcall
./blood-tailcall check server.graphql types.graphql
./blood-tailcall start server.graphql types.graphql
```

Supported: `@server`, `@upstream`, `@http` (with `batchKey` and `dedupe`), `@expr`, `@telemetry` (traces over OTLP/HTTP), W3C trace context and baggage, queries, mutations, introspection. Anything else stops the start with an error that names it.

| Document | Holds |
|---|---|
| [docs/results.md](docs/results.md) | Speed, correctness, and what Blood made hard |
| [docs/differences.md](docs/differences.md) | Where it departs from Tailcall 1.6.14, and what is missing |
| [docs/telemetry.md](docs/telemetry.md) | Trace context, export, and how shared calls are traced |
| [docs/plan.md](docs/plan.md) | Design |
| [docs/research.md](docs/research.md) | What Tailcall did, what Blood offers |

## Checks

`TAILCALL` is the 1.6.14 binary, `SOURCE` a clone of `9bany/tailcall`, `OHA` the `oha` load generator.

```sh
blood test
python3 tests/hostile.py ./blood-tailcall
bun tests/sharing.ts $PWD/blood-tailcall
python3 tests/leak.py ./blood-tailcall
bun tests/tracing.ts $PWD/blood-tailcall
bun tests/conformance/execution.ts $PWD/blood-tailcall $TAILCALL $SOURCE
bun tests/conformance/config.ts $PWD/blood-tailcall $TAILCALL CONFIG_DIRECTORY
(cd bench/mock && go build -o mock .) && python3 bench/run.py ./blood-tailcall $TAILCALL $OHA
```

`bench/graphql-benchmarks.graphql` comes from [tailcallhq/graphql-benchmarks](https://github.com/tailcallhq/graphql-benchmarks). Tailcall's test cases are (c) Tailcall Inc., Apache-2.0. They are read from a clone and not copied here.
