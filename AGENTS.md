# blood-tailcall

A GraphQL server in Blood 0.0.28 that runs Tailcall configurations. An experiment, not for production.

- Start with [docs/plan.md](docs/plan.md) for the design. Differences from Tailcall belong in [docs/differences.md](docs/differences.md).
- `export PATH=$HOME/.blood/bin:$PATH`, then `blood check P`, `blood test P`, `blood lint P` with P = `cli engine gql login rpc schema script server tape`, and `blood build cli.main --release -o ./blood-tailcall`.
- Without package names these stop at BloodJS, whose command line tool we grant nothing. `refused=17` from `blood test` is that, and only `failed=` counts.
- Outside data must never trap: no unchecked index, no plain arithmetic that can overflow on sizes from a request or reply. A trap ends the whole process.
- `engine`, `schema`, `gql`, `rpc`, `login`, `script` and `tape` do no I/O. Sockets stay in `server`.
- An unknown or unsupported directive or option is an error with its place, never ignored.
- `scripts/check.sh` builds and runs all of these but the conformance scripts. The pre-push hook runs it, so do not skip it with `--no-verify`. There is no hosted CI on purpose.
- After a change in `server` run `tests/hostile.py`, `tests/leak.py`, `tests/sharing.ts`, `tests/tracing.ts` and `tests/secure.ts`. After a change in `schema` or `engine` run the conformance scripts. README.md has the commands.
- Do not claim a speed gain without `bench/run.py` on a quiet machine.
- Work may only be shared between clients when everything an upstream can see is in the key (`push_part`). Turn a key into text with `tape.name_of`, never with `into_str_lossy`, which makes different bytes equal. Trace ids are the one exception.
- Pushing finished, tested work to `main` is fine. Ask Kevin before making the repository public or publishing a package.
