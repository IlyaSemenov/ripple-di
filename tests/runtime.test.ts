import { describe, expect, it } from "bun:test"

import type { Dependency, Provision, Scope } from "ripple-di"
import {
  createRuntime,
  CrossRuntimeDependencyError,
  DisposerContextError,
  DuplicateProviderError,
  FactoryScopeOperationError,
  InstallationConflictError,
  memoize,
  MissingProviderError,
  provide,
  provideFactory,
  ProvisionScopeOperationError,
  ScopeClosedError,
  withoutProvider,
} from "ripple-di"

describe("runtime instances", () => {
  it("defines a factory slot without a built-in implementation", async () => {
    const runtime = createRuntime()
    const Format = runtime.defineFactoryDependency<(value: number) => string>()

    expect(() => Format(2)).toThrow(MissingProviderError)

    const scope = runtime.createScope(provide(Format, value => `value:${value}`))
    expect(scope.run(() => Format(2))).toBe("value:2")

    await scope.close()
    await runtime.dispose()
  })

  it("keeps dependency definitions and values isolated", async () => {
    const production = createRuntime({ name: "production" })
    const tests = createRuntime({ name: "tests" })
    const useProductionConfig = production.defineDependency(() => "production")
    const useTestConfig = tests.defineDependency(() => "tests")
    const useProductionService = production.defineDependency(() => ({
      config: useProductionConfig(),
    }))
    const useTestService = tests.defineDependency(() => ({
      config: useTestConfig(),
    }))

    const productionValue = useProductionService()
    const testValue = useTestService()
    expect(productionValue.config).toBe("production")
    expect(testValue.config).toBe("tests")
    expect(productionValue).not.toBe(testValue)

    await production.dispose()
    await tests.dispose()
  })

  it("resolves a dependency through callable and runtime APIs", async () => {
    const runtime = createRuntime()
    const useValue = runtime.defineDependency(() => 1, { name: "value" })

    expect(useValue()).toBe(1)
    expect(runtime.resolve(useValue)).toBe(1)
    await runtime.dispose()
  })

  it("delegates asynchronous disposal to the runtime lifecycle", async () => {
    const runtime = createRuntime()
    const useValue = runtime.defineDependency(() => 1)

    runtime.resolve(useValue)
    await runtime[Symbol.asyncDispose]()
    expect(() => runtime.resolve(useValue)).toThrow(ScopeClosedError)
  })

  it("isolates provider removal across async callbacks and detached layers", async () => {
    const runtime = createRuntime()
    const useTenant = runtime.defineDependency<string>({ name: "tenant" })
    runtime.install(provide(useTenant, "installed"))
    const removal = withoutProvider(useTenant)

    await Promise.all([
      runtime.withOverrides(removal, async () => {
        await Promise.resolve()
        expect(() => useTenant()).toThrow(MissingProviderError)
        await runtime.runDetached(() => {
          expect(() => useTenant()).toThrow(MissingProviderError)
        })
        await runtime.withOverrides(provide(useTenant, "nested"), () =>
          runtime.runDetached(() => {
            expect(useTenant()).toBe("nested")
          }),
        )
        expect(() => useTenant()).toThrow(MissingProviderError)
      }),
      runtime.withOverrides([], async () => {
        await Promise.resolve()
        expect(useTenant()).toBe("installed")
      }),
    ])
    await expect(runtime.withOverrides(removal, () => useTenant())).rejects.toBeInstanceOf(
      MissingProviderError,
    )
    expect(useTenant()).toBe("installed")
    await runtime.dispose()
  })

  it("accepts reusable removal installations and enforces provision boundaries", async () => {
    const runtime = createRuntime()
    const foreign = createRuntime()
    const useValue = runtime.defineDependency(() => "fallback")
    const removal = withoutProvider(useValue)
    expect(() => foreign.createScope(removal)).toThrow(CrossRuntimeDependencyError)
    expect(() => runtime.createScope([provide(useValue, "value"), removal])).toThrow(
      DuplicateProviderError,
    )
    expect(() => runtime.install([removal, removal])).toThrow(DuplicateProviderError)

    const installation = runtime.install(removal)
    expect(() => useValue()).toThrow(MissingProviderError)
    await runtime.withOverrides(provide(useValue, "child"), () => {
      expect(useValue()).toBe("child")
    })
    await installation.close()
    expect(useValue()).toBe("fallback")
    const replacement = runtime.install(removal)
    expect(() => useValue()).toThrow(MissingProviderError)
    await replacement.close()
    await runtime.dispose()
    await foreign.dispose()
  })
})

