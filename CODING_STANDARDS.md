# Coding Standards

Rules the review agent enforces that no linter can decide for you. Deterministic rules live in `eslint.config.js` and `tsconfig.json`; do not restate them here.

## Testing

- **Default-config coverage.** Every routing or stop branch must have a test that reaches it with the shipped configuration (`maxAttemptsPerTask: 3`, `maxConsecutiveSameError: 2`). A branch reachable only by overriding config in the test is a dead path; report it.
- **Isolation claims on a clean target.** Tests asserting "the target repo stays clean" must use a repository with no pre-existing ignore rules for `.supervisor/`. A fixture that ignores the artifact directory hides pollution.
- **Real adapter for adapter behaviour.** When the behaviour under test is the adapter's own (atomic write, load validation, permission and rename semantics), test the real adapter. A fake stands in for the port to test the caller's orchestration; it does not answer what the real adapter does with the same input.
- **Composition-root coverage per subcommand.** Every CLI subcommand has at least one test that enters through `main` with injected ports. Testing only the inner command function leaves wiring (environment gates, dependency assembly, exit codes) unverified.
- **Fake command runners dispatch on the command spec.** A fake that infers "this is the target command" from `cwd` alone leaks setup commands into intake output; match on `CommandSpec.command`/`args` instead.
- **Path assertions normalize separators.** Anything comparing or asserting absolute paths runs on Windows and POSIX: convert `\` to `/` before matching, and never assert raw `join()` output.

## Boundaries

- Port implementations and CLI assembly return `Result` for domain failures. Exceptions are reserved for programmer bugs.
- A field the spec declares required stays required. Make it required and update the fixtures; an optional field added to keep an existing test untouched is a finding.
- Tests sit beside the file under test; every port has at least one fake used as a second adapter.
