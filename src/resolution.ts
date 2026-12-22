import { cleanupOf, nodeOf } from "./dependency"
import {
  AsyncFactoryError,
  CrossRuntimeDependencyError,
  CrossScopeResolutionError,
  DependencyCycleError,
  DisposerContextError,
  FactoryError,
  MissingProviderError,
  RippleError,
  ScopeClosedError,
} from "./errors"
import type { EvaluationFrame, TrackingFrame } from "./evaluation"
import {
  abandonPromiseResult,
  currentTracking,
  cycleStart,
  framesFrom,
  popEvaluation,
  pushEvaluation,
  resolutionPath,
} from "./evaluation"
import type {
  BindingStamp,
  BoundProvider,
  Cell,
  DependencyIdentityRecord,
  DependencyNode,
  Finalizer,
  ResolutionRef,
  ScopeContext,
} from "./graph"
import { scopeParent } from "./graph"
import { type FactoryResult, markedValueOf } from "./value"

/** Internal resolution failure that must not be attributed to a user factory. */
class ResolutionInvariantError extends RippleError {
  constructor(message: string) {
    super(`Internal ripple-di resolution invariant failed: ${message}`)
    this.name = "ResolutionInvariantError"
  }
}

/** Public and callable reads are tracked against the frame that initiated them. */
export function resolveTracked<T>(scope: ScopeContext, node: DependencyNode<T>): T {
  return resolveTrackedRef(scope, node).value
}

/** Counterpart of `resolveTracked` that returns the value with its binding or cell identity. */
export function resolveTrackedRef<T>(
  scope: ScopeContext,
  node: DependencyNode<T>,
): ResolutionRef<T> {
  const consumerFrame = currentTracking()

  try {
    assertCompatible(scope, node)
    if (consumerFrame?.runtime && consumerFrame.runtime !== scope.runtime) {
      throw new CrossRuntimeDependencyError(
        node.name,
        node.runtime.name,
        consumerFrame.runtime.name,
      )
    }
    assertPubliclyReadable(scope, node.name)
    if (consumerFrame?.scope && consumerFrame.scope !== scope) {
      throw new CrossScopeResolutionError(node.name, consumerFrame.scope.name, scope.name)
    }
    // Pin the frame before resolution, even if the provider later fails.
    // Subsequent reads must use the same runtime and scope.
    if (consumerFrame) {
      consumerFrame.runtime = scope.runtime
      consumerFrame.scope = scope
    }

    const resolved = resolveUntracked(scope, node)
    if (consumerFrame) {
      recordDependency(consumerFrame, node, resolved)
    }
    return resolved
  } catch (error) {
    // Failed reads have no stamp to compare later, so a consumer that catches
    // this failure cannot safely reuse its result in another context.
    if (consumerFrame) {
      consumerFrame.hasFailedDependencyRead = true
    }
    throw error
  }
}

/**
 * Resolves without creating a dependency edge.
 *
 * Ancestor validation uses this path so implementation reads never become
 * dependencies of the consumer factory currently on the synchronous stack.
 */
export function resolveUntracked<T>(
  requestedScope: ScopeContext,
  node: DependencyNode<T>,
): ResolutionRef<T> {
  assertCompatible(requestedScope, node)

  const cached = requestedScope.viewCache.get(asUnknownNode(node))
  if (cached) {
    const typed = cached as ResolutionRef<T>
    assertUsableRef(typed, node)
    return typed
  }

  const provider = findEffectiveProvider(requestedScope, node)
  if (!provider || provider.spec.kind === "missing") {
    throw new MissingProviderError(node.name, resolutionPath(asUnknownNode(node)))
  }

  if (provider.spec.kind === "value" || provider.spec.kind === "owned-value") {
    const resolved: ResolutionRef<T> = {
      value: provider.spec.value,
      stamp: provider.stamp,
    }
    requestedScope.viewCache.set(asUnknownNode(node), resolved as ResolutionRef<unknown>)
    return resolved
  }

  const reusable = findReusableAncestorCell(requestedScope, node, provider)
  if (reusable) {
    requestedScope.viewCache.set(asUnknownNode(node), reusable as Cell<unknown>)
    return reusable
  }

  return materialize(requestedScope, node, provider)
}

/** Finds the nearest installed binding, falling back to the built-in factory. */
function findEffectiveProvider<T>(
  scope: ScopeContext,
  node: DependencyNode<T>,
): BoundProvider<T> | undefined {
  for (let cursor: ScopeContext | undefined = scope; cursor; cursor = cursor[scopeParent]) {
    const explicit = cursor.bindings.get(asUnknownNode(node))
    if (explicit) {
      return explicit as BoundProvider<T>
    }
  }
  return scope.runtime.getDefaultProvider(node)
}

function findReusableAncestorCell<T>(
  requestedScope: ScopeContext,
  node: DependencyNode<T>,
  provider: BoundProvider<T>,
): Cell<T> | undefined {
  // Cells owned by the requested scope itself are already in its view cache.
  for (let cursor = requestedScope[scopeParent]; cursor; cursor = cursor[scopeParent]) {
    const candidate = cursor.ownedCells.get(asUnknownNode(node)) as Cell<T> | undefined
    if (candidate && isReusable(candidate, provider, requestedScope)) {
      return candidate
    }
  }
}

