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
  // Set when the base scope starts closing while the stream is open; the base
  // then disposes the stream's scopes without waiting for the source.
  let shutdown: ScopeClosedError | undefined
  let shutdownReported = false
  const pending = new Set<Promise<IteratorResult<T>>>()

  /** Stops new reads before notifying cancellation listeners, which may reenter the stream. */
  function stop(reason?: unknown): void {
    // A repeated stop must not throw from a failed removal again, because
    // close() calls it after publishing its cleanup promise.
    if (stopped) {
      return
    }
    stopped = true
    stopListeningForShutdown()
    try {
      signal?.removeEventListener("abort", onAbort)
    } finally {
      controller.abort(reason)
    }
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
      const errors: unknown[] = []
      if (shutdown) {
        // The base scope disposes the scopes without waiting, so a read still
        // running may hold a child scope; only teardown failures matter here.
        try {
          await outermost.close()
        } catch (error) {
          collectError(errors, error)
        }
      } else {
        // Custom iterators need not serialize their operations, so a read can
        // still use the scopes after another read or return() has ended the
        // source. Its non-cancellation failures remain observable through its
        // own call. A retiring scope still serves active children, which a
        // pending read may be using.
        if (innermost.state === "active" || innermost.state === "retiring") {
          await Promise.allSettled(pending)
        }
        await closeTemporaryScopes(outermost, innermost, errors)
      }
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

    // A concurrent read waits for cleanup already started by finish() rather
    // than disposing resources that other operations may still use.
    if (finishing) {
      if (result.done) {
        reportShutdown(errors)
      }
      try {
        await finishing
      } catch (error) {
        collectError(errors, error)
      }
      throwCollected(errors, failureMessage)
      // A read started before cancellation still delivers its successful value.
      return result.done ? finished : result
    }
    if (errors.length === 0 && !result.done) {
      return result
    }
    reportShutdown(errors)
    return release(errors)
  }

  /**
   * Makes the first read that ends after a shutdown without a failure of its
   * own reject with the shutdown, so that the reader can tell a cut-short
   * source from a finished one.
   *
   * Call it before collecting teardown failures, which the read reports
   * together with the shutdown.
   */
  function reportShutdown(errors: unknown[]): void {
    if (shutdown && !shutdownReported && errors.length === 0) {
      shutdownReported = true
      errors.push(shutdown)
    }
  }

  /**
   * Cancels reads, lets the source finalize in its scope unless the stream was
   * shut down, then releases the scopes.
   */
  function finish(reason?: unknown): Promise<IteratorReturnResult<undefined>> {
    shutDownIfBaseIsClosing()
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
      // Calling source.return() requires entering the scope, which only an
      // active scope allows. After a shutdown the scopes are being disposed
      // regardless, so the source cannot finish its cleanup with them.
      if (!shutdown && innermost.state === "active") {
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
      // Cancellation may happen before or synchronously inside open(), where
      // a shutdown must still take precedence.
      shutDownIfBaseIsClosing()
      stop(signal?.reason)
    }
  }

  /** Cancels the stream without waiting for the source when its base scope starts closing. */
  function onShutdown(): void {
    if (stopped) {
      return
    }
    // Assign before aborting: abort listeners can reenter the stream.
    shutdown = new ScopeClosedError("<read>", base.name, base.id, base.state)
    stop(shutdown)
  }

  /**
   * Shuts the stream down when its base scope has started closing but has not
   * notified it yet, such as when the abort listener of another stream of the
   * same base enters this one.
   */
  function shutDownIfBaseIsClosing(): void {
    if (base.state === "closing" || base.state === "closed") {
      onShutdown()
    }
  }

  /** Ends a read of a stopped stream, rejecting the first one after a shutdown. */
  function readStopped(): Promise<IteratorReturnResult<undefined>> {
    const errors: unknown[] = []
    reportShutdown(errors)
    return errors.length > 0 ? release(errors) : Promise.resolve(finished)
  }

  const stream: DetachedStream<T> = {
    next: () => {
      shutDownIfBaseIsClosing()
      return stopped ? readStopped() : advance(() => source.next())
    },
    return: () => finish(),
    throw: error => {
      shutDownIfBaseIsClosing()
      return stopped
        ? Promise.reject(error)
        : advance(() => (source.throw ? source.throw(error) : Promise.reject(error)))
    },
    [Symbol.asyncIterator]: () => stream,
    [Symbol.asyncDispose]: async () => {
      await finish()
    },
  }

  // Listening starts before the source exists, because open() can abort the
  // signal or close the base scope synchronously. Cleanup needs the source, so
  // an external cancellation seen that early only stops new reads and is
  // replayed once open() returns.
  const stopListeningForShutdown = base.onClosing(onShutdown)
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
  // A shutdown needs no replay: the base scope disposes the stream's scopes.
  if (stopped && !shutdown) {
    onAbort()
  }
  return stream
}