describe("installation", () => {
  it("uses installed providers as the fallback beneath scoped overrides", async () => {
    const runtime = createRuntime()
    const useConfig = runtime.defineDependency<string>({ name: "config" })
    const disposed: string[] = []
    let creationCount = 0
    const useService = runtime.defineDependency(
      () => {
        creationCount += 1
        return { config: useConfig() }
      },
      {
        name: "service",
        dispose: service => {
          disposed.push(service.config)
        },
      },
    )
    const installation = runtime.install([provide(useConfig, "installed")])

    expect(creationCount).toBe(0)
    const installedService = await new Promise<ReturnType<typeof useService>>(resolve => {
      queueMicrotask(() => resolve(useService()))
    })
    expect(installedService.config).toBe("installed")
    expect(creationCount).toBe(1)

    await runtime.withOverrides([provide(useConfig, "scoped")], () => {
      expect(useService().config).toBe("scoped")
    })
    expect(disposed).toEqual(["scoped"])
    expect(runtime.resolve(useService)).toBe(installedService)

    const child = runtime.createScope()
    expect(child.resolve(useService)).toBe(installedService)
    await installation.close()
    expect(disposed).toEqual(["scoped", "installed"])
    expect(() => child.resolve(useService)).toThrow(ScopeClosedError)
    expect(() => runtime.resolve(useConfig)).toThrow(MissingProviderError)
    await runtime.dispose()
  })

  it("delegates asynchronous disposal to installation close", async () => {
    const runtime = createRuntime()
    const useValue = runtime.defineDependency<number>()
    const installation = runtime.install(provide(useValue, 1))

    expect(runtime.resolve(useValue)).toBe(1)
    await installation[Symbol.asyncDispose]()
    expect(() => runtime.resolve(useValue)).toThrow(MissingProviderError)
    await runtime.dispose()
  })

  it("allows late and repeated installations only across safe boundaries", async () => {
    const runtime = createRuntime({ name: "app" })
    const useConfig = runtime.defineDependency(() => "default", {
      name: "config",
    })
    const useView = runtime.defineDependency(() => ({ config: useConfig() }))
    const defaultView = runtime.resolve(useView)

    const installation = runtime.install([provide(useConfig, "installed")])
    expect(runtime.resolve(useView)).toEqual({ config: "installed" })

    let conflict: unknown
    try {
      runtime.install([])
    } catch (caught) {
      conflict = caught
    }
    expect(conflict).toBeInstanceOf(InstallationConflictError)
    expect((conflict as InstallationConflictError).reason).toBe("active-installation")

    const closing = installation.close()
    conflict = undefined
    try {
      runtime.install([])
    } catch (caught) {
      conflict = caught
    }
    expect(conflict).toBeInstanceOf(InstallationConflictError)
    expect((conflict as InstallationConflictError).reason).toBe("closing-installation")
    expect((conflict as Error).message).toContain("Await Installation.close()")
    await closing
    expect(runtime.resolve(useView)).toBe(defaultView)

    const scope = runtime.createScope()
    const disposed: object[] = []
    const useOwned = runtime.defineDependency(() => ({}), {
      dispose: value => {
        disposed.push(value)
      },
    })
    const ownedValue = {}
    const ownedProvision = provide(useOwned, ownedValue, { dispose: true })

    conflict = undefined
    try {
      runtime.install([ownedProvision])
    } catch (caught) {
      conflict = caught
    }
    expect(conflict).toBeInstanceOf(InstallationConflictError)
    expect((conflict as InstallationConflictError).reason).toBe("live-scopes")
    expect((conflict as InstallationConflictError).scopeNames).toHaveLength(1)
    expect((conflict as InstallationConflictError).scopeNames[0]).toMatch(/^app\/scope-\d+$/)

    await scope.close()
    const replacement = runtime.install([ownedProvision])
    await replacement.close()
    expect(disposed).toEqual([ownedValue])

    const finalInstallation = runtime.install([])
    await finalInstallation.close()
    await runtime.dispose()
  })

  it("rejects scope management in a provided value's disposer getter", async () => {
    const runtime = createRuntime()
    const useResource = runtime.defineDependency<object>({ name: "resource", dispose: true })
    let reentered = false
    let disposeCount = 0
    const resource = {
      get [Symbol.dispose]() {
        if (!reentered) {
          reentered = true
          runtime.install()
        }
        return () => {
          disposeCount += 1
        }
      },
    }
    const owned = provide(useResource, resource, { dispose: true })

    expect(() => runtime.install(owned)).toThrow(ProvisionScopeOperationError)
    const installation = runtime.install(owned)
    await installation.close()
    expect(disposeCount).toBe(1)
    await runtime.dispose()
  })

  it("rejects scope management in a provision list element getter", async () => {
    const runtime = createRuntime()
    const useConfig = runtime.defineDependency<string>({ name: "config" })
    const config = provide(useConfig, "installed")
    let reentered = false
    const input: Provision[] = []
    Object.defineProperty(input, 0, {
      enumerable: true,
      get: () => {
        if (!reentered) {
          reentered = true
          runtime.createScope()
        }
        return config
      },
    })

    expect(() => runtime.install(input)).toThrow(ProvisionScopeOperationError)
    const installation = runtime.install(input)
    expect(runtime.resolve(useConfig)).toBe("installed")
    await installation.close()
    await runtime.dispose()
  })

  it("blocks installation while a detached root scope is alive", async () => {
    const runtime = createRuntime({ name: "app" })
    let releaseTail!: () => void
    const tailGate = new Promise<void>(resolve => {
      releaseTail = resolve
    })
    const detachedTail = runtime.runDetached(() => tailGate)

    let conflict: unknown
    try {
      runtime.install([])
    } catch (caught) {
      conflict = caught
    }
    expect(conflict).toBeInstanceOf(InstallationConflictError)
    expect((conflict as InstallationConflictError).reason).toBe("live-scopes")

    releaseTail()
    await detachedTail
    const installation = runtime.install([])
    await installation.close()
    await runtime.dispose()
  })

  it("blocks installation while a detached stream is open", async () => {
    const runtime = createRuntime({ name: "app" })
    const stream = runtime.createDetachedStream(async function* () {
      yield "open"
    })

    let conflict: unknown
    try {
      runtime.install([])
    } catch (caught) {
      conflict = caught
    }
    expect(conflict).toBeInstanceOf(InstallationConflictError)
    expect((conflict as InstallationConflictError).reason).toBe("live-scopes")

    await stream[Symbol.asyncDispose]()
    const installation = runtime.install([])
    await installation.close()
    await runtime.dispose()
  })

  it("force-closes detached contexts with their installation", async () => {
    const runtime = createRuntime()
    let disposed = 0
    const useResource = runtime.defineDependency<object>({
      name: "resource",
      dispose: () => {
        disposed += 1
      },
    })
    const installation = runtime.install([])
    let releaseBackgroundWork!: () => void
    const backgroundGate = new Promise<void>(resolve => {
      releaseBackgroundWork = resolve
    })
    let backgroundTask!: Promise<void>

    await runtime.withOverrides(
      provideFactory(useResource, () => ({})),
      () => {
        backgroundTask = runtime.runDetached(async () => {
          useResource()
          await backgroundGate
        })
      },
    )

    await installation.close()
    expect(disposed).toBe(1)
    releaseBackgroundWork()
    await backgroundTask
    await runtime.dispose()
  })

  it("uses the root lifecycle when detaching without an installation", async () => {
    const runtime = createRuntime({ name: "app" })
    let disposed = 0
    const useResource = runtime.defineDependency<object>({
      name: "resource",
      dispose: () => {
        disposed += 1
      },
    })
    let releaseBackgroundWork!: () => void
    const backgroundGate = new Promise<void>(resolve => {
      releaseBackgroundWork = resolve
    })
    let backgroundTask!: Promise<void>

    await runtime.withOverrides(
      provideFactory(useResource, () => ({})),
      () => {
        backgroundTask = runtime.runDetached(async () => {
          useResource()
          await backgroundGate
        })
      },
    )

    let conflict: unknown
    try {
      runtime.install([])
    } catch (caught) {
      conflict = caught
    }
    expect(conflict).toBeInstanceOf(InstallationConflictError)
    expect((conflict as InstallationConflictError).reason).toBe("live-scopes")

    await runtime.dispose()
    expect(disposed).toBe(1)
    releaseBackgroundWork()
    await backgroundTask
  })

  it("closes an active installation during runtime disposal", async () => {
    const runtime = createRuntime()
    let disposeCount = 0
    const useOwnedValue = runtime.defineDependency(() => ({}), {
      dispose: () => {
        disposeCount += 1
      },
    })
    const installation = runtime.install([])
    runtime.resolve(useOwnedValue)

    await runtime.dispose()
    expect(disposeCount).toBe(1)
    await installation.close()
    expect(disposeCount).toBe(1)
    expect(() => runtime.install([])).toThrow(ScopeClosedError)
  })

  it("reports installation cleanup failures and permits replacement", async () => {
    const runtime = createRuntime()
    const cleanupError = new Error("cleanup failed")
    const useConfig = runtime.defineDependency<object>({ name: "config" })
    const useOwnedValue = runtime.defineDependency(() => ({ config: useConfig() }), {
      dispose: () => {
        throw cleanupError
      },
    })
    const installation = runtime.install([provide(useConfig, {})])
    runtime.resolve(useOwnedValue)

    const close = installation.close()
    expect(installation.close()).toBe(close)
    const closeError = await close.then(
      () => undefined,
      error => error as AggregateError,
    )
    expect(closeError).toBeInstanceOf(AggregateError)
    expect(closeError?.errors).toEqual([cleanupError])

    const replacement = runtime.install([])
    await replacement.close()
    await runtime.dispose()
  })
})

