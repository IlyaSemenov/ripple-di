import { cleanupOf, type DependencyToken, nodeOf } from "./dependency"
import {
  CrossRuntimeDependencyError,
  DuplicateProviderError,
  LeakedChildScopeError,
  ScopeClosedError,
} from "./errors"
import type {
  BoundProvider,
  Cell,
  DependencyNode,
  Finalizer,
  ResolutionRef,
  RuntimeContext,
  ScopeContext,
} from "./graph"
import { scopeParent } from "./graph"
import {
  claimOwnedProvisions,
  type Provision,
  type ProvisionInput,
  provisionListOf,
  provisionOf,
  type ProvisionRecord,
} from "./provide"
import { resolveTracked } from "./resolution"

/** Current lifecycle phase of a scope. */
export type ScopeState = "active" | "retiring" | "closing" | "closed"

/**
 * A set of overrides applied on top of the parent scope, together with the
 * values created for them.
 *
 * Create one with `createScope`, and close it when the work that shares it
 * ends.
 */
export interface Scope extends AsyncDisposable {
  /** Returns a dependency's value in this scope rather than the current one. */
  resolve<T>(dependency: DependencyToken<T>): T
  /** Creates a child scope with the given overrides. */
  createScope(provisions?: ProvisionInput): Scope
  /** Runs a callback with this scope as the current one and leaves the scope open. */
  run<TCallbackResult>(callback: () => TCallbackResult): TCallbackResult
  /**
   * Runs a callback in a temporary child scope with the given overrides and
   * cleans it up afterward.
   */
  withOverrides<TCallbackResult>(
    provisions: ProvisionInput,
    callback: (scope: Scope) => TCallbackResult,
  ): Promise<Awaited<TCallbackResult>>
  /** Waits for the child scopes to close, then closes this scope. */
  retire(): Promise<void>
  /** Closes the child scopes and this scope, and cleans up the values they own. */
  close(): Promise<void>
}

interface LifecycleDeferred {
  readonly promise: Promise<void>
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
}

let nextScopeId = 1

/**
 * Immutable binding overlay and physical owner of locally published cells.
 *
 * The binding Map is populated only during construction, while caches,
 * children, finalizers, and lifecycle state evolve until teardown completes.
 */
export class ScopeImpl implements ScopeContext {
  readonly id = nextScopeId++
  readonly name: string
  readonly depth: number
  readonly bindings = new Map<DependencyNode<unknown>, BoundProvider<unknown>>()
  readonly viewCache = new Map<DependencyNode<unknown>, ResolutionRef<unknown>>()
  readonly ownedCells = new Map<DependencyNode<unknown>, Cell<unknown>>()
  readonly finalizers: Finalizer[] = []
  readonly children = new Set<ScopeContext>()
  state: ScopeState = "active"

  private readonly lifecycle = createDeferred()
  private closingStarted = false
  // Created on first use, because most scopes have no closing listeners.
  private closingListeners: Set<() => void> | undefined
  readonly [scopeParent]: ScopeImpl | undefined

  constructor(
    readonly runtime: RuntimeContext,
    parent: ScopeImpl | undefined,
    records: readonly ProvisionRecord<unknown>[],
  ) {
    this[scopeParent] = parent
    this.depth = parent ? parent.depth + 1 : 0
    this.name = `${runtime.name}/scope-${this.id}`

    for (const record of records) {
      this.install(record)
    }
    parent?.children.add(this)
  }

  resolve<T>(dependency: DependencyToken<T>): T {
    const node = nodeOf(dependency)
    return resolveTracked(this, node)
  }

  createScope(provisions: ProvisionInput = []): ScopeImpl {
    this.runtime.assertScopeManagementAllowed("Scope.createScope")
    this.assertActive("<createScope>")
    return this.createChild(provisions)
  }

  /**
   * Creates a child scope without the caller's lifecycle checks.
   *
   * Reading provisions can run user code, so the child is created while the
   * runtime rejects scope management, and the checks made before the call stay
   * valid until the child exists.
   */
  createChild(provisions: ProvisionInput): ScopeImpl {
    return this.runtime.readProvisions(() => {
      const records = validateProvisions(this.runtime, provisionListOf(provisions))
      return new ScopeImpl(this.runtime, this, records)
    })
  }

