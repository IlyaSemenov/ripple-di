# Architecture

A dependency is a callable definition such as `useConfig` or `useDb`.
A runtime owns one independent set of dependency definitions, cached values, ownership, and shutdown lifecycle.
A scope is an inherited view inside a runtime that applies a fixed set of overrides without mutating its parent.
An installation is a long-lived immutable scope overlay used as the runtime's default application wiring.

Factories record the dependencies they actually call.
An override recreates only the affected part of the graph, while unrelated values keep their existing identity.
Cleanup belongs to the scope that owns a value, and closing a scope also closes its descendants.

Module-level functions delegate to one built-in global runtime, so the usual single-runtime application does not create a runtime explicitly.

## Code map

- `dependency.ts` defines the public `Dependency` contract, creates callable definitions, and owns their private metadata.
- `provide.ts` defines typed provisions and owns their private metadata.
- `value.ts` defines the public `asValue` marker for factory results and owns its private metadata.
- `graph.ts` defines the internal provider, stamp, `Cell`, and context model.
- `evaluation.ts` owns module-local synchronous tracking for dependency factories and memo computations, plus factory cycle paths.
- `memo.ts` owns dependency-aware memo storage, the zero-argument primitive, and its decorator.
- `resolution.ts` implements provider lookup, tracking, validation, promotion, and cycle detection.
- `inspection.ts` defines the public `DependencyInspection` contract and lists the recorded inputs of a resolved value.
- `runtime.ts` defines the `Runtime` and `Installation` contracts and owns runtime creation, dependency definitions, callable routing, and root installation.
- `global.ts` owns the built-in global runtime and the module-level API that delegates to it.
- `scope.ts` defines the `Scope` contract and owns provision validation and binding, async context, and lifecycle boundaries.
- `detached.ts` defines the `DetachedStream` contract and owns layer snapshots, their reproduction, and detached callbacks and streams.
- `overrides.ts` defines the `OverrideRunner` and `ValueOverride` contracts and owns reusable override layers and helpers.
- `api.ts` lists the public exports of this copy's own implementation.
- `sharing.ts` owns the realm-wide shared implementation record, its version check, and the diagnostic for values from another package copy.
- `shared.ts` is the `ripple-di/shared` opt-in entry that publishes this copy's implementation.
- `index.ts` exports the public API of the selected implementation.

Keep `api.ts` limited to explicit public exports because owner modules also export symbols for internal collaboration.
Mirror every value export of `api.ts` in the destructured export of `index.ts`, and add a type alias there for every exported class.
Do not collapse these responsibilities into a generic `internal.ts` module.
Keep exported `RippleError` subclasses in `errors.ts`, even when only one subsystem throws them.
Keep non-public invariant errors next to the subsystem that owns the invariant.

## Runtimes and scopes

Every dependency belongs to the runtime that defined it.
Dependencies and provisions cannot cross runtime boundaries.
Runtime state, built-in bindings, cells, and lifecycle are never shared between runtime instances.

Scopes have immutable provider bindings and mutable caches and lifecycle state.
Direct values resolve through `BindingStamp` identity without creating cells.
Factory-created values resolve through `CellStamp` identity and record effective dependencies from callable reads and nested memo computations.
Factory-created values are reused whenever their provider and recorded dependency stamps still match.

- Model scope-local values through explicit dependency bindings; do not add a separate per-scope sharing mode.
- Keep scope ancestry out of the public `Scope` contract so typed scope handles cannot expose an installation or the runtime root.
  Treat concrete `ScopeImpl` properties as internal implementation state, not as a hardened JavaScript capability boundary.
- Callable dispatch order is tracking frame, the owning runtime's `AsyncLocalStorage`, then its active installation or root scope.
- `Runtime` convenience methods use the same current scope selection, except detached APIs, which create temporary children of the runtime's active installation or root and remain part of that base scope's lifecycle.
- Keep every `Runtime` method available as a module-level function that delegates to the built-in global runtime.
- Filled scope view caches are never invalidated.

## Dependencies and factories