describe("reset", () => {
  it("cleans up owned values and leaves the runtime ready for use", async () => {
    const runtime = createRuntime()
    const disposed: string[] = []
    let connectionCount = 0
    const useConfig = runtime.defineDependency<string>({ name: "config" })
    const useConnection = runtime.defineDependency(() => `connection-${++connectionCount}`, {
      dispose: async connection => {
        await Promise.resolve()
        disposed.push(connection)
      },
    })
    const useService = runtime.defineDependency(() => `${useConfig()} over ${useConnection()}`, {
      dispose: service => {
        disposed.push(service)
      },
    })
    const readConnection = memoize(() => useConnection())

    const previous = runtime.install(provide(useConfig, "old"))
    expect(useService()).toBe("old over connection-1")
    expect(readConnection()).toBe("connection-1")

    await runtime.reset()
    expect(disposed).toEqual(["old over connection-1", "connection-1"])
    expect(() => useConfig()).toThrow(MissingProviderError)

    runtime.install(provide(useConfig, "new"))
    await previous.close()
    expect(useService()).toBe("new over connection-2")
    expect(readConnection()).toBe("connection-2")

    await runtime.dispose()
    expect(disposed.slice(2)).toEqual(["new over connection-2", "connection-2"])
  })

  it("stops a worker before the dependencies its factory called", async () => {
    const runtime = createRuntime()
    const events: string[] = []
    const useDb = runtime.defineDependency(() => ({}), {
      dispose: () => {
        events.push("db closed")
      },
    })
    const useWorker = runtime.defineDependency(() => ({ db: useDb() }), {
      dispose: async () => {
        await Promise.resolve()
        events.push("worker stopped")
      },
    })
    runtime.install()
    useWorker()

    await runtime.reset()
    expect(events).toEqual(["worker stopped", "db closed"])
    await runtime.dispose()
  })

  it("rejects root access during cleanup and keeps earlier scopes closed", async () => {
    const runtime = createRuntime()
    const cleanup = Promise.withResolvers<void>()
    const useSlow = runtime.defineDependency(() => ({}), { dispose: () => cleanup.promise })
    let creationCount = 0
    const useOther = runtime.defineDependency(() => {
      creationCount += 1
      return "other"
    })
    const slowScope = runtime.createScope(provideFactory(useSlow, () => ({})))
    slowScope.resolve(useSlow)
    // Closed only after slowScope, so it is still active while that one closes.
    const liveScope = runtime.createScope()

    const reset = runtime.reset()
    expect(() => useOther()).toThrow(ScopeClosedError)
    expect(() => liveScope.resolve(useOther)).toThrow(ScopeClosedError)
    // A value created now would have no owner to clean it up.
    expect(creationCount).toBe(0)
    expect(() => runtime.createScope()).toThrow(ScopeClosedError)
    expect(() => runtime.install()).toThrow(ScopeClosedError)
    cleanup.resolve()
    await reset

    expect(useOther()).toBe("other")
    expect(() => liveScope.resolve(useOther)).toThrow(ScopeClosedError)
    await runtime.dispose()
  })

  it("shuts down detached streams", async () => {
    const runtime = createRuntime()
    let streamSignal!: AbortSignal
    const stream = runtime.createDetachedStream(async function* (_scope, signal) {
      streamSignal = signal
      yield "open"
      yield "unread"
    })
    expect(await stream.next()).toEqual({ done: false, value: "open" })

    await runtime.reset()
    expect(streamSignal.aborted).toBe(true)
    await expect(stream.next()).rejects.toBeInstanceOf(ScopeClosedError)
    runtime.install()
    await runtime.dispose()
  })

  it("waits for an installation that is already closing", async () => {
    const runtime = createRuntime()
    const cleanup = Promise.withResolvers<void>()
    const useValue = runtime.defineDependency<object>({ dispose: () => cleanup.promise })
    const closing = runtime.install(provide(useValue, {}, { dispose: true })).close()

    let resetSettled = false
    const reset = runtime.reset().then(() => {
      resetSettled = true
    })
    await new Promise(resolve => setImmediate(resolve))
    expect(resetSettled).toBe(false)
    cleanup.resolve()
    await reset

    runtime.install()
    await closing
    await runtime.dispose()
  })

  it("reports cleanup failures and leaves the runtime ready for use", async () => {
    const runtime = createRuntime()
    const cleanupError = new Error("cleanup failed")
    let creationCount = 0
    const useValue = runtime.defineDependency(() => ++creationCount, {
      dispose: value => {
        if (value === 1) throw cleanupError
      },
    })
    useValue()

    const error = await runtime.reset().then(
      () => undefined,
      (caught: unknown) => caught as AggregateError,
    )
    expect(error).toBeInstanceOf(AggregateError)
    expect(error?.errors).toEqual([cleanupError])
    runtime.install()
    expect(useValue()).toBe(2)
    await runtime.dispose()
  })

  it("shares one cleanup between concurrent calls and can be repeated", async () => {
    const runtime = createRuntime()
    let disposeCount = 0
    const useValue = runtime.defineDependency(() => ({}), {
      dispose: () => {
        disposeCount += 1
      },
    })
    useValue()
    const reset = runtime.reset()
    expect(runtime.reset()).toBe(reset)
    await reset
    expect(disposeCount).toBe(1)

    useValue()
    await runtime.reset()
    expect(disposeCount).toBe(2)
    await runtime.dispose()
  })

  it("shares its promise with a call made by an abort listener", async () => {
    const runtime = createRuntime()
    let nestedReset: Promise<void> | undefined
    runtime.createDetachedStream((_scope, signal) => {
      signal.addEventListener("abort", () => {
        nestedReset = runtime.reset()
      })
      return (async function* () {})()
    })

    const reset = runtime.reset()
    expect(nestedReset).toBe(reset)
    await reset
    runtime.install()
    await runtime.dispose()
  })

  it("leaves a disposed runtime closed", async () => {
    const runtime = createRuntime()
    const useValue = runtime.defineDependency(() => "value")

    const reset = runtime.reset()
    const dispose = runtime.dispose()
    expect(() => runtime.reset()).toThrow(ScopeClosedError)
    await Promise.all([reset, dispose])
    expect(() => useValue()).toThrow(ScopeClosedError)
    expect(() => runtime.reset()).toThrow(ScopeClosedError)
  })

  it("rejects calls from factories and disposers", async () => {
    const runtime = createRuntime()
    let disposerError: unknown
    const useValue = runtime.defineDependency(() => ({}), {
      dispose: () => {
        try {
          void runtime.reset()
        } catch (caught) {
          disposerError = caught
        }
      },
    })
    const useResetting = runtime.defineDependency(() => runtime.reset())
    useValue()

    expect(() => useResetting()).toThrow(FactoryScopeOperationError)
    await runtime.reset()
    expect(disposerError).toBeInstanceOf(DisposerContextError)
    await runtime.dispose()
  })
})

