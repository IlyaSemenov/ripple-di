import type { ScopeState } from "./scope"

/** Base class for errors thrown by Ripple DI. */
export class RippleError extends Error {}

/** A dependency was called without a provided value or a factory of its own. */
export class MissingProviderError extends RippleError {
  constructor(
    readonly dependencyName: string,
    readonly path: readonly string[],
  ) {
    super(
      path.length > 1
        ? `Dependency "${dependencyName}" has no provider while resolving ` +
            `${path.join(" \u2192 ")}.`
        : `Dependency "${dependencyName}" has no provider.`,
    )
    this.name = "MissingProviderError"
  }
}

/** A dependency was used with a different runtime than the one that defined it. */
export class CrossRuntimeDependencyError extends RippleError {
  constructor(
    readonly dependencyName: string,
    readonly dependencyRuntimeName: string,
    readonly requestedRuntimeName: string,
  ) {
    super(
      dependencyRuntimeName === requestedRuntimeName
        ? `Dependency "${dependencyName}" belongs to a different runtime ` +
            `instance also named "${dependencyRuntimeName}".`
        : `Dependency "${dependencyName}" belongs to runtime ` +
            `"${dependencyRuntimeName}" and cannot be used in runtime ` +
            `"${requestedRuntimeName}".`,
    )
    this.name = "CrossRuntimeDependencyError"
  }
}

/** `install()` was called while another installation or a scope was still open. */
export class InstallationConflictError extends RippleError {
  constructor(
    readonly runtimeName: string,
    readonly reason: "active-installation" | "closing-installation" | "live-scopes",
    readonly scopeNames: readonly string[] = [],
  ) {
    super(
      reason === "active-installation"
        ? `Runtime "${runtimeName}" already has an active installation. ` +
            "Close it before calling install() again."
        : reason === "closing-installation"
          ? `Runtime "${runtimeName}" is still closing its previous ` +
            "installation. Await Installation.close() before calling " +
            "install() again."
          : `Runtime "${runtimeName}" still has unfinished ` +
            `${scopeNames.length === 1 ? "scope" : "scopes"}: ` +
            `${scopeNames.map(name => `"${name}"`).join(", ")}. ` +
            `Close ${scopeNames.length === 1 ? "it" : "them"} before ` +
            "calling install().",
    )
    this.name = "InstallationConflictError"
  }
}

/** The same dependency appears more than once in one provision list. */
export class DuplicateProviderError extends RippleError {
  constructor(readonly dependencyName: string) {
    super(`Dependency "${dependencyName}" has more than one provision in the same scope.`)
    this.name = "DuplicateProviderError"
  }
}

/** A provision that hands a value over was used for a second scope or installation. */
export class OwnedProvisionReuseError extends RippleError {
  constructor(readonly dependencyName: string) {
    super(
      `The owned-value provision for dependency "${dependencyName}" has ` +
        "already been installed in a scope or installation.",
    )
    this.name = "OwnedProvisionReuseError"
  }
}

/** Detached work was started while an override that hands its value over was active. */
export class DetachedContextOwnedProvisionError extends RippleError {
  constructor(
    readonly dependencyName: string,
    readonly scopeName: string,
  ) {
    super(
      `Cannot detach context from scope "${scopeName}" because its ` +
        `provision for dependency "${dependencyName}" owns an existing ` +
        "value. Use a borrowed value or factory provision when the context " +
        "must be reproducible.",
    )
    this.name = "DetachedContextOwnedProvisionError"
  }
}

/** Dependency factories called one another in a cycle. */
export class DependencyCycleError extends RippleError {
  constructor(readonly path: readonly string[]) {
    super(`Dependency cycle: ${path.join(" \u2192 ")}.`)
    this.name = "DependencyCycleError"
  }
}

/** A memo computation called itself again, directly or through memos or dependency factories. */
export class MemoCycleError extends RippleError {
  constructor(readonly path: readonly string[]) {
    super(`Memo cycle: ${path.join(" \u2192 ")}.`)
    this.name = "MemoCycleError"
  }
}

