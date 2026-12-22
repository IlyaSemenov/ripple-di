# ripple-di

## 3.4.0

### Minor Changes

- d088f96: Add `reset()`, which cleans up like `dispose()` but leaves the runtime ready for use, such as for hot reload.

### Patch Changes

- cb73304: Fix a value never being cleaned up when it is first requested while a scope or installation it depends on is closing.
- adc3655: Fix `scope.run` throwing "A dependency-aware memo requires an object receiver" on Node.js when its callback is a function created with `memoize`.

## 3.3.1

### Patch Changes

- c3357a8: Fix a process crash when a dependency factory or memo computation returns a promise that rejects.
- 20a980d: Fix a detached stream disposing its dependencies while a concurrent read of a custom iterator is still running.
- 36fa3cc: Fix TypeScript errors when calling `next()`, `return()`, or `throw()` directly on a detached stream.
- 6d3991e: Fix the signal of an open detached stream not aborting when its installation closes or the runtime is disposed.
- f4e3bee: Fix missed cleanup when a disposer getter of a factory-created value closes its owning scope.
- 0789d63: Fix double disposal of a value when its `Symbol.dispose` or `Symbol.asyncDispose` getter creates another scope with the same provision.
- 3fb38d0: Throw `ProvisionScopeOperationError` when a `Symbol.dispose` getter or a provision factory creates, closes, or installs scopes.

## 3.3.0

### Minor Changes

- 9e82c91: Add `inspectDependency`, which lists the dependencies that a value was built from, so tests can find why a value is built again in each scope.

## 3.2.0

### Minor Changes

- d4bd9fe: Add the `ripple-di/shared` entry: loading it before other copies of the same exact version lets separately installed or bundled copies share one implementation, including dependencies, scopes, installation, shutdown, and error classes.
  Copies of another version throw during import instead of starting a separate graph.

## 3.1.1

### Patch Changes

- f049d54: Report the closing owner in `ScopeClosedError` when a child reads an unavailable dependency.
- 51b8244: Include dependency names in `MemoCycleError` paths when a memo cycle passes through dependency factories.
- f1ccdca: Use `Computation` for both factories and memos in `CrossScopeResolutionError` messages.

## 3.1.0

### Minor Changes

- d338d2b: Add cancellation support to `createDetachedStream` through an optional `{ signal }` and a signal passed to `open`.

## 3.0.0

### Major Changes

- e444e85: Rename `withDetachedContext` to `runDetached` and remove `withDetachedOverrides`.
  Add `createDetachedStream`, which opens an async source that keeps the current dependency context for every read.

## 2.4.1

### Patch Changes

- dd4c7b2: Fix implicit-any errors in `defineFactoryDependency` and `runtime.defineFactoryDependency` when passing a factory as the only argument with an explicit factory type.

## 2.4.0

### Minor Changes

- c9a032b: Add `withoutProvider(dependency)` to make a dependency unavailable.

## 2.3.3

### Patch Changes

- 5020564: Export `ProvisionCollectionInput` so wrappers around `install` and `collectProvisions` can type their accepted inputs directly.

## 2.3.2

### Patch Changes

- 435638e: Allow `defineFactoryDependency<TFactory>()` to declare a factory dependency without a built-in implementation.

## 2.3.1

### Patch Changes

- 6491307: Allow `install` to accept the same individual, listed, and conditional provision inputs as `collectProvisions` without an intermediate collection.

## 2.3.0

### Minor Changes

- 71effe1: Add `collectProvisions` for combining individual, listed, and conditional provisions into one installation input.

## 2.2.0

### Minor Changes

- 0f67797: Add dependency-aware memoization for object getters, zero-argument methods, and standalone computations.

## 2.1.0

### Minor Changes

- cecb255: Add `defineFactoryDependency` for defining overrideable factories that application code calls directly with runtime arguments.

## 2.0.0

### Major Changes

- 1a79ade: Use `dispose: true` to clean up dependency values through `Symbol.asyncDispose` or `Symbol.dispose`, and use `Scope`, `Installation`, and `Runtime` with `await using`.
  Node.js 18.18 or newer is now required.

## 1.2.0

### Minor Changes

- 4ab721d: Add `withDetachedContext` to continue all current override layers outside their original scope lifecycle.

## 1.1.0

### Minor Changes

- 6b3dbe8: Add `withDetachedOverrides` for scoped work that does not inherit the current ambient scope.

## 1.0.1

### Patch Changes

- 5d2ac70: Make dependency errors easier to trace by showing where unnamed dependencies were defined and using named factories as diagnostic names.

## 1.0.0

### Major Changes

- db8e650: Initial release.