- Factories are synchronous and a factory that returns an unmarked native promise is rejected.
  Mark a rejected factory or memo promise handled, so its own failure is not reported as an unhandled rejection, and report the Ripple error even when marking fails.
  Do not replace promise detection with a structural `then` check.
  Keep the options-only overload of `defineDependency` before its factory-first overload so TypeScript reports invalid values against `() => T`.
  A factory passed as the first argument is the only way to define a built-in fallback; do not add `default`, `value`, or `initial` options.
  Factories may resolve dependencies from their current scope but cannot manage installation or scope context and lifecycle in their own runtime.
  Look up the standard disposer of a factory value inside the factory's evaluation frame, so its getters follow the same rules and their dependency reads are recorded as inputs of the value.
- Keep the factory-first overload of `defineFactoryDependency` before its options-only overload in the `Runtime` interface, runtime implementation, and module-level function.
- The module-local synchronous tracking and factory evaluation stacks are shared by every runtime created by one package copy, and by every copy that uses its implementation.
- Select dependency diagnostic names in this order: explicit `options.name`, non-empty `factory.name`, then `dependency#N` with the definition site captured at `defineDependency`.

## Provisions

- Accept one provision or a list of them wherever provisions are supplied, and normalize the input once in the scope-creation boundary rather than in each entry point.
- Code that runs while a runtime reads provisions, such as a disposer getter of a provided value, a getter of a provision list element, or an override runner's provision factory, cannot manage installations or scopes in that runtime.
  Run user code that supplies provisions through `readProvisions`.
  After checking that child creation is allowed, keep input normalization, validation, and child construction together inside one `readProvisions` call.
- Keep `withoutProvider` as a reusable missing-provider binding that masks inherited providers and built-in factories.
  Report blocked reads through the normal `MissingProviderError` resolution path, allow child provisions to replace the binding, and preserve it in detached contexts.
  Do not dispose or invalidate ancestor values when installing or closing a removal binding.

## Ownership and disposal

- Only a cell owner registers and runs its disposer.
- Register directly supplied owned values during scope creation so they are disposed even when unread.
- A dependency disposer applies only to values owned by Ripple DI: its built-in factory, `provideFactory`, and `provide` with `dispose: true`.
  `dispose: true` in `defineDependency` uses `Symbol.asyncDispose` with `Symbol.dispose` as its fallback, captured when the value receives its owner.
  Call one captured method with the value as its receiver and never call both; ignore the result of `Symbol.dispose` and await the result of `Symbol.asyncDispose`.
  An explicit dependency disposer takes precedence over the standard disposal protocol.
  Values passed to plain `provide` are borrowed unless an explicit `options.dispose` callback transfers ownership to the receiving scope or installation.
  Keep `options.dispose: true` as reuse of the dependency's configured disposer and reject it when no disposer is configured.
  An explicit `options.dispose` callback applies to the supplied value instead of the dependency's configured disposer.
  Use `TypeError` for invalid immediate API arguments; reserve RippleError subclasses for resolution and lifecycle failures.
  An owned-value provision can be installed for only one scope or installation; borrowed-value and factory provisions remain reusable.
  Values created by `provideFactory` are owned by the receiving scope or installation and use the dependency's configured disposer.
- Disposers and their async descendants cannot resolve dependencies or manage installations or scopes in the runtime being closed.
  Run them with their closing owner as both the ambient scope and teardown context.
  All teardown errors are aggregated after cleanup continues.
- While a scope closes, its descendants that have not started closing stay usable.
  Reject a factory whose provider belongs to a closing scope before running it, and reject the factory's read of a value provided by a closing scope.

## Installations

- Model an active installation as one immutable child of the root selected as the default base scope.
  Reject installation while another installation or any earlier scope is unfinished.
  Detach it as the default before force-closing its complete subtree.
  Track the detached installation until close settles so a replacement attempt reports pending cleanup separately from unrelated live scopes.
- Check installation lifecycle guards on every `close()` call, including calls after close has settled.
  Keep close bookkeeping in the returned promise chain so ignored teardown failures remain unhandled rejections.
  Keep `Scope`, `Installation`, and `Runtime` asynchronously disposable by delegating `Symbol.asyncDispose` to their existing `close()` or `dispose()` method.

## Resetting a runtime

- `Runtime.reset()` closes the root exactly as `dispose()` does, and only after that close settles replaces the root and drops the default providers bound to it.
  Never open the new root earlier: a live scope of the old root would resolve default providers of the new one.
  Until then the root rejects reads, scope creation, and installation with `ScopeClosedError`, while a descendant that has not started closing keeps serving its own values, as during `dispose()`.
  A failed cleanup rejects the reset but still reopens the runtime.
  Concurrent and reentrant resets share one promise, which settles together with the reopening, `dispose()` during a reset keeps the runtime closed, and `reset()` after `dispose()` throws `ScopeClosedError`.