/** A dependency factory returned a `Promise` instead of the value. */
export class AsyncFactoryError extends RippleError {
  constructor(
    readonly dependencyName: string,
    readonly path: readonly string[],
  ) {
    super(
      `Factory for dependency "${dependencyName}" returned a Promise while ` +
        `resolving ${path.join(" \u2192 ")}. Factories are synchronous because ` +
        "dependency reads made after an await are not tracked. Wrap the " +
        "result in asValue() when the promise itself is the value.",
    )
    this.name = "AsyncFactoryError"
  }
}

/** A dependency-aware memo computation returned a `Promise`. */
export class AsyncMemoError extends RippleError {
  constructor(readonly computationName: string) {
    super(
      `Memo computation "${computationName}" returned a Promise. Memo ` +
        "computations are synchronous because dependency reads made after an " +
        "await are not tracked.",
    )
    this.name = "AsyncMemoError"
  }
}

/** A dependency factory threw an error available through this error's `cause`. */
export class FactoryError extends RippleError {
  constructor(
    readonly dependencyName: string,
    readonly path: readonly string[],
    cause: unknown,
  ) {
    super(
      `Factory for dependency "${dependencyName}" failed while resolving ` +
        `${path.join(" \u2192 ")}.`,
      { cause },
    )
    this.name = "FactoryError"
  }
}

/** An operation tried to use a scope that is retiring, closing, or closed. */
export class ScopeClosedError extends RippleError {
  constructor(
    readonly targetName: string,
    readonly scopeName: string,
    readonly scopeId: number,
    readonly state: ScopeState,
  ) {
    super(`Scope "${scopeName}" (#${scopeId}) is ${state}; ` + `cannot use "${targetName}".`)
    this.name = "ScopeClosedError"
  }
}

/** A dependency factory or memo tried to read from a scope other than its own. */
export class CrossScopeResolutionError extends RippleError {
  constructor(
    readonly dependencyName: string,
    /** Scope of the factory or memo computation that initiated the read. */
    readonly factoryScopeName: string,
    readonly requestedScopeName: string,
  ) {
    super(
      `Computation in scope "${factoryScopeName}" cannot explicitly resolve ` +
        `"${dependencyName}" from scope "${requestedScopeName}".`,
    )
    this.name = "CrossScopeResolutionError"
  }
}

/** A dependency factory tried to create, enter, or close a scope or installation. */
export class FactoryScopeOperationError extends RippleError {
  constructor(
    readonly dependencyName: string,
    readonly operation: string,
  ) {
    super(`Factory for dependency "${dependencyName}" cannot call ${operation}.`)
    this.name = "FactoryScopeOperationError"
  }
}

/** A memo tried to create, enter, or close a scope or installation. */
export class MemoScopeOperationError extends RippleError {
  constructor(
    readonly computationName: string,
    readonly operation: string,
  ) {
    super(`Memo computation "${computationName}" cannot call ${operation}.`)
    this.name = "MemoScopeOperationError"
  }
}

/**
 * Code that ran while Ripple DI read provisions, such as a `Symbol.dispose`
 * getter of a provided value or an override runner's provision factory, tried
 * to create, enter, or close a scope or installation of the same runtime.
 */
export class ProvisionScopeOperationError extends RippleError {
  constructor(
    readonly runtimeName: string,
    readonly operation: string,
  ) {
    super(
      `Code that runs while runtime "${runtimeName}" reads provisions cannot call ${operation}.`,
    )
    this.name = "ProvisionScopeOperationError"
  }
}

/** A disposer, or work it started, used the runtime being closed. */
export class DisposerContextError extends RippleError {
  constructor(
    readonly targetName: string,
    readonly scopeName: string,
    readonly scopeId: number,
  ) {
    super(
      `Cannot use "${targetName}" from code running in or started by a ` +
        `disposer for scope "${scopeName}" (#${scopeId}).`,
    )
    this.name = "DisposerContextError"
  }
}

/**
 * A `withOverrides` callback created child scopes and returned without closing
 * them.
 *
 * Ripple DI force-closes the leaked scopes before throwing this error.
 */
export class LeakedChildScopeError extends RippleError {
  constructor(
    readonly scopeName: string,
    readonly leakedChildCount: number,
  ) {
    super(
      `Scope "${scopeName}" leaked ${leakedChildCount} child ` +
        `${leakedChildCount === 1 ? "scope" : "scopes"}.`,
    )
    this.name = "LeakedChildScopeError"
  }
}