describe("cross-runtime boundaries", () => {
  it("rejects provisions and reads across runtime boundaries", async () => {
    const runtimeA = createRuntime({ name: "runtime-a" })
    const runtimeB = createRuntime({ name: "runtime-b" })
    const useRuntimeAValue = runtimeA.defineDependency(() => "runtime-a", {
      name: "runtime-a-value",
    })

    expect(() => runtimeB.createScope([provide(useRuntimeAValue, "wrong")])).toThrow(
      CrossRuntimeDependencyError,
    )
    expect(() => runtimeB.resolve(useRuntimeAValue)).toThrow(CrossRuntimeDependencyError)

    const useConsumer = runtimeB.defineDependency(() => useRuntimeAValue(), {
      name: "consumer",
    })
    expect(() => runtimeB.resolve(useConsumer)).toThrow(CrossRuntimeDependencyError)

    const scopeB = runtimeB.createScope()
    const useRuntimeBValue = runtimeB.defineDependency(() => "runtime-b", {
      name: "runtime-b-value",
    })
    const useExplicitConsumer = runtimeA.defineDependency(() => scopeB.resolve(useRuntimeBValue), {
      name: "explicit-consumer",
    })
    expect(() => runtimeA.resolve(useExplicitConsumer)).toThrow(CrossRuntimeDependencyError)

    await scopeB.close()
    await runtimeA.dispose()
    await runtimeB.dispose()
  })

  it("distinguishes runtime instances with the same name", async () => {
    const runtimeA = createRuntime({ name: "app" })
    const runtimeB = createRuntime({ name: "app" })
    const useValue = runtimeA.defineDependency(() => "value", {
      name: "value",
    })

    let error: unknown
    try {
      runtimeB.resolve(useValue)
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(CrossRuntimeDependencyError)
    expect((error as CrossRuntimeDependencyError).dependencyRuntimeName).toBe("app")
    expect((error as CrossRuntimeDependencyError).requestedRuntimeName).toBe("app")
    expect((error as Error).message).toBe(
      'Dependency "value" belongs to a different runtime instance also named "app".',
    )

    await runtimeA.dispose()
    await runtimeB.dispose()
  })

  it("allows scope management in an independent runtime during a factory", async () => {
    const runtimeA = createRuntime({ name: "runtime-a" })
    const runtimeB = createRuntime({ name: "runtime-b" })
    let installationClose: Promise<void> | undefined
    const useInstallation = runtimeA.defineDependency(
      () => {
        installationClose = runtimeB.install([]).close()
        return "installed"
      },
      { name: "installation" },
    )

    expect(runtimeA.resolve(useInstallation)).toBe("installed")
    await installationClose

    const scopeB = runtimeB.createScope()
    let childB: Scope | undefined
    let overridesResult: Promise<string> | undefined
    let scopeClose: Promise<void> | undefined
    const useOperations = runtimeA.defineDependency(
      () => {
        const runResult = scopeB.run(() => "run")
        childB = runtimeB.createScope()
        overridesResult = runtimeB.withOverrides([], () => "overrides")
        scopeClose = scopeB.close()
        return runResult
      },
      { name: "operations" },
    )

    expect(runtimeA.resolve(useOperations)).toBe("run")
    expect(await overridesResult).toBe("overrides")
    await scopeClose
    await childB?.close()

    let runtimeDispose: Promise<void> | undefined
    const useDispose = runtimeA.defineDependency(
      () => {
        runtimeDispose = runtimeB.dispose()
        return "disposed"
      },
      { name: "dispose" },
    )
    expect(runtimeA.resolve(useDispose)).toBe("disposed")
    await runtimeDispose
    await runtimeA.dispose()
  })

  it("explains metadata from invalid or duplicate package copies", async () => {
    const runtime = createRuntime()
    const foreignDependency = (() => "value") as Dependency<string>
    const foreignProvision = {} as Provision

    expect(() => runtime.resolve(foreignDependency)).toThrow(
      /package may be installed or bundled more than once/,
    )
    expect(() => runtime.createScope([foreignProvision])).toThrow(
      /package may be installed or bundled more than once/,
    )
    await runtime.dispose()
  })
})
