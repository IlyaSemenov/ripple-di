import { nodeOf } from "./dependency"
import { DetachedContextOwnedProvisionError, ScopeClosedError } from "./errors"
import type { BoundProvider, ScopeContext } from "./graph"
import { scopeParent } from "./graph"
import { provide, provideFactory, type Provision, withoutProvider } from "./provide"
import { closeTemporaryScopes, collectError, throwCollected, withChildScope } from "./scope"

/** Reproduces the current scope layers beneath a separate lifecycle parent. */
export async function runDetachedScopeContext<TCallbackResult>(
  base: ScopeContext,
  current: ScopeContext,
  callback: (scope: ScopeContext) => TCallbackResult,
): Promise<Awaited<TCallbackResult>> {
  const snapshots = snapshotDetachedLayers(base, current, "Runtime.runDetached")
  // Always at least one layer, so the callback gets a scope of its own even when
  // the current scope is the base.
  const layers = snapshots.length > 0 ? snapshots : [[]]
  return await replayDetachedLayers(base, layers, 0, callback)
}

/** Captures immutable provider recipes without retaining scope caches. */
function snapshotDetachedLayers(
  base: ScopeContext,
  current: ScopeContext,
  operation: string,
): readonly (readonly Provision[])[] {
  if (current.state !== "active") {
    throw new ScopeClosedError(operation, current.name, current.id, current.state)
  }

  const scopes: ScopeContext[] = []
  let cursor: ScopeContext | undefined = current

  while (cursor !== base) {
    if (!cursor) {
      throw new Error(`Scope "${current.name}" is not beneath base scope "${base.name}".`)
    }
    if (cursor.state === "closing" || cursor.state === "closed") {
      throw new ScopeClosedError(operation, cursor.name, cursor.id, cursor.state)
    }
    scopes.push(cursor)
    cursor = cursor[scopeParent]
  }

  // Reenter outer layers first so inner overrides retain precedence.
  scopes.reverse()

  // A separate pass so that an unreproducible layer rejects the operation
  // before anything is created.
  for (const scope of scopes) {
    for (const binding of scope.bindings.values()) {
      if (binding.spec.kind === "owned-value") {
        throw new DetachedContextOwnedProvisionError(
          nodeOf(binding.stamp.dependency).name,
          scope.name,
        )
      }
    }
  }

  return scopes.map(scope => [...scope.bindings.values()].map(reproduceProvision))
}

/** Turns an installed binding back into the provision that created it. */
function reproduceProvision(binding: BoundProvider<unknown>): Provision {
  const { dependency } = binding.stamp
  switch (binding.spec.kind) {
    case "missing":
      return withoutProvider(dependency)
    case "factory":
      return provideFactory(dependency, binding.spec.factory)
    case "value":
      return provide(dependency, binding.spec.value)
    case "owned-value":
      throw new Error("ripple-di lost an owned-value provision in a detached layer.")
  }
}

/** Enters reproduced layers from the original outermost layer inward. */
async function replayDetachedLayers<TCallbackResult>(
  parent: ScopeContext,
  layers: readonly (readonly Provision[])[],
  index: number,
  callback: (scope: ScopeContext) => TCallbackResult,
): Promise<Awaited<TCallbackResult>> {
  const provisions = layers[index]
  if (!provisions) {
    throw new Error("ripple-di lost a detached context layer.")
  }
  return await withChildScope(parent, provisions, scope =>
    index === layers.length - 1
      ? callback(scope)
      : replayDetachedLayers(scope, layers, index + 1, callback),
  )
}

/**
 * An async source opened with `createDetachedStream`.
 *
 * Read it with `for await` or declare it with `await using`, so that its
 * scopes close when the reader leaves.
 * The stream is its own iterator, so its methods can also be called directly.
 */
export interface DetachedStream<T> extends AsyncIterator<T, undefined>, AsyncDisposable {
  /** Closes the stream and resolves after its cleanup, ignoring `value`. */
  return(value?: unknown): Promise<IteratorReturnResult<undefined>>
  /**
   * While the stream is open, forwards the error to the source if it
   * implements `throw()`, or closes the stream otherwise.
   */
  throw(error?: unknown): Promise<IteratorResult<T, undefined>>
  /** Returns the stream itself. */
  [Symbol.asyncIterator](): DetachedStream<T>
}

/** Options for `createDetachedStream`. */
export interface DetachedStreamOptions {
  /** Closes the stream when aborted, even if it has never been read. */
  signal?: AbortSignal
}

/**
 * Opens an async source inside reproduced scope layers that stay open until
 * the reader is done with it.
 *
 * Snapshot failures throw before any scope exists. The `open` callback runs
 * synchronously inside the innermost reproduced scope, and so does every
 * iterator step afterward.
 */
