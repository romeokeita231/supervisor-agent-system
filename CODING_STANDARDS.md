# Coding Standards

Rules the review agent enforces that no linter can decide for you. Deterministic rules live in `eslint.config.js` and `tsconfig.json`; do not restate them here.

## Testing

- **Default-config coverage.** Every routing or stop branch must have a test that reaches it with the shipped configuration (`maxAttemptsPerTask: 3`, `maxConsecutiveSameError: 2`, `globalAttemptMultiplier: 3`). A branch reachable only by overriding config in the test is a dead path; report it.
- **Isolation claims on a clean target.** Tests asserting "the target repo stays clean" must use a repository with no pre-existing ignore rules for `.supervisor/`. A fixture that ignores the artifact directory hides pollution.

## Boundaries

- Port implementations and CLI assembly return `Result` for domain failures. Exceptions are reserved for programmer bugs.
- Tests sit beside the file under test; every port has at least one fake used as a second adapter.
