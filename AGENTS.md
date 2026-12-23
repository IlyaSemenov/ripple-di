# Ripple DI Agent Guide

## Overview

Ripple DI provides scoped dependency injection for TypeScript applications.
Application code imports its dependencies and reads them as normal function calls, while wiring and overrides stay at context boundaries.

Before changing the public API, resolution or reuse behavior, lifecycle, supported runtimes, or user documentation, read the pages of the user documentation in [docs/](docs/) that the change affects.

Before changing code in `src/`, read the parts of the [architecture](contributing/architecture.md) that cover it: they state the contracts to preserve.

Before starting a task, find the documents that cover it in the [project documentation](CONTRIBUTING.md#documentation) and read them.

## Scope

- Keep production code in `src/`.
- Keep `src/index.ts` limited to implementation selection and public exports, and `src/api.ts` to explicit public exports.
- Export from `src/api.ts` every type that the inferred types of public values reference, so that the declarations of a consumer module can name them; the package test emits such declarations.
- Treat `package.json` exports and supported runtimes as public contracts.
- Name a directory of one concept in the singular, such as `parser/`, and a directory of like items in the plural, such as `rules/`.

## Design

- With every change, look for refactorings that reduce the complexity of the code it touches, such as duplicated logic or a concept spread over several modules.
  Make those that ease the change, and propose the others in the final report, listed apart from its fixes.
- Before adding a helper, search for an existing one that does the same.
- Give a domain rule or contract a function of its own at its first use, such as how provisions are normalized or which values a disposer option accepts, so that the next use finds it; move such a function to a module of its own when several modules use it.
  Do not extract code that only looks alike.
- Split a module when it holds several distinct concepts that read better apart.
- Check a call or a value that types reject against an interface whose only property is named after the reason, such as `NotAKey`, rather than against `never`, so that the error tells the reason.
  Give the property the details that users need to fix the call, such as the accepted keys, or `never` when there are none.
- Do not reshape existing code for an item of the backlog before its work starts.
  When a change introduces a concept that an item of the backlog will extend, such as an option set or an event type, name and shape it for that item too.

## Refactoring

- When moving or splitting code, move its tests to follow it.

## Tests

- Before adding or moving a test, read the [testing conventions](contributing/conventions/testing.md).

## Documentation

- Update the affected site pages together with a change to the public API or behavior, as the [user documentation conventions](contributing/conventions/documentation/user-documentation.md) describe.
- When a change makes a statement in a document false or produces knowledge that would change what its reader decides, update the document that owns it, as the [documentation conventions](contributing/conventions/documentation.md) describe.
  Fix a false statement rather than add an explanation next to it.
- Mention a rejected alternative only as a one-clause reason or in a [decision](contributing/conventions/documentation.md#decisions).
- Before changing a design that a decision records, read the decision and update it in the same change.
- Record deferred work as a [backlog item](contributing/conventions/documentation/backlog.md); when the [backlog](backlog.md) has an item for the task, update the item in the same change.
- Add JSDoc to every exported declaration and to internal helpers whose contract, inputs, output, or failure behavior is not obvious.
- Add inline comments beside every non-obvious invariant, algorithmic choice, safety constraint, and intentionally limited behavior.
- Update nearby JSDoc and inline comments whenever the documented code changes, and remove comments that no longer apply.
- Write public documentation and JSDoc text for an application developer who does not know Ripple DI internals.
- Do not narrate self-evident syntax or restate what a name already communicates.
- Describe a default only when readers need it to make a decision or avoid surprising behavior.
- Use One Sentence Per Line for connected prose, including JSDoc and code comments: do not wrap a sentence across lines.
- Keep semantically connected explanations as prose paragraphs, and use lists for separate assertions.
- Link a file of another repository by a tag or a commit, such as of the version you checked, never by a branch such as `main`, whose file changes.
  Link the description of a library as a whole, such as its README, without a version.

## Changesets

- Add changesets as [.changeset/README.md](.changeset/README.md) describes.
- Do not start a commit subject with `Release `: the test workflow skips such commits as release commits.

## Checks

- Run the `types` script when public types or TypeScript configuration change.
- Run the `test` script when behavior changes, and the model-based suite on more seeds after a change to resolution, reuse, ownership, or disposal, as the [testing conventions](contributing/conventions/testing.md#running-the-model-based-tests) describe.
- Run the `test:package` script when package exports, declarations, the build configuration, code that depends on the APIs of the runtime, sharing between copies, or supported versions change; it builds the package first.
- Run the `docs:build` script when site pages or the VitePress configuration change.
- Run `bun dedupe` after changing dependencies: the test workflow fails when `bun.lock` has duplicate versions.