export function createDetachedScopeStream<T>(
  base: ScopeContext,
  current: ScopeContext,
  open: (scope: ScopeContext, signal: AbortSignal) => AsyncIterable<T>,
  { signal }: DetachedStreamOptions = {},
): DetachedStream<T> {
  const layers = snapshotDetachedLayers(base, current, "Runtime.createDetachedStream")
  const outermost = base.createScope(layers[0] ?? [])
  let innermost = outermost
  for (const provisions of layers.slice(1)) {
    innermost = innermost.createScope(provisions)
  }
  const failureMessage = `Errors in detached stream "${innermost.name}".`

  const controller = new AbortController()
  let source: AsyncIterator<T>
  let opened = false
  let stopped = false
  const finished: IteratorReturnResult<undefined> = {
    done: true,
    value: undefined,
  }
  let closing: Promise<void> | undefined
  let finishing: Promise<IteratorReturnResult<undefined>> | undefined
  const pending = new Set<Promise<IteratorResult<T>>>()

  /** Stops new reads before notifying cancellation listeners, which may reenter the stream. */
  function stop(reason?: unknown): void {
    stopped = true
    signal?.removeEventListener("abort", onAbort)
    controller.abort(reason)
  }

  /** Recognizes source cancellation before cleanup itself aborts the signal. */
  function isCancellation(error: unknown): boolean {
    const { signal } = controller
    // Node primitives can throw their own AbortError instead of signal.reason.
    return (
      signal.aborted &&
      (error === signal.reason ||
        (error as { name?: unknown } | null | undefined)?.name === "AbortError")
    )
  }

  function close(): Promise<void> {
    // Publish the shared cleanup promise before notifying application code.
    closing ??= Promise.resolve().then(async () => {
      // Custom iterators need not serialize their operations, so a read can
      // still use the scopes after another read or return() has ended the
      // source. Its non-cancellation failures remain observable through its own
      // call. A retiring scope still serves active children, which a pending
      // read may be using.
      if (innermost.state === "active" || innermost.state === "retiring") {
        await Promise.allSettled(pending)
      }
      const errors: unknown[] = []
      await closeTemporaryScopes(outermost, innermost, errors)
      throwCollected(errors, failureMessage)
    })
    stop()
    return closing
  }

  /** Releases the scopes and reports the given errors together with teardown failures. */
  async function release(errors: unknown[]): Promise<IteratorReturnResult<undefined>> {
    try {
      await close()
    } catch (error) {
      collectError(errors, error)
    }
    throwCollected(errors, failureMessage)
    return finished
  }

  /** Runs one read in the source scope and releases the scopes once the source is done or failed. */
  async function advance(
    operation: () => Promise<IteratorResult<T>>,
  ): Promise<IteratorResult<T, undefined>> {
    let result: IteratorResult<T> = finished
    const errors: unknown[] = []
    try {
      const step = innermost.run(operation)
      pending.add(step)
      try {
        result = await step
      } finally {
        pending.delete(step)
      }
    } catch (error) {
      if (!isCancellation(error)) errors.push(error)
    }

    // Cancellation owns cleanup until return() and all outstanding source
    // operations settle; a concurrent next() must not dispose their resources.
    if (finishing) {
      try {
        await finishing
      } catch (error) {
        collectError(errors, error)
      }
      throwCollected(errors, failureMessage)
      // A read started before cancellation still delivers its successful value.
      return result.done ? finished : result
    }
    return errors.length > 0 || result.done ? release(errors) : result
  }

  /** Cancels reads, waits for source finalization in its scope, then releases the scopes. */
  function finish(reason?: unknown): Promise<IteratorReturnResult<undefined>> {
    if (finishing) {
      return finishing
    }
    // A read has started cleanup and owns reporting its failures; this call
    // only waits for that cleanup.
    if (closing) {
      return closing.then(
        () => finished,
        () => finished,
      )
    }
    // Assign before aborting: abort listeners can call return() recursively.
    finishing = Promise.resolve().then(async () => {
      const errors: unknown[] = []
      // Calling source.return() requires entering the scope, which only an active scope allows.
      if (innermost.state === "active") {
        try {
          await innermost.run(() => source.return?.())
        } catch (error) {
          if (!isCancellation(error)) errors.push(error)
        }
      }
      return release(errors)
    })
    stop(reason)
    return finishing
  }

  /** Starts cancellation without an awaiting caller; return/asyncDispose observes its errors. */
  function onAbort(): void {
    if (opened) {
      void finish(signal?.reason).catch(() => {})
    } else {
      // Cancellation may happen before or synchronously inside open().
      stop(signal?.reason)
    }
  }

  const stream: DetachedStream<T> = {
    next: () => (stopped ? Promise.resolve(finished) : advance(() => source.next())),
    return: () => finish(),
    throw: error =>
      stopped
        ? Promise.reject(error)
        : advance(() => (source.throw ? source.throw(error) : Promise.reject(error))),
    [Symbol.asyncIterator]: () => stream,
    [Symbol.asyncDispose]: async () => {
      await finish()
    },
  }

  // Listening starts before the source exists, because open() can abort the
  // signal synchronously. Cleanup needs the source, so an abort seen that early
  // only stops new reads and is replayed once open() returns.
  signal?.addEventListener("abort", onAbort, { once: true })
  if (signal?.aborted) {
    onAbort()
  }
  try {
    source = innermost.run(() => open(innermost, controller.signal)[Symbol.asyncIterator]())
    opened = true
  } catch (error) {
    // Nobody receives the stream, so teardown failures can only surface as
    // unhandled rejections.
    void close()
    throw error
  }
  if (stopped) {
    onAbort()
  }
  return stream
}