function isReusable<T>(
  cell: Cell<T>,
  provider: BoundProvider<T>,
  requestedScope: ScopeContext,
): boolean {
  if (
    cell.state !== "ready" ||
    !cell.reusable ||
    !canOwnValues(cell.owner) ||
    cell.providerStamp.identity !== provider.stamp.identity
  ) {
    return false
  }

  // Resolving the recorded dependencies from the requested scope can materialize
  // values there. A mismatch or a failure only rules this cell out and never
  // fails the read that asked for it.
  for (const record of cell.dependencies) {
    try {
      const dependencyNode = nodeOf(record.dependency)
      const actual = resolveUntracked(requestedScope, dependencyNode)
      if (actual.stamp.identity !== record.resolved.stamp.identity) {
        return false
      }
    } catch {
      return false
    }
  }
  return true
}

function materialize<T>(
  requestedScope: ScopeContext,
  node: DependencyNode<T>,
  provider: BoundProvider<T>,
): Cell<T> {
  if (provider.spec.kind !== "factory") {
    throw new Error("ripple-di attempted to materialize a non-factory provider.")
  }

  const start = cycleStart(asUnknownNode(node), provider.stamp as BindingStamp)
  if (start >= 0) {
    const path = framesFrom(start).map(frame => frame.node.name)
    throw new DependencyCycleError([...path, node.name])
  }

  // While an ancestor closes its children one by one, a child still active can
  // ask for a value that the closing ancestor could own. Reject it before the
  // factory runs, because nothing would clean up such a value.
  // The factory's reads are checked the same way in recordDependency().
  const { home } = provider.stamp
  if (!canOwnValues(home)) {
    throw new ScopeClosedError(node.name, home.name, home.id, home.state)
  }

  const frame: EvaluationFrame = {
    kind: "factory",
    name: node.name,
    runtime: requestedScope.runtime,
    scope: requestedScope,
    node: asUnknownNode(node),
    providerStamp: provider.stamp as BindingStamp,
    dependencies: new Map(),
    hasFailedDependencyRead: false,
  }

  pushEvaluation(frame)
  let value: T
  let cleanup: Finalizer["run"] | undefined
  try {
    value = runFactory(node, provider.spec.factory)
    // Looking up a standard disposer can run a user getter. Keep it in the
    // factory's frame so the getter can neither manage scopes in this runtime
    // nor resolve the value being built.
    cleanup = node.dispose ? cleanupOf(node.name, value, node.dispose) : undefined
  } finally {
    popEvaluation(frame)
  }

  const dependencies = [...frame.dependencies].map(([dependencyNode, resolved]) => ({
    dependency: dependencyNode.dependency,
    resolved,
  }))

  // A reusable value belongs to the deepest scope among its provider and
  // dependencies so it cannot outlive them. These scopes all lie on the
  // requested scope's ancestor chain.
  const reusable = !frame.hasFailedDependencyRead
  const owner = !reusable
    ? requestedScope
    : deepestScope([provider.stamp.home, ...dependencies.map(record => record.resolved.stamp.home)])

  if (!isAncestorOrSelf(owner, requestedScope)) {
    throw new Error(`ripple-di owner invariant failed for dependency "${node.name}".`)
  }

  const cell: Cell<T> = {
    dependency: node.dependency,
    node,
    value,
    owner,
    stamp: {
      kind: "cell",
      identity: Symbol(`${node.name}:cell`),
      dependency: node.dependency,
      home: owner,
    },
    providerStamp: provider.stamp,
    dependencies,
    reusable,
    state: "ready",
  }
  owner.publish(cell, requestedScope, cleanup)
  return cell
}

/**
 * Runs a factory in the caller's frame, unwraps a marked result, and rejects an
 * unmarked native promise.
 *
 * Errors other than `RippleError` are wrapped in `FactoryError`, so code that
 * must keep its own errors, such as disposer lookup, runs outside this function.
 */
function runFactory<T>(node: DependencyNode<T>, factory: () => FactoryResult<T>): T {
  try {
    const produced = factory()
    const marked = markedValueOf(produced)
    if (marked) {
      return marked.value as T
    }
    if (abandonPromiseResult(produced)) {
      throw new AsyncFactoryError(node.name, resolutionPath())
    }
    return produced as T
  } catch (error) {
    if (error instanceof RippleError) {
      throw error
    }
    throw new FactoryError(node.name, resolutionPath(), error)
  }
}

/**
 * Adds one dependency edge to a frame.
 *
 * A frame reads through one scope whose caches are never invalidated, so a
 * second identity for the same dependency means the graph is corrupted.
 *
 * Rejects a factory's read of a value provided by a closing scope: that scope
 * could own the factory's result, and nothing would clean the result up.
 */