## Overrides

- Overrides create child scopes and never mutate existing scopes.
  An override runner is immutable: `extend()` returns a new runner, and every `run()` call re-invokes each layer's provision factory and enters one child scope per layer, outermost layer first.
  `wrap()` performs one `run()` per call of the returned function, forwards its arguments and receiver, and prepares nothing before it is called.
  A value override builds one provision per call from the options fixed when it was created, and rejects a dependency of another runtime when it is created rather than when it is called.
  Reject a provision list passed instead of a provision factory.
  Installed providers use the same immutable bindings, dependency tracking, ownership, and disposal rules as scoped overrides.
  `Runtime.dispose()` force-closes its complete scope tree.
  `retire()` waits for live descendants, while `close()` force-closes the subtree.
- Name the type parameter of a callback-based API `TCallbackResult` and infer it from the callback's own return type, whether or not the API awaits it.
  Declare an awaited result as `Promise<Awaited<TCallbackResult>>` instead of declaring the callback as returning `TCallbackResult | Promise<TCallbackResult>`, and do not export an alias for that form.

## Detached contexts

- A detached context reproduces every immutable binding layer between the current ambient scope and the runtime base without copying caches.
  Reuse borrowed values, reinstall factory recipes with new ownership, and reject the complete operation before creating scopes when any reproduced layer contains an owned-value provision.
  Require the current ambient scope to be active, but allow retiring ancestors that still serve an active descendant.
  `runDetached` rejects a callback result that is a generator object with `TypeError`; do not replace that check with a structural `Symbol.asyncIterator` check.
  `createDetachedStream` throws snapshot failures synchronously before creating scopes, runs the `open` callback synchronously inside the innermost reproduced scope, runs every iterator step there, and closes the scopes when the source finishes, a read fails, or the reader calls `return()`.
  External cancellation, `return()`, and source completion or failure abort the stream's signal; a recovered `throw()` keeps both the signal and scopes active.
  Cancellation stops new reads even before the first read or during `open`.
  Stream cleanup waits for pending operations and source finalization before it releases the scopes, except after a shutdown.
  A shutdown, when the base scope starts closing, aborts the signal with a `ScopeClosedError`, stops new reads without waiting for the source or calling its `return()`, and reports that error, together with any teardown failures, to the first read that ends without a failure of its own.
  Check whether the base scope is closing before handling a read or a cancellation, including external cancellation during `open()`.
  Concurrent close requests share one cleanup, and successful reads already in progress remain deliverable.
  Treat source read and `return()` failures as cancellation only when the internal signal is already aborted and the error equals its `reason` or has `name === "AbortError"`.
  Preserve all other source failures and every dependency teardown error, including background cleanup failures observed through `return()` or `Symbol.asyncDispose`.
  `return()` on a force-closed stream skips the source, and teardown failures still reach the reader.

## Memos

- Memo computations are synchronous, cache only successful reads, track only Ripple dependencies, and never own their results.
  Keep one latest cell per object and member, store dependency identities without retaining their scopes, and reject arguments and recursion.
  Reject scope management before a memo binds to a runtime and in its bound runtime afterward.

## Inspection

- `inspectDependency` resolves the dependency like `resolve`, including tracking by a calling factory, and then lists its inputs only from the reads recorded when each value was built, without resolving anything else.
  Keep it read-only: do not add an `untracked()` escape hatch or another way to hide a recorded read.

## Package copies

- Without the `ripple-di/shared` opt-in, do not add process-wide state, `globalThis` writes, `Symbol.for` registry keys, or cross-copy protocols.
  Callable reads across independent copies are outside supported graph composition and intentionally remain undetected.
- Share separately loaded copies only by selecting one complete public implementation per realm, never by sharing individual metadata, state, or classes.
  Only the opt-in entry writes the shared record, and the main entry only reads it during its own evaluation.
  Keep the registry key and the record's `version` field stable across releases, and reject every copy whose exact version differs.
  Report the mismatch with a plain `Error` during import, because classes of the rejected copy never match the shared ones.
  Never merge copies evaluated before the opt-in or reassign their dependencies.

## Limits of the core API

- Do not add live mutation, signal effects, async resolution, previous-binding decorators, or cross-scope factory reads to the core API.