  run<TCallbackResult>(callback: () => TCallbackResult): TCallbackResult {
    this.runtime.assertScopeManagementAllowed("Scope.run")
    this.assertActive("<run>")
    // Call the callback directly because `AsyncLocalStorage.run` supplies a runtime-specific receiver, such as `null` on Node.
    return this.runtime.ambient.run(this, () => callback())
  }

  withOverrides<TCallbackResult>(
    provisions: ProvisionInput,
    callback: (scope: Scope) => TCallbackResult,
  ): Promise<Awaited<TCallbackResult>> {
    this.runtime.assertScopeManagementAllowed("Scope.withOverrides")
    return withChildScope(this, provisions, callback)
  }

  onClosing(listener: () => void): () => void {
    const listeners = (this.closingListeners ??= new Set())
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  retire(): Promise<void> {
    this.runtime.assertScopeManagementAllowed("Scope.retire")
    if (this.state === "active") {
      this.state = "retiring"
      if (this.children.size === 0) {
        this.beginClose(false)
      }
    }
    return this.lifecycle.promise
  }

  close(): Promise<void> {
    this.runtime.assertScopeManagementAllowed("Scope.close")
    if (this.state !== "closed" && this.state !== "closing") {
      this.state = "closing"
      this.beginClose(true)
    }
    return this.lifecycle.promise
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }

  publish<T>(
    cell: Cell<T>,
    requestedScope: ScopeContext,
    cleanup: Finalizer["run"] | undefined,
  ): void {
    if (this.state !== "active" && this.state !== "retiring") {
      throw new ScopeClosedError(cell.node.name, this.name, this.id, this.state)
    }

    this.ownedCells.set(cell.node as DependencyNode<unknown>, cell as Cell<unknown>)
    this.viewCache.set(cell.node as DependencyNode<unknown>, cell as ResolutionRef<unknown>)
    requestedScope.viewCache.set(
      cell.node as DependencyNode<unknown>,
      cell as ResolutionRef<unknown>,
    )

    if (cleanup) {
      this.finalizers.push({ cell: cell as Cell<unknown>, run: cleanup })
    }
  }

  private install(record: ProvisionRecord<unknown>): void {
    const node = nodeOf(record.dependency)
    const bound: BoundProvider<unknown> = {
      spec: record.spec,
      stamp: {
        kind: "binding",
        identity: Symbol(`${node.name}:binding`),
        dependency: record.dependency,
        home: this,
      },
    }
    this.bindings.set(node, bound)

    if (record.spec.kind === "owned-value") {
      const { dispose, value } = record.spec
      this.finalizers.push({
        run: cleanupOf(node.name, value, dispose),
      })
    }
  }

  private assertActive(operation: string): void {
    if (this.state !== "active") {
      throw new ScopeClosedError(operation, this.name, this.id, this.state)
    }
  }

  private beginClose(force: boolean): void {
    if (this.closingStarted) {
      return
    }
    this.closingStarted = true
    this.state = "closing"
    // Notify before performClose(), which can run the first disposer synchronously.
    const errors: unknown[] = []
    const listeners = this.closingListeners
    this.closingListeners = undefined
    for (const listener of listeners ?? []) {
      try {
        listener()
      } catch (error) {
        collectError(errors, error)
      }
    }
    void this.performClose(force, errors)
  }

  /** Cleans up the children and values, reporting the given errors with teardown failures. */
  private async performClose(force: boolean, errors: unknown[]): Promise<void> {
    try {
      if (force) {
        // oxlint-disable-next-line unicorn/no-useless-spread -- closing a child removes it from this set, so iterate over a snapshot.
        for (const child of [...this.children]) {
          try {
            await child.close()
          } catch (error) {
            collectError(errors, error)
          }
        }
      }

      // Reverse acquisition order: a value is disposed before the values it was
      // built from.
      for (let index = this.finalizers.length - 1; index >= 0; index -= 1) {
        const finalizer = this.finalizers[index]
        if (!finalizer) {
          continue
        }
        if (finalizer.cell) {
          finalizer.cell.state = "disposing"
        }
        try {
          await this.runtime.ambient.run(this, () =>
            this.runtime.teardown.run(this, () => finalizer.run()),
          )
        } catch (error) {
          collectError(errors, error)
        } finally {
          if (finalizer.cell) {
            finalizer.cell.state = "disposed"
          }
        }
      }
    } finally {
      this.finalizers.length = 0
      this.viewCache.clear()
      this.ownedCells.clear()
      this.bindings.clear()
      this.state = "closed"
      this[scopeParent]?.childClosed(this)
    }

    if (errors.length > 0) {
      this.lifecycle.reject(
        new AggregateError(errors, `Errors while closing scope "${this.name}".`),
      )
    } else {
      this.lifecycle.resolve()
    }
  }

  private childClosed(child: ScopeContext): void {
    this.children.delete(child)
    if (this.state === "retiring" && this.children.size === 0) {
      this.beginClose(false)
    }
  }
}

/**
 * Resolves and validates the complete provision list before scope construction.
 *
 * This boundary prevents duplicate or foreign input from acquiring membership,
 * installing bindings, or registering owned-value finalizers partially.
 */
function validateProvisions(
  runtime: RuntimeContext,
  provisions: readonly Provision[],
): readonly ProvisionRecord<unknown>[] {
  const records = provisions.map(provisionOf)
  const seen = new Set<DependencyNode<unknown>>()

  for (const record of records) {
    const node = nodeOf(record.dependency)
    if (node.runtime !== runtime) {
      throw new CrossRuntimeDependencyError(node.name, node.runtime.name, runtime.name)
    }
    if (seen.has(node)) {
      throw new DuplicateProviderError(node.name)
    }
    seen.add(node)
  }

  // Standard disposer lookup can invoke a getter and throw. Keep it inside the
  // claim boundary so a failed lookup neither creates a scope nor consumes an
  // owned provision.
  return claimOwnedProvisions(provisions, () =>
    records.map(record => {
      if (record.spec.kind !== "owned-value" || record.spec.dispose !== true) {
        return record
      }

      const node = nodeOf(record.dependency)
      const run = cleanupOf(node.name, record.spec.value, true)
      return {
        dependency: record.dependency,
        spec: {
          kind: "owned-value" as const,
          value: record.spec.value,
          dispose: () => run(),
        },
      }
    }),
  )
}

/**
 * Executes a callback in a temporary ambient child and guarantees force cleanup.
 *
 * Callback errors, leaked children, and teardown failures are preserved together
 * when more than one condition occurs.
 */
export async function withChildScope<TCallbackResult>(
  parent: ScopeContext,
  provisions: ProvisionInput,
  callback: (scope: ScopeContext) => TCallbackResult,
): Promise<Awaited<TCallbackResult>> {
  const child = parent.createScope(provisions)
  const errors: unknown[] = []
  let callbackFailed = false
  let result!: Awaited<TCallbackResult>

  try {
    result = await child.run(() => callback(child))
  } catch (error) {
    callbackFailed = true
    // Preserve a callback's AggregateError as one error, including when cleanup
    // adds failures of its own.
    errors.push(error)
  }

  await closeTemporaryScopes(child, child, errors)
  throwCollected(errors, `Errors in scoped callback "${child.name}".`)
  if (callbackFailed) {
    throw new Error("ripple-di lost a scoped callback error.")
  }
  return result
}

/** Closes a temporary scope tree and records leaked children and teardown failures. */
export async function closeTemporaryScopes(
  outermost: ScopeContext,
  innermost: ScopeContext,
  errors: unknown[],
): Promise<void> {
  if (innermost.children.size > 0) {
    errors.push(new LeakedChildScopeError(innermost.name, innermost.children.size))
  }
  try {
    await outermost.close()
  } catch (error) {
    collectError(errors, error)
  }
}

/** Throws one collected error as is and several as one `AggregateError`. */
export function throwCollected(errors: readonly unknown[], message: string): void {
  if (errors.length === 1) {
    throw errors[0]
  }
  if (errors.length > 1) {
    throw new AggregateError([...errors], message)
  }
}

function createDeferred(): LifecycleDeferred {
  let settle!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((resolve, rejectPromise) => {
    settle = resolve
    reject = rejectPromise
  })
  return { promise, resolve: settle, reject }
}

/** Records an error, flattening an `AggregateError` into its members. */
export function collectError(errors: unknown[], error: unknown): void {
  if (error instanceof AggregateError) {
    errors.push(...error.errors)
  } else {
    errors.push(error)
  }
}
