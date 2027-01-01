# blood-tailcall

A GraphQL server in Blood 0.0.28 that runs Tailcall configurations. An experiment, not for production.

- Start with [docs/plan.md](docs/plan.md) for the design. Differences from Tailcall belong in [docs/differences.md](docs/differences.md).
- `export PATH=$HOME/.blood/bin:$PATH`, then `blood check`, `blood test [PACKAGE]`, `blood lint`, and `blood build cli.main --release -o ./blood-tailcall`.
- Outside data must never trap: no unchecked index, no plain arithmetic that can overflow on sizes from a request or reply. A trap ends the whole process.
- `engine`, `schema`, `gql` and `tape` do no I/O. Sockets stay in `server`.
- An unknown or unsupported directive or option is an error with its place, never ignored.
- After a change in `server` run `tests/hostile.py`, `tests/leak.py`, `tests/sharing.ts` and `tests/tracing.ts`. After a change in `schema` or `engine` run the conformance scripts. README.md has the commands.
- Do not claim a speed gain without `bench/run.py` on a quiet machine.
- Work may only be shared between clients when everything an upstream can see is in the key (`push_part`). Trace ids are the one exception.
- Pushing finished, tested work to `main` is fine. Ask Kevin before making the repository public or publishing a package.
