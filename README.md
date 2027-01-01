# blood-tailcall

Runs [Tailcall](https://github.com/tailcallhq/tailcall) configurations: GraphQL in; REST, gRPC and GraphQL calls out; no resolver code. Written from scratch in Blood 0.0.28.

**This is an experiment.** It has had no security review. Do not use it in production.

```sh
export PATH=$HOME/.blood/bin:$PATH
blood build cli.main --release -o ./blood-tailcall
./blood-tailcall check server.graphql types.graphql
./blood-tailcall start server.graphql types.graphql
```

| Area | Supported |
|---|---|
| Sources | `@http`, `@grpc` (`.proto` files or reflection), `@graphQL`, `@call`, `@expr`, `@js`, each with `batchKey` and `dedupe` where Tailcall has them |
| Connections | `http://`, `https://` (TLS 1.3 only), HTTP/2, proxies |
| Schema | `@modify`, `@omit`, `@addField`, `@alias`, `@discriminate`, `@link`, interfaces, unions, federation |
| Operation | `@cache`, `httpCache`, `@protected` (basic auth and JWT), CORS, `@rest`, batched requests, scripts for `onRequest` and `onResponseBody` |
| Telemetry | Traces, metrics and logs over OTLP/HTTP, Prometheus, stdout, W3C trace context and baggage |

Anything else stops the start with an error that names it. Settings can also be in `.yml`, `.yaml` or `.json` files with `server`, `upstream`, `telemetry` and `links`, as in Tailcall: `blood-tailcall start config.yml types.graphql`. Types are always GraphQL.

To trust your own certificate authority, name its PEM file in `SSL_CERT_FILE`. It then replaces the system's list.

| Document | Holds |
|---|---|
| [docs/results.md](docs/results.md) | Speed, correctness, and what Blood made hard |
| [docs/differences.md](docs/differences.md) | Where it departs from Tailcall 1.6.14, and what is missing |
| [docs/telemetry.md](docs/telemetry.md) | Trace context, export, and how shared calls are traced |
| [docs/plan.md](docs/plan.md) | Design |
| [docs/research.md](docs/research.md) | What Tailcall did, what Blood offers |

## Checks

There is no hosted CI. Git hooks run the checks here, through [hk](https://hk.jdx.dev). Set them up once with `mise trust && mise install && hk install --mise`.

| When | What | Time on an M1 Pro |
|---|---|---|
| Every commit | Looks for secrets, conflict markers and large files | Under 1 s |
| Every push that changes code | `scripts/check.sh`: build, unit tests, and every test below that needs no Tailcall | 30 to 60 s |
| By hand | `scripts/check.sh --asan` and `--tsan`: the same traffic against builds that report memory errors and data races | 30 to 60 s each |
| By hand | `scripts/linux.sh`: build and test on Linux arm64 in Docker. The binary goes to `dist/linux-arm64` | 1.5 minutes, the first time 3 |

One by one, and with the comparisons against Tailcall:

`TAILCALL` is the 1.6.14 binary, `SOURCE` a clone of `9bany/tailcall`, `OHA` the `oha` load generator.

```sh
blood test cli engine gql login rpc schema script server tape
python3 tests/hostile.py ./blood-tailcall
bun tests/sharing.ts $PWD/blood-tailcall
python3 tests/leak.py ./blood-tailcall
bun tests/tracing.ts $PWD/blood-tailcall
bun tests/secure.ts $PWD/blood-tailcall
bun tests/conformance/execution.ts $PWD/blood-tailcall $TAILCALL $SOURCE
FORMAT=yml bun tests/conformance/execution.ts $PWD/blood-tailcall $TAILCALL $SOURCE
bun tests/conformance/config.ts $PWD/blood-tailcall $TAILCALL CONFIG_DIRECTORY
(cd bench/mock && go build -o mock .) && python3 bench/run.py ./blood-tailcall $TAILCALL $OHA
```

`blood check` and `blood lint` need the package names too. Without them they stop at the command line tool inside BloodJS, which we give no permissions. For the same reason `blood test` ends with `refused=17` although every test passes.

`bench/graphql-benchmarks.graphql` comes from [tailcallhq/graphql-benchmarks](https://github.com/tailcallhq/graphql-benchmarks). Tailcall's test cases are (c) Tailcall Inc., Apache-2.0. They are read from a clone and not copied here.

## Licence

[MIT](LICENSE). Licences of what is built into the binary: [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
