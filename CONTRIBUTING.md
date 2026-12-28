# Contributing to Ripple DI

This guide covers working on the package; the [user documentation](docs/) covers using it.

## Setup

Install the tools of `mise.toml` with [mise](https://mise.jdx.dev), then the dependencies:

```sh
mise install
bun install
```

Run a script below with `bun run <script>`.

## Scripts

- `test`: runs the tests.
- `types`: type-checks the sources and the tests.
- `lint`: lints and formats the code, fixing what it can.
- `build`: builds the package into `dist/`.
- `test:package`: builds the package and tests it as a consumer installs it.
- `docs:dev`: serves the documentation site and reloads it on changes.
- `docs:build`: builds the documentation site into `docs/.vitepress/dist/`.
- `bench` and `bench:memory`: measure the speed and the memory usage of the built package, as the [benchmarks guide](contributing/development/benchmarks.md) describes.

## Documentation

- [Agent instructions](AGENTS.md): rules for code, documentation, and checks that every change follows.
- [Architecture](contributing/architecture.md): the model of runtimes, scopes, and dependencies, which module owns each part of it, and the contracts to preserve when changing them.
- Conventions:
  - [Documentation](contributing/conventions/documentation.md): where to record knowledge, and how to write each kind of document.
  - [User documentation](contributing/conventions/documentation/user-documentation.md): how to write the package documentation for its users.
  - [Testing](contributing/conventions/testing.md): where to place tests and how to write them.
  - [Supported versions](contributing/conventions/supported-versions.md): how to change the supported versions of TypeScript and the runtimes.
- Development:
  - [Benchmarks](contributing/development/benchmarks.md): how to time operations and measure memory usage, before and after changing code to make it faster or use less memory.
  - [Publishing the documentation site](contributing/development/publishing-docs.md): when the site is published, and how to publish it between releases.
- [Decisions](contributing/decisions.md): trade-offs between designs, to weigh before proposing another design.
- [Backlog](backlog.md): work to do, ideas, and questions to research.
- [Changesets](.changeset/README.md): how to describe a user-visible change for its release.