function recordDependency<T>(
  frame: TrackingFrame,
  node: DependencyNode<T>,
  resolved: ResolutionRef<T>,
): void {
  const { home } = resolved.stamp
  if (frame.kind === "factory" && !canOwnValues(home)) {
    // A factory that catches this error gets a result owned by its own scope.
    frame.hasFailedDependencyRead = true
    throw new ScopeClosedError(node.name, home.name, home.id, home.state)
  }

  const unknownNode = asUnknownNode(node)
  const previous = frame.dependencies.get(unknownNode)
  if (previous && previous.stamp.identity !== resolved.stamp.identity) {
    throw new ResolutionInvariantError(
      `Dependency "${node.name}" changed identity while evaluating ` + `"${frame.name}".`,
    )
  }
  frame.dependencies.set(unknownNode, resolved as ResolutionRef<unknown>)
}

/** Reuses and propagates a previously tracked dependency set when it matches. */
export function reuseTrackedDependencies(
  dependencies: readonly DependencyIdentityRecord[],
): boolean {
  const first = dependencies[0]
  if (!first) {
    return true
  }

  const firstNode = nodeOf(first.dependency)
  const consumerFrame = currentTracking()
  if (consumerFrame?.runtime && consumerFrame.runtime !== firstNode.runtime) {
    return false
  }
  const scope = consumerFrame?.scope ?? firstNode.runtime.currentAmbientScope()

  const resolvedDependencies: Array<{
    node: DependencyNode<unknown>
    resolved: ResolutionRef<unknown>
  }> = []
  try {
    for (const record of dependencies) {
      const node = nodeOf(record.dependency)
      assertCompatible(scope, node)
      assertPubliclyReadable(scope, node.name)
      const actual = resolveUntracked(scope, node)
      if (actual.stamp.identity !== record.identity) {
        return false
      }
      resolvedDependencies.push({ node, resolved: actual })
    }
  } catch {
    return false
  }

  if (consumerFrame) {
    consumerFrame.runtime = scope.runtime
    consumerFrame.scope = scope
    for (const dependency of resolvedDependencies) {
      recordDependency(consumerFrame, dependency.node, dependency.resolved)
    }
  }
  return true
}

/** Propagates a completed nested computation into its consumer frame. */
export function propagateTrackedDependencies(
  source: TrackingFrame,
  consumer: TrackingFrame | undefined,
): void {
  if (!consumer) {
    return
  }
  if (source.hasFailedDependencyRead) {
    consumer.hasFailedDependencyRead = true
  }
  if (!source.runtime || !source.scope) {
    return
  }
  if (consumer.runtime && consumer.runtime !== source.runtime) {
    const dependency = source.dependencies.keys().next().value
    if (dependency) {
      throw new CrossRuntimeDependencyError(
        dependency.name,
        dependency.runtime.name,
        consumer.runtime.name,
      )
    }
    return
  }
  if (consumer.scope && consumer.scope !== source.scope) {
    const dependency = source.dependencies.keys().next().value
    if (dependency) {
      throw new CrossScopeResolutionError(dependency.name, consumer.scope.name, source.scope.name)
    }
    return
  }

  consumer.runtime = source.runtime
  consumer.scope = source.scope
  for (const [node, resolved] of source.dependencies) {
    recordDependency(consumer, node, resolved)
  }
}

function assertCompatible<T>(scope: ScopeContext, node: DependencyNode<T>): void {
  if (scope.runtime !== node.runtime) {
    throw new CrossRuntimeDependencyError(node.name, node.runtime.name, scope.runtime.name)
  }
}

function assertPubliclyReadable(scope: ScopeContext, dependencyName: string): void {
  const owner = scope.runtime.teardown.getStore()
  if (owner) {
    throw new DisposerContextError(dependencyName, owner.name, owner.id)
  }
  if (scope.state !== "active") {
    throw new ScopeClosedError(dependencyName, scope.name, scope.id, scope.state)
  }
}

/**
 * Rejects a cached cell once it or its owner starts closing.
 *
 * While an ancestor closes its children, a child may still hold a cached
 * reference to that ancestor's cell.
 */
function assertUsableRef<T>(resolved: ResolutionRef<T>, node: DependencyNode<T>): void {
  if (resolved.stamp.kind !== "cell") {
    return
  }
  const cell = resolved as Cell<T>
  if (cell.state !== "ready" || !canOwnValues(cell.owner)) {
    throw new ScopeClosedError(node.name, cell.owner.name, cell.owner.id, cell.owner.state)
  }
}

/** Tells whether a scope still accepts new values, which it cleans up when it closes. */
function canOwnValues(scope: ScopeContext): boolean {
  return scope.state === "active" || scope.state === "retiring"
}

function deepestScope(scopes: readonly ScopeContext[]): ScopeContext {
  return scopes.reduce((deepest, scope) => (scope.depth > deepest.depth ? scope : deepest))
}

function isAncestorOrSelf(ancestor: ScopeContext, scope: ScopeContext): boolean {
  for (let cursor: ScopeContext | undefined = scope; cursor; cursor = cursor[scopeParent]) {
    if (cursor === ancestor) {
      return true
    }
  }
  return false
}

function asUnknownNode<T>(node: DependencyNode<T>): DependencyNode<unknown> {
  return node as DependencyNode<unknown>
}
