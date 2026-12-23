# Testing

## Placing tests

- Keep focused module tests beside their source: `foo.test.ts` and `foo.type-test.ts` test `foo.ts`.
- Test each behavior at the lowest level that can check it: a helper directly, a module that combines helpers by its own unit tests.
- Keep a test helper that builds or reads internals beside them in `src/<module>/testing.ts`, so that nothing outside `src/` imports from `src/`.
- Keep in `tests/` the subsystem and integration tests, the tests of public type inference, and the package-boundary tests, importing the package by name: they see only the public API.
  The test configuration resolves the name to `src/`, and only the package test checks the build; [a decision](../decisions/testing/package-tests-on-sources.md) weighs the alternatives.
- Add a scenario to the package test only if it can pass on the sources and fail because of how the package is built, published, installed, resolved, or imported, or because of an API that differs between the runtimes; npm-consumer's [guide to choosing what to test](https://github.com/IlyaSemenov/npm-consumer#choosing-what-to-test) lists such scenarios.
- Export a value of every new kind that users create with the package, from `tests/package/fixtures/app.ts`, so that the package test emits its declaration.
- Give each kind of test a file suffix that tells which script runs it:
  - `*.test.ts`: runtime tests, which the `test` script runs.
  - `*.type-test.ts`: compile-only type tests, which only the `types` script checks.
  - `*.package-test.ts`: the package test, which the `test:package` script runs after the build.
- Give a new kind of test that needs a run of its own, such as browser tests with a separate runner, a suffix of its own, so that the `test` script does not pick it up.

### Subjects of the test files

- `tests/api.test.ts` covers consumer syntax and public type inference.
- `tests/runtime.test.ts` covers runtime APIs, installation semantics, isolation, and cross-runtime boundaries.
- `tests/resolution.test.ts` covers tracking, promotion, and resolution errors.
- `tests/inspection.test.ts` covers the inputs that `inspectDependency` lists.
- `tests/scope-lifecycle.test.ts` covers scope creation, async context, ownership, disposal, retirement, close, and leaked scopes.
- `tests/overrides.test.ts` covers override runners, their layers, value overrides, and per-call isolation.
- `tests/model-based.test.ts` compares the values, identity sharing, ownership, and disposal of generated graphs with a deterministic reference model.
- `tests/awaitable.ts` provides the shared awaitable test double and holds no tests.
- `tests/script.ts` runs a script in a separate Bun process, where unhandled rejections fail the process, and holds no tests.
- `tests/package/consumer.package-test.ts` checks the packed package in a consumer project: the declarations of its modules, running on every supported runtime, and several copies of the package, installed and bundled.
  Its fixtures import the package by name, and the ones that run are JavaScript, because the minimum Node.js version cannot run TypeScript.

## Running the model-based tests

- After a change to resolution, reuse, ownership, or disposal, run the model-based suite on more seeds, such as `MODEL_SEED_COUNT=100000 bun test tests/model-based.test.ts`.
- Replay a failing seed with `MODEL_SEED_START=<seed> MODEL_SEED_COUNT=1`.

## Writing tests

- Keep tests deterministic so a failure repeats on every run.
  Generate random inputs from an explicit seed and print the seed in failure messages so the failing input can be replayed.
- Order the tests of a file and of each `describe` block as the chapters of a description of the contract: the main case first, then its variations, errors, and edge cases.
  Add a new test at its place in this order rather than at the end of its file or block.
- Add a `describe` block where the file gives a reason for it: several APIs or behaviors in one file, or a fixture that belongs to some cases but not all.
  Name such a block after what it covers and keep its fixtures inside it.
- Distinguish several same-kind values by role rather than by order.
  When values differ only by order, number them with digits instead of ordinal words.
