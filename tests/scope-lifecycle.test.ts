import { describe, expect, it } from "bun:test"
import { setTimeout as abortableDelay } from "node:timers/promises"

import type { Scope } from "ripple-di"
import {
  createRuntime,
  DetachedContextOwnedProvisionError,
  DisposerContextError,
  DuplicateProviderError,
  FactoryError,
  LeakedChildScopeError,
  memoize,
  MissingProviderError,
  OwnedProvisionReuseError,
  provide,
  provideFactory,
  ProvisionScopeOperationError,
  ScopeClosedError,
  withoutProvider,
} from "ripple-di"

import { createQueryBuilder } from "./awaitable"

const delay = (milliseconds: number) =>
  new Promise<void>(resolve => setTimeout(resolve, milliseconds))

// A short timer forces a real async context switch without slowing the suite.
const ASYNC_CONTEXT_DELAY_MS = 5
// Distinctive value used to prove a successful callback result is preserved.
const CALLBACK_RESULT = 42

describe("scope creation", () => {
  it("validates duplicate lists before installing owned values", async () => {
    const runtime = createRuntime()
    const useValue = runtime.defineDependency<object>({ name: "value" })
    const value = {}
    let disposed = 0
    const owned = provide(useValue, value, {
      dispose: () => {
        disposed += 1
      },
    })

    expect(() => runtime.createScope([owned, owned])).toThrow(DuplicateProviderError)
    expect(disposed).toBe(0)
    const scope = runtime.createScope([owned])
    await scope.close()
    expect(disposed).toBe(1)
    await runtime.dispose()
    expect(disposed).toBe(1)
  })

  it("rejects installing one owned-value provision in two scopes", async () => {
    const runtime = createRuntime()
    const useValue = runtime.defineDependency<object>({ name: "value" })
    const value = {}
    let disposed = 0
    const owned = provide(useValue, value, {
      dispose: () => {
        disposed += 1
      },
    })
    const owner = runtime.createScope([owned])

    expect(() => runtime.createScope([owned])).toThrow(OwnedProvisionReuseError)
    await owner.close()
    expect(disposed).toBe(1)
    await runtime.dispose()
  })

  it("rejects scope management while reading provisions", async () => {
    const runtime = createRuntime()
    const useResource = runtime.defineDependency<object>({ name: "resource", dispose: true })
    const parent = runtime.createScope()
    const operations = [() => parent.close(), () => runtime.createScope(), () => runtime.dispose()]
    let operation: (() => unknown) | undefined
    let disposeCount = 0
    const resource = {
      get [Symbol.dispose]() {
        operation?.()
        return () => {
          disposeCount += 1
        }
      },
    }
    const owned = provide(useResource, resource, { dispose: true })

    for (const reentry of operations) {
      operation = reentry
      expect(() => parent.createScope(owned)).toThrow(ProvisionScopeOperationError)
    }
    operation = undefined
    await parent.createScope(owned).close()
    expect(disposeCount).toBe(1)
    await parent.close()
    await runtime.dispose()
  })

  it("keeps borrowed-value and factory provisions reusable", async () => {
    const runtime = createRuntime()
    const useBorrowed = runtime.defineDependency<object>({ name: "borrowed" })
    const useCreated = runtime.defineDependency<object>({ name: "created" })
    const borrowedValue = {}
    const borrowed = provide(useBorrowed, borrowedValue)
    const created = provideFactory(useCreated, () => ({}))
    const left = runtime.createScope([borrowed, created])
    const right = runtime.createScope([borrowed, created])

    expect(left.resolve(useBorrowed)).toBe(borrowedValue)
    expect(right.resolve(useBorrowed)).toBe(borrowedValue)
    expect(left.resolve(useCreated)).not.toBe(right.resolve(useCreated))
    await left.close()
    await right.close()
    await runtime.dispose()
  })
})

describe("ambient scope and concurrency", () => {
  it("routes runtime methods through the active scope", async () => {
    const runtime = createRuntime()
    const useValue = runtime.defineDependency(() => "root", {
      name: "value",
    })
    const parent = runtime.createScope([provide(useValue, "parent")])
    let child: Scope | undefined

    await parent.run(async () => {
      expect(runtime.resolve(useValue)).toBe("parent")
      expect(await runtime.withOverrides([provide(useValue, "nested")], () => useValue())).toBe(
        "nested",
      )

      child = runtime.createScope()
      expect(child.resolve(useValue)).toBe("parent")
    })

    await child?.close()
    await parent.close()
    await runtime.dispose()
  })

  it("runs detached beneath the installation when called outside any scope", async () => {
    const runtime = createRuntime()
    const useTenant = runtime.defineDependency<string>({ name: "tenant" })
    const installation = runtime.install(provide(useTenant, "installed"))
    let releaseTail!: () => void
    const tailGate = new Promise<void>(resolve => {
      releaseTail = resolve
    })

    const detachedTail = runtime.runDetached(async scope => {
      await tailGate
      return `${useTenant()}/${scope.resolve(useTenant)}`
    })

    releaseTail()
    expect(await detachedTail).toBe("installed/installed")
    await installation.close()
    await runtime.dispose()
  })

  it("isolates parallel overrides and keeps siblings independent", async () => {
    const runtime = createRuntime()
    const useValue = runtime.defineDependency(() => "root", {
      name: "value",
    })
    const useView = runtime.defineDependency(() => ({ value: useValue() }), {
      name: "view",
    })

    const results = await Promise.all([
      runtime.withOverrides([provide(useValue, "left")], async scope => {
        const identity = useView()
        await delay(ASYNC_CONTEXT_DELAY_MS)
        expect(useView()).toBe(identity)
        expect(scope.resolve(useView)).toBe(identity)
        return identity.value
      }),
      runtime.withOverrides([provide(useValue, "right")], async () => {
        await Promise.resolve()
        return useView().value
      }),
    ])
    expect(results).toEqual(["left", "right"])

    const left = runtime.createScope([provide(useValue, "left")])
    const right = runtime.createScope([provide(useValue, "right")])
    await left.close()
    expect(right.resolve(useView).value).toBe("right")
    await right.close()
    await runtime.dispose()
  })

  it("runs one live scope repeatedly and rejects detached reads after close", async () => {
    const runtime = createRuntime()
    const useValue = runtime.defineDependency(() => "root", {
      name: "value",
    })
    const scope = runtime.createScope([provide(useValue, "scope")])

    expect(scope.run(() => useValue())).toBe("scope")
    expect(scope.run(() => useValue())).toBe("scope")

    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let detached!: Promise<string>
    scope.run(() => {
      detached = gate.then(() => useValue())
    })
    await scope.close()
    release()
    await expect(detached).rejects.toBeInstanceOf(ScopeClosedError)
    await runtime.dispose()
  })
})

describe("detached context", () => {
  it("rejects capture from the current retiring scope", async () => {
    const runtime = createRuntime()
    const useValue = runtime.defineDependency<string>({ name: "value" })
    const parent = runtime.createScope([provide(useValue, "parent")])
    const child = parent.createScope()
    let continueCallback!: () => void
    const callbackGate = new Promise<void>(resolve => {
      continueCallback = resolve
    })
    let error: unknown

    const callback = parent.run(async () => {
      await callbackGate
      error = await runtime
        .runDetached(() => useValue())
        .then(
          () => undefined,
          reason => reason,
        )
    })
    const retirement = parent.retire()
    continueCallback()
    await callback

    expect(error).toBeInstanceOf(ScopeClosedError)
    expect((error as ScopeClosedError).state).toBe("retiring")
    await child.close()
    await retirement
    await runtime.dispose()
  })

  it("captures through a retiring ancestor from its active child", async () => {
    const runtime = createRuntime()
    const useParent = runtime.defineDependency<string>({ name: "parent" })
    const useChild = runtime.defineDependency<string>({ name: "child" })
    const parent = runtime.createScope([provide(useParent, "parent")])
    const child = parent.createScope([provide(useChild, "child")])
    const retirement = parent.retire()

    const value = await child.run(() => runtime.runDetached(() => `${useParent()}/${useChild()}`))

    expect(value).toBe("parent/child")
    await child.close()
    await retirement
    await runtime.dispose()
  })

  it("replays nested borrowed overrides after their source scopes close", async () => {
    const runtime = createRuntime()
    const useLocale = runtime.defineDependency<string>({ name: "locale" })
    const useTraceId = runtime.defineDependency<string>({ name: "trace-id" })
    const sharedContext = { requestId: "request-42" }
    const useContext = runtime.defineDependency<object>({ name: "context" })
    const installation = runtime.install([
      provide(useLocale, "en"),
      provide(useTraceId, "application"),
    ])
    let releaseBackgroundWork!: () => void
    const backgroundGate = new Promise<void>(resolve => {
      releaseBackgroundWork = resolve
    })
    let backgroundTask!: Promise<readonly [string, string, object]>

    await runtime.withOverrides(
      [provide(useLocale, "de"), provide(useContext, sharedContext)],
      () =>
        runtime.withOverrides(provide(useTraceId, "request-42"), () => {
          backgroundTask = runtime.runDetached(async scope => {
            await backgroundGate
            return [useLocale(), useTraceId(), scope.resolve(useContext)] as const
          })
        }),
    )

    expect(runtime.resolve(useLocale)).toBe("en")
    expect(runtime.resolve(useTraceId)).toBe("application")
    releaseBackgroundWork()
    expect(await backgroundTask).toEqual(["de", "request-42", sharedContext])
    await installation.close()
    await runtime.dispose()
  })

  it("recreates factory values and caches in their original layer boundaries", async () => {
    const runtime = createRuntime()
    const disposed: string[] = []
    let nextOuterId = 1
    let nextInnerId = 1
    const useOuter = runtime.defineDependency<{ id: string }>({
      name: "outer",
      dispose: value => {
        disposed.push(value.id)
      },
    })
    const useInner = runtime.defineDependency<{ id: string }>({
      name: "inner",
      dispose: value => {
        disposed.push(value.id)
      },
    })
    const useDerived = runtime.defineDependency(() => ({
      outer: useOuter(),
      inner: useInner(),
    }))
    let releaseBackgroundWork!: () => void
    const backgroundGate = new Promise<void>(resolve => {
      releaseBackgroundWork = resolve
    })
    let sourceDerived!: ReturnType<typeof useDerived>
    let backgroundTask!: Promise<ReturnType<typeof useDerived>>

    await runtime.withOverrides(
      provideFactory(useOuter, () => ({ id: `outer-${nextOuterId++}` })),
      () =>
        runtime.withOverrides(
          provideFactory(useInner, () => ({ id: `inner-${nextInnerId++}` })),
          () => {
            useInner()
            useOuter()
            sourceDerived = useDerived()
            backgroundTask = runtime.runDetached(async () => {
              useInner()
              useOuter()
              const derived = useDerived()
              await backgroundGate
              return derived
            })
          },
        ),
    )

    expect(disposed).toEqual(["inner-1", "outer-1"])
    releaseBackgroundWork()
    const detachedDerived = await backgroundTask
    expect(detachedDerived).not.toBe(sourceDerived)
    expect(detachedDerived.outer.id).toBe("outer-2")
    expect(detachedDerived.inner.id).toBe("inner-2")
    expect(disposed).toEqual(["inner-1", "outer-1", "inner-2", "outer-2"])
    await runtime.dispose()
  })

  it("rejects owned values before creating a detached scope", async () => {
    const runtime = createRuntime()
    const useConnection = runtime.defineDependency<object>({
      name: "connection",
    })
    const connection = {}
    let disposed = 0
    let callbackCalled = false

    await runtime.withOverrides(
      provide(useConnection, connection, {
        dispose: () => {
          disposed += 1
        },
      }),
      async () => {
        const error = await runtime
          .runDetached(() => {
            callbackCalled = true
          })
          .then(
            () => undefined,
            reason => reason,
          )

        expect(error).toBeInstanceOf(DetachedContextOwnedProvisionError)
        expect((error as DetachedContextOwnedProvisionError).dependencyName).toBe("connection")
      },
    )

    expect(callbackCalled).toBe(false)
    expect(disposed).toBe(1)
    const installation = runtime.install([])
    await installation.close()
    await runtime.dispose()
  })

  it("keeps parallel detached contexts isolated", async () => {
    const runtime = createRuntime()
    let nextSessionId = 1
    const useSession = runtime.defineDependency<{ id: number }>({
      name: "session",
    })
    let backgroundTasks!: readonly [Promise<number>, Promise<number>]

    await runtime.withOverrides(
      provideFactory(useSession, () => ({ id: nextSessionId++ })),
      () => {
        backgroundTasks = [
          runtime.runDetached(async () => {
            const session = useSession()
            await delay(ASYNC_CONTEXT_DELAY_MS)
            expect(useSession()).toBe(session)
            return session.id
          }),
          runtime.runDetached(() => useSession().id),
        ]
      },
    )

    expect(await Promise.all(backgroundTasks)).toEqual([1, 2])
    await runtime.dispose()
  })

  it("removes a value from detached work with withoutProvider inside", async () => {
    const runtime = createRuntime()
    const useTenant = runtime.defineDependency<string>({ name: "tenant" })
    const useUser = runtime.defineDependency<string>({ name: "user" })
    let backgroundTask!: Promise<readonly [string, unknown]>

    await runtime.withOverrides([provide(useTenant, "acme"), provide(useUser, "alice")], () => {
      backgroundTask = runtime.runDetached(() =>
        runtime.withOverrides(withoutProvider(useUser), () => {
          let userError: unknown
          try {
            useUser()
          } catch (error) {
            userError = error
          }
          return [useTenant(), userError] as const
        }),
      )
    })

    const [tenant, userError] = await backgroundTask
    expect(tenant).toBe("acme")
    expect(userError).toBeInstanceOf(MissingProviderError)
    await runtime.dispose()
  })

  it("rejects a generator returned from the callback", async () => {
    const runtime = createRuntime()
    const useValue = runtime.defineDependency(() => "value", { name: "value" })
    const results = await Promise.allSettled([
      runtime.runDetached(async function* () {
        yield useValue()
      }),
      runtime.runDetached(async () =>
        (function* () {
          yield useValue()
        })(),
      ),
    ])

    for (const result of results) {
      expect(result.status).toBe("rejected")
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(TypeError)
    }
    await runtime.dispose()
  })
})

describe("detached stream", () => {
  async function* repeatReads(read: () => string) {
    while (true) {
      yield read()
    }
  }

  it("reads the creating context after its scope closes", async () => {
    const runtime = createRuntime()
    const useLocale = runtime.defineDependency<string>({ name: "locale" })
    const installation = runtime.install(provide(useLocale, "en"))

    const stream = await runtime.withOverrides(provide(useLocale, "de"), () =>
      runtime.createDetachedStream(() => repeatReads(() => useLocale())),
    )
    const reader = stream[Symbol.asyncIterator]()

    expect(runtime.resolve(useLocale)).toBe("en")
    expect((await reader.next()).value).toBe("de")
    await delay(ASYNC_CONTEXT_DELAY_MS)
    expect((await reader.next()).value).toBe("de")
    await reader.return?.()
    await installation.close()
    await runtime.dispose()
  })

  it("reproduces nested layers for the whole stream", async () => {
    const runtime = createRuntime()
    const useLocale = runtime.defineDependency<string>({ name: "locale" })
    const useTraceId = runtime.defineDependency<string>({ name: "trace-id" })

    const stream = await runtime.withOverrides(provide(useLocale, "de"), () =>
      runtime.withOverrides(provide(useTraceId, "trace-1"), () =>
        runtime.createDetachedStream(() => repeatReads(() => `${useLocale()}/${useTraceId()}`)),
      ),
    )
    const reader = stream[Symbol.asyncIterator]()

    expect((await reader.next()).value).toBe("de/trace-1")
    await reader.return?.()
    await runtime.dispose()
  })

  it("opens the source synchronously inside the detached scope", async () => {
    const runtime = createRuntime()
    const useLocale = runtime.defineDependency<string>({ name: "locale" })
    let openedWith: string | undefined
    let openedIn: Scope | undefined

    const stream = await runtime.withOverrides(provide(useLocale, "de"), () => {
      const created = runtime.createDetachedStream(scope => {
        openedWith = useLocale()
        openedIn = scope
        return repeatReads(() => useLocale())
      })
      expect(openedWith).toBe("de")
      return created
    })

    expect(openedIn?.resolve(useLocale)).toBe("de")
    await stream[Symbol.asyncDispose]()
    await runtime.dispose()
  })

  it("owns factory values until the reader returns", async () => {
    const runtime = createRuntime()
    let disposed = 0
    const useConnection = runtime.defineDependency<{ id: number }>({
      name: "connection",
      dispose: () => {
        disposed += 1
      },
    })

    const stream = await runtime.withOverrides(
      provideFactory(useConnection, () => ({ id: 1 })),
      () =>
        runtime.createDetachedStream(() => repeatReads(() => `connection-${useConnection().id}`)),
    )
    const reader = stream[Symbol.asyncIterator]()

    expect((await reader.next()).value).toBe("connection-1")
    expect(disposed).toBe(0)
    expect(await reader.return?.()).toEqual({ done: true, value: undefined })
    expect(disposed).toBe(1)
    expect(await reader.next()).toEqual({ done: true, value: undefined })
    await runtime.dispose()
  })

  it("releases the scopes when the source finishes", async () => {
    const runtime = createRuntime()
    let disposed = 0
    const useConnection = runtime.defineDependency<object>({
      name: "connection",
      dispose: () => {
        disposed += 1
      },
    })
    const values: string[] = []

    const stream = await runtime.withOverrides(
      provideFactory(useConnection, () => ({})),
      () =>
        runtime.createDetachedStream(async function* () {
          useConnection()
          yield "single"
        }),
    )
    for await (const value of stream) {
      values.push(value)
    }

    expect(values).toEqual(["single"])
    expect(disposed).toBe(1)
    await runtime.dispose()
  })

  it("releases the scopes when a read fails", async () => {
    const runtime = createRuntime()
    let disposed = 0
    const useConnection = runtime.defineDependency<object>({
      name: "connection",
      dispose: () => {
        disposed += 1
      },
    })
    const failure = new Error("read failed")

    const stream = await runtime.withOverrides(
      provideFactory(useConnection, () => ({})),
      () =>
        runtime.createDetachedStream(async function* () {
          useConnection()
          yield "before failure"
          throw failure
        }),
    )
    const reader = stream[Symbol.asyncIterator]()

    expect((await reader.next()).value).toBe("before failure")
    expect(await reader.next().catch(error => error)).toBe(failure)
    expect(disposed).toBe(1)
    await runtime.dispose()
  })

  it.each(["finishes", "fails"])(
    "keeps the scopes for a concurrent read when the source %s",
    async ending => {
      const runtime = createRuntime()
      let disposed = 0
      const useConnection = runtime.defineDependency<object>({
        dispose: () => {
          disposed += 1
        },
      })
      const failure = new Error("source failed")
      let unblockRead!: () => void
      const readGate = new Promise<void>(resolve => {
        unblockRead = resolve
      })
      let reads = 0

      const stream = await runtime.withOverrides(
        provideFactory(useConnection, () => ({})),
        () =>
          runtime.createDetachedStream(() => {
            const connection = useConnection()
            return {
              [Symbol.asyncIterator]: () => ({
                next: async (): Promise<IteratorResult<string>> => {
                  reads += 1
                  if (reads === 2) {
                    if (ending === "fails") throw failure
                    return { done: true, value: undefined }
                  }
                  await readGate
                  expect(useConnection()).toBe(connection)
                  expect(disposed).toBe(0)
                  return { done: false, value: "last value" }
                },
              }),
            }
          }),
      )
      const reader = stream[Symbol.asyncIterator]()
      const pendingRead = reader.next()
      const endingRead = reader.next()
      await delay(ASYNC_CONTEXT_DELAY_MS)

      expect(disposed).toBe(0)
      unblockRead()
      expect(await pendingRead).toEqual({ done: false, value: "last value" })
      if (ending === "fails") {
        await expect(endingRead).rejects.toBe(failure)
      } else {
        expect(await endingRead).toEqual({ done: true, value: undefined })
      }
      expect(disposed).toBe(1)
      expect(await reader.next()).toEqual({ done: true, value: undefined })
      await runtime.dispose()
    },
  )

  it("forwards throw() into the source context", async () => {
    const runtime = createRuntime()
    const useLocale = runtime.defineDependency<string>({ name: "locale" })
    const signal = new Error("stop")
    let streamSignal!: AbortSignal
    let caughtIn: string | undefined

    const stream = await runtime.withOverrides(provide(useLocale, "de"), () =>
      runtime.createDetachedStream(async function* (_scope, lifecycleSignal) {
        streamSignal = lifecycleSignal
        try {
          yield "reading"
        } catch (error) {
          caughtIn = `${useLocale()}:${(error as Error).message}`
          yield "recovered"
        }
      }),
    )
    const reader = stream[Symbol.asyncIterator]()

    expect((await reader.next()).value).toBe("reading")
    expect((await reader.throw?.(signal))?.value).toBe("recovered")
    expect(caughtIn).toBe("de:stop")
    expect(streamSignal.aborted).toBe(false)
    expect(await reader.next()).toEqual({ done: true, value: undefined })
    expect(streamSignal.aborted).toBe(true)
    await runtime.dispose()
  })

  it("rejects throw() from a source without throw and releases the scopes", async () => {
    const runtime = createRuntime()
    let disposed = 0
    const useConnection = runtime.defineDependency<object>({
      name: "connection",
      dispose: () => {
        disposed += 1
      },
    })
    const failure = new Error("stop")

    const stream = await runtime.withOverrides(
      provideFactory(useConnection, () => ({})),
      () =>
        runtime.createDetachedStream((): AsyncIterable<string> => ({
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              useConnection()
              return { done: false, value: "reading" }
            },
          }),
        })),
    )
    const reader = stream[Symbol.asyncIterator]()

    expect((await reader.next()).value).toBe("reading")
    expect(await reader.throw?.(failure).catch(error => error)).toBe(failure)
    expect(disposed).toBe(1)
    await runtime.dispose()
  })

  it("closes an unread source in its context through asyncDispose", async () => {
    const runtime = createRuntime()
    const useLocale = runtime.defineDependency<string>({ name: "locale" })
    let closedIn: string | undefined

    const stream = await runtime.withOverrides(provide(useLocale, "de"), () =>
      runtime.createDetachedStream((): AsyncIterable<string> => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => ({ done: false, value: useLocale() }),
          return: async () => {
            closedIn = useLocale()
            return { done: true, value: undefined }
          },
        }),
      })),
    )

    await stream[Symbol.asyncDispose]()

    expect(closedIn).toBe("de")
    const installation = runtime.install([])
    await installation.close()
    await runtime.dispose()
  })

  it("releases the scopes when opening the source fails", async () => {
    const runtime = createRuntime()
    let disposed = 0
    const useConnection = runtime.defineDependency<object>({
      name: "connection",
      dispose: () => {
        disposed += 1
      },
    })
    const failure = new Error("open failed")

    await runtime.withOverrides(
      provideFactory(useConnection, () => ({})),
      () => {
        expect(() =>
          runtime.createDetachedStream(() => {
            useConnection()
            throw failure
          }),
        ).toThrow(failure)
      },
    )
    await delay(ASYNC_CONTEXT_DELAY_MS)

    expect(disposed).toBe(1)
    const installation = runtime.install([])
    await installation.close()
    await runtime.dispose()
  })

  it("rejects owned values before opening the source", async () => {
    const runtime = createRuntime()
    const useConnection = runtime.defineDependency<object>({
      name: "connection",
    })
    let opened = false

    await runtime.withOverrides(provide(useConnection, {}, { dispose: () => {} }), () => {
      expect(() =>
        runtime.createDetachedStream(() => {
          opened = true
          return repeatReads(() => "unreachable")
        }),
      ).toThrow(DetachedContextOwnedProvisionError)
    })

    expect(opened).toBe(false)
    const installation = runtime.install([])
    await installation.close()
    await runtime.dispose()
  })
})

describe("detached stream cancellation", () => {
  it.each(["before opening", "during opening", "before reading"])(
    "closes an unread source when cancelled %s",
    async timing => {
      const runtime = createRuntime()
      const controller = new AbortController()
      const reason = new Error("request cancelled")
      let disposed = 0
      let notifyDisposed!: () => void
      const disposal = new Promise<void>(resolve => {
        notifyDisposed = resolve
      })
      const useConnection = runtime.defineDependency<object>({
        dispose: () => {
          disposed += 1
          notifyDisposed()
        },
      })
      let streamSignal!: AbortSignal
      let started = false
      if (timing === "before opening") controller.abort(reason)

      const stream = await runtime.withOverrides(
        provideFactory(useConnection, () => ({})),
        () =>
          runtime.createDetachedStream(
            (_scope, signal) => {
              streamSignal = signal
              expect(signal.aborted).toBe(timing === "before opening")
              useConnection()
              if (timing === "during opening") {
                controller.abort(reason)
                expect(signal.aborted).toBe(true)
              }
              return (async function* () {
                started = true
                yield "unreachable"
              })()
            },
            { signal: controller.signal },
          ),
      )
      if (timing === "before reading") controller.abort(reason)

      // Cleanup must start without a next(), return(), or asyncDispose call.
      await disposal
      expect(streamSignal.aborted).toBe(true)
      expect(streamSignal.reason).toBe(reason)
      expect(started).toBe(false)
      const reader = stream[Symbol.asyncIterator]()
      expect(await reader.next()).toEqual({ done: true, value: undefined })
      await reader.return?.()
      await stream[Symbol.asyncDispose]()
      expect(disposed).toBe(1)
      const installation = runtime.install([])
      await installation.close()
      await runtime.dispose()
      expect(disposed).toBe(1)
    },
  )

  it.each(["external", "return", "asyncDispose"])(
    "interrupts a parked generator through %s and keeps its finally scope alive",
    async method => {
      const runtime = createRuntime()
      const controller = new AbortController()
      let disposed = 0
      const useConnection = runtime.defineDependency<object>({
        dispose: () => {
          disposed += 1
        },
      })
      let notifyWaiting!: () => void
      const waiting = new Promise<void>(resolve => {
        notifyWaiting = resolve
      })
      let notifyFinalizing!: () => void
      const finalizing = new Promise<void>(resolve => {
        notifyFinalizing = resolve
      })
      let completeFinalization!: () => void
      const finalization = new Promise<void>(resolve => {
        completeFinalization = resolve
      })
      let finalized = 0
      let streamSignal!: AbortSignal

      const stream = await runtime.withOverrides(
        provideFactory(useConnection, () => ({})),
        () =>
          runtime.createDetachedStream(
            async function* (_scope, signal) {
              streamSignal = signal
              const connection = useConnection()
              try {
                yield "ready"
                const wait = abortableDelay(60_000, undefined, { signal })
                notifyWaiting()
                await wait
              } finally {
                notifyFinalizing()
                await finalization
                expect(useConnection()).toBe(connection)
                expect(disposed).toBe(0)
                finalized += 1
              }
            },
            { signal: controller.signal },
          ),
      )
      const reader = stream[Symbol.asyncIterator]()
      expect((await reader.next()).value).toBe("ready")
      const pendingRead = reader.next()
      await waiting
      let reentrantClose: ReturnType<NonNullable<typeof reader.return>> | undefined
      streamSignal.addEventListener(
        "abort",
        () => {
          reentrantClose = reader.return?.()
        },
        { once: true },
      )

      const closing =
        method === "external"
          ? controller.abort()
          : method === "return"
            ? reader.return?.()
            : stream[Symbol.asyncDispose]()
      expect(streamSignal.aborted).toBe(true)
      expect(await reader.next()).toEqual({ done: true, value: undefined })
      await finalizing
      expect(disposed).toBe(0)
      completeFinalization()
      expect(await pendingRead).toEqual({ done: true, value: undefined })
      await closing
      await reentrantClose
      await stream[Symbol.asyncDispose]()
      expect(finalized).toBe(1)
      expect(disposed).toBe(1)
      await runtime.dispose()
      expect(disposed).toBe(1)
    },
  )

  it("delivers an in-flight value and waits for a custom iterator's pending read", async () => {
    const runtime = createRuntime()
    const controller = new AbortController()
    let disposed = 0
    const useConnection = runtime.defineDependency<object>({
      dispose: () => {
        disposed += 1
      },
    })
    let unblockRead!: () => void
    const readGate = new Promise<void>(resolve => {
      unblockRead = resolve
    })
    let notifyReturned!: () => void
    const returned = new Promise<void>(resolve => {
      notifyReturned = resolve
    })
    let reads = 0
    let returns = 0
    const stream = await runtime.withOverrides(
      provideFactory(useConnection, () => ({})),
      () =>
        runtime.createDetachedStream(
          () => {
            const connection = useConnection()
            return {
              [Symbol.asyncIterator]: () => ({
                next: async () => {
                  reads += 1
                  await readGate
                  expect(useConnection()).toBe(connection)
                  expect(disposed).toBe(0)
                  return { done: false as const, value: "last value" }
                },
                return: async () => {
                  returns += 1
                  notifyReturned()
                  return { done: true as const, value: undefined }
                },
              }),
            }
          },
          { signal: controller.signal },
        ),
    )
    const reader = stream[Symbol.asyncIterator]()
    const pendingRead = reader.next()
    controller.abort()
    const closing = reader.return?.()
    await returned
    expect(disposed).toBe(0)
    expect(await reader.next()).toEqual({ done: true, value: undefined })
    unblockRead()
    expect(await pendingRead).toEqual({ done: false, value: "last value" })
    await closing
    await stream[Symbol.asyncDispose]()
    expect(reads).toBe(1)
    expect(returns).toBe(1)
    expect(disposed).toBe(1)
    await runtime.dispose()
  })

  it("waits for a pending read after the source retires its scope in return()", async () => {
    const runtime = createRuntime()
    let disposed = 0
    const useConnection = runtime.defineDependency<object>({
      dispose: () => {
        disposed += 1
      },
    })
    let unblockRead!: () => void
    const readGate = new Promise<void>(resolve => {
      unblockRead = resolve
    })
    let notifyReading!: () => void
    const reading = new Promise<void>(resolve => {
      notifyReading = resolve
    })
    const stream = await runtime.withOverrides(
      provideFactory(useConnection, () => ({})),
      () =>
        runtime.createDetachedStream(scope => {
          const connection = useConnection()
          return {
            [Symbol.asyncIterator]: () => ({
              next: () =>
                runtime.withOverrides([], async () => {
                  notifyReading()
                  await readGate
                  expect(useConnection()).toBe(connection)
                  expect(disposed).toBe(0)
                  return { done: false as const, value: "last value" }
                }),
              return: async () => {
                void scope.retire()
                return { done: true as const, value: undefined }
              },
            }),
          }
        }),
    )
    const reader = stream[Symbol.asyncIterator]()
    const pendingRead = reader.next()
    await reading
    const closing = reader.return?.()
    await delay(ASYNC_CONTEXT_DELAY_MS)

    expect(disposed).toBe(0)
    unblockRead()
    expect(await pendingRead).toEqual({ done: false, value: "last value" })
    expect(await closing).toEqual({ done: true, value: undefined })
    expect(disposed).toBe(1)
    await runtime.dispose()
  })

  it("keeps resources until a non-cooperative generator is unblocked", async () => {
    const runtime = createRuntime()
    let disposed = 0
    const useConnection = runtime.defineDependency<object>({
      dispose: () => {
        disposed += 1
      },
    })
    let unblock!: () => void
    const gate = new Promise<void>(resolve => {
      unblock = resolve
    })
    let notifyWaiting!: () => void
    const waiting = new Promise<void>(resolve => {
      notifyWaiting = resolve
    })
    let finalized = false
    const stream = await runtime.withOverrides(
      provideFactory(useConnection, () => ({})),
      () =>
        runtime.createDetachedStream(async function* () {
          const connection = useConnection()
          try {
            notifyWaiting()
            await gate
            yield "unblocked"
          } finally {
            expect(useConnection()).toBe(connection)
            expect(disposed).toBe(0)
            finalized = true
          }
        }),
    )
    const reader = stream[Symbol.asyncIterator]()
    const pendingRead = reader.next()
    await waiting
    let closed = false
    const closing = reader.return?.().then(() => {
      closed = true
    })
    expect(await reader.next()).toEqual({ done: true, value: undefined })
    expect(closed).toBe(false)
    expect(finalized).toBe(false)
    expect(disposed).toBe(0)
    unblock()
    expect((await pendingRead).value).toBe("unblocked")
    await closing
    expect(finalized).toBe(true)
    expect(disposed).toBe(1)
    await runtime.dispose()
  })

  it.each(["next", "throw"])(
    "cancels the signal when an uncaught %s failure ends the source",
    async method => {
      const runtime = createRuntime()
      let disposed = 0
      const useConnection = runtime.defineDependency<object>({
        dispose: () => {
          disposed += 1
        },
      })
      const failure = new Error("source failed")
      let streamSignal!: AbortSignal
      const stream = await runtime.withOverrides(
        provideFactory(useConnection, () => ({})),
        () =>
          runtime.createDetachedStream(async function* (_scope, signal) {
            streamSignal = signal
            const connection = useConnection()
            try {
              yield "ready"
              throw failure
            } finally {
              expect(useConnection()).toBe(connection)
              expect(disposed).toBe(0)
            }
          }),
      )
      const reader = stream[Symbol.asyncIterator]()
      await reader.next()
      await expect(method === "next" ? reader.next() : reader.throw?.(failure)).rejects.toBe(
        failure,
      )
      expect(streamSignal.aborted).toBe(true)
      expect(disposed).toBe(1)
      expect(await reader.next()).toEqual({ done: true, value: undefined })
      await runtime.dispose()
    },
  )

  it("completes an outstanding read on an uncaught cancellation error", async () => {
    const runtime = createRuntime()
    const controller = new AbortController()
    let notifyWaiting!: () => void
    const waiting = new Promise<void>(resolve => {
      notifyWaiting = resolve
    })
    const stream = runtime.createDetachedStream(
      async function* (_scope, signal) {
        const wait = abortableDelay(60_000, undefined, { signal })
        notifyWaiting()
        await wait
        yield "unreachable"
      },
      { signal: controller.signal },
    )
    const reader = stream[Symbol.asyncIterator]()
    const pendingRead = reader.next()
    await waiting
    controller.abort()
    expect(await pendingRead).toEqual({ done: true, value: undefined })
    expect(await reader.return?.()).toEqual({ done: true, value: undefined })
    await stream[Symbol.asyncDispose]()
    expect(await reader.next()).toEqual({ done: true, value: undefined })
    await runtime.dispose()
  })

  it.each([new Error("request cancelled"), "custom reason", null])(
    "recognizes a custom cancellation reason in both next() and return(): %p",
    async reason => {
      const runtime = createRuntime()
      const controller = new AbortController()
      let disposed = 0
      const useConnection = runtime.defineDependency<object>({
        dispose: () => {
          disposed += 1
        },
      })
      const stream = await runtime.withOverrides(
        provideFactory(useConnection, () => ({})),
        () =>
          runtime.createDetachedStream(
            (_scope, signal) => {
              useConnection()
              return {
                [Symbol.asyncIterator]: () => ({
                  next: () =>
                    new Promise<IteratorResult<never>>((_resolve, reject) => {
                      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
                    }),
                  return: async () => {
                    signal.throwIfAborted()
                    return { done: true as const, value: undefined }
                  },
                }),
              }
            },
            { signal: controller.signal },
          ),
      )
      const reader = stream[Symbol.asyncIterator]()
      const pendingRead = reader.next()
      controller.abort(reason)
      expect(await pendingRead).toEqual({ done: true, value: undefined })
      expect(await reader.return?.()).toEqual({ done: true, value: undefined })
      expect(disposed).toBe(1)
      await runtime.dispose()
    },
  )

  it("recognizes a primitive's AbortError thrown by source.return()", async () => {
    const runtime = createRuntime()
    const stream = runtime.createDetachedStream(async function* (_scope, signal) {
      try {
        yield "ready"
      } finally {
        await abortableDelay(60_000, undefined, { signal })
      }
    })
    const reader = stream[Symbol.asyncIterator]()
    await reader.next()
    expect(await reader.return?.()).toEqual({ done: true, value: undefined })
    await runtime.dispose()
  })

  it("preserves an AbortError when no cancellation was requested", async () => {
    const runtime = createRuntime()
    const failure = new DOMException("source failed", "AbortError")
    const stream = runtime.createDetachedStream(() => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          throw failure
        },
      }),
    }))
    const reader = stream[Symbol.asyncIterator]()
    await expect(reader.next()).rejects.toBe(failure)
    expect(await reader.next()).toEqual({ done: true, value: undefined })
    await runtime.dispose()
  })

  it.each(["read", "finally"])(
    "preserves a real %s error from an outstanding read during cancellation",
    async stage => {
      const runtime = createRuntime()
      const controller = new AbortController()
      const failure = new Error("source failed")
      const stream = runtime.createDetachedStream(
        // oxlint-disable-next-line require-yield -- the source only fails, so it never yields.
        async function* (_scope, signal) {
          try {
            await new Promise<void>(resolve => {
              signal.addEventListener("abort", () => resolve(), { once: true })
            })
            if (stage === "read") throw failure
          } finally {
            // oxlint-disable-next-line no-unsafe-finally -- preserving a source finalization failure is the subject under test.
            if (stage === "finally") throw failure
          }
        },
        { signal: controller.signal },
      )
      const reader = stream[Symbol.asyncIterator]()
      const pendingRead = reader.next()
      controller.abort()
      await expect(pendingRead).rejects.toBe(failure)
      await reader.return?.()
      await runtime.dispose()
    },
  )

  it("reports background source cleanup and disposal failures through explicit close", async () => {
    const runtime = createRuntime()
    const controller = new AbortController()
    const sourceFailure = new Error("source cleanup failed")
    const disposalFailure = new DOMException("disposal failed", "AbortError")
    let disposed = 0
    let notifyDisposed!: () => void
    const disposal = new Promise<void>(resolve => {
      notifyDisposed = resolve
    })
    const useConnection = runtime.defineDependency<object>({
      dispose: () => {
        disposed += 1
        notifyDisposed()
        throw disposalFailure
      },
    })
    const stream = await runtime.withOverrides(
      provideFactory(useConnection, () => ({})),
      () =>
        runtime.createDetachedStream(
          async function* () {
            useConnection()
            try {
              yield "ready"
            } finally {
              // oxlint-disable-next-line no-unsafe-finally -- aggregating source finalization and disposal failures is the subject under test.
              throw sourceFailure
            }
          },
          { signal: controller.signal },
        ),
    )
    const reader = stream[Symbol.asyncIterator]()
    await reader.next()
    controller.abort(disposalFailure)
    await disposal
    const error = await Promise.resolve(stream[Symbol.asyncDispose]()).catch(
      (error: unknown) => error,
    )
    expect(error).toBeInstanceOf(AggregateError)
    expect((error as AggregateError).errors).toEqual([sourceFailure, disposalFailure])
    await expect(reader.return?.()).rejects.toBe(error)
    expect(await reader.next()).toEqual({ done: true, value: undefined })
    expect(disposed).toBe(1)
    await runtime.dispose()
  })
})

describe("detached stream shutdown", () => {
  it("reports a closed context to the reader after its installation closes", async () => {
    const runtime = createRuntime()
    let disposed = 0
    const useConnection = runtime.defineDependency<object>({
      name: "connection",
      dispose: () => {
        disposed += 1
      },
    })
    const installation = runtime.install([])

    const stream = await runtime.withOverrides(
      provideFactory(useConnection, () => ({})),
      () =>
        runtime.createDetachedStream(async function* () {
          while (true) {
            useConnection()
            yield "reading"
          }
        }),
    )
    const reader = stream[Symbol.asyncIterator]()

    expect((await reader.next()).value).toBe("reading")
    await installation.close()
    expect(disposed).toBe(1)
    expect(await reader.next().catch(error => error)).toBeInstanceOf(ScopeClosedError)
    expect(await reader.return?.()).toEqual({ done: true, value: undefined })
    await runtime.dispose()
  })

  it.each(["installation close", "runtime dispose", "runtime dispose without installation"])(
    "aborts the signal of an unread stream on %s before disposing its dependencies",
    async shutdown => {
      const runtime = createRuntime()
      let disposed = 0
      const useConnection = runtime.defineDependency<object>({
        dispose: () => {
          disposed += 1
        },
      })
      const installation =
        shutdown === "runtime dispose without installation" ? undefined : runtime.install([])
      let streamSignal!: AbortSignal
      let disposedOnAbort: number | undefined

      const stream = await runtime.withOverrides(
        provideFactory(useConnection, () => ({})),
        () =>
          runtime.createDetachedStream((_scope, signal) => {
            streamSignal = signal
            signal.addEventListener("abort", () => {
              disposedOnAbort = disposed
            })
            useConnection()
            return (async function* () {
              yield "unreachable"
            })()
          }),
      )

      // Closing the scope that created the stream does not cancel it.
      expect(streamSignal.aborted).toBe(false)
      await (shutdown === "installation close" ? installation?.close() : runtime.dispose())

      expect(disposedOnAbort).toBe(0)
      expect(streamSignal.reason).toBeInstanceOf(ScopeClosedError)
      expect(disposed).toBe(1)
      await expect(stream.next()).rejects.toBe(streamSignal.reason)
      expect(await stream.next()).toEqual({ done: true, value: undefined })
      await runtime.dispose()
    },
  )

  it("does not wait for a source that ignores the signal on shutdown", async () => {
    const runtime = createRuntime()
    let disposed = 0
    const useConnection = runtime.defineDependency<object>({
      dispose: () => {
        disposed += 1
      },
    })
    const installation = runtime.install([])
    let notifyReading!: () => void
    const reading = new Promise<void>(resolve => {
      notifyReading = resolve
    })
    let returns = 0
    let reentrantClose: Promise<IteratorResult<never>> | undefined

    const stream = await runtime.withOverrides(
      provideFactory(useConnection, () => ({})),
      () =>
        runtime.createDetachedStream((_scope, signal) => {
          useConnection()
          signal.addEventListener("abort", () => {
            reentrantClose = stream.return()
          })
          return {
            [Symbol.asyncIterator]: () => ({
              next: () => {
                notifyReading()
                return new Promise<IteratorResult<never>>(() => {})
              },
              return: async () => {
                returns += 1
                return { done: true as const, value: undefined }
              },
            }),
          }
        }),
    )
    void stream.next()
    await reading
    await installation.close()

    expect(disposed).toBe(1)
    expect(await reentrantClose).toEqual({ done: true, value: undefined })
    expect(returns).toBe(0)
    await runtime.dispose()
  })

  it("shuts down a stream entered by another stream's abort listener", async () => {
    const runtime = createRuntime()
    const installation = runtime.install([])
    let otherRead: Promise<unknown> | undefined
    let otherClose: Promise<unknown> | undefined
    // Opened first, so the closing installation notifies it before `other`.
    const first = runtime.createDetachedStream((_scope, signal) => {
      signal.addEventListener("abort", () => {
        otherRead = other.next()
        otherClose = other.return()
      })
      return (async function* () {
        yield "unreachable"
      })()
    })
    let otherSignal!: AbortSignal
    let otherReads = 0
    let otherReturns = 0
    const other = runtime.createDetachedStream((_scope, signal) => {
      otherSignal = signal
      return {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            otherReads += 1
            return { done: false as const, value: "other" }
          },
          return: async () => {
            otherReturns += 1
            return { done: true as const, value: undefined }
          },
        }),
      }
    })

    await installation.close()

    await expect(otherRead).rejects.toBe(otherSignal.reason)
    expect(otherSignal.reason).toBeInstanceOf(ScopeClosedError)
    expect(await otherClose).toEqual({ done: true, value: undefined })
    expect(otherReads).toBe(0)
    expect(otherReturns).toBe(0)
    await first.return()
    await runtime.dispose()
  })

  it("reports a shutdown to a pending read when an abort listener calls stream.return()", async () => {
    const runtime = createRuntime()
    const installation = runtime.install([])
    let notifyReading!: () => void
    const reading = new Promise<void>(resolve => {
      notifyReading = resolve
    })
    let streamSignal!: AbortSignal
    let closing: Promise<IteratorResult<never>> | undefined

    const stream = runtime.createDetachedStream((_scope, signal) => {
      streamSignal = signal
      signal.addEventListener("abort", () => {
        closing = stream.return()
      })
      return {
        [Symbol.asyncIterator]: () => ({
          next: () =>
            new Promise<IteratorResult<never>>((_resolve, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true })
              notifyReading()
            }),
        }),
      }
    })
    const pendingRead = stream.next()
    await reading
    await installation.close()

    await expect(pendingRead).rejects.toBe(streamSignal.reason)
    expect(streamSignal.reason).toBeInstanceOf(ScopeClosedError)
    expect(await closing).toEqual({ done: true, value: undefined })
    expect(await stream.next()).toEqual({ done: true, value: undefined })
    await runtime.dispose()
  })

  it.each(["without", "with"])(
    "reports a shutdown with a teardown failure to a pending read %s return() from an abort listener",
    async reentry => {
      const runtime = createRuntime()
      const failure = new Error("disposal failed")
      const useConnection = runtime.defineDependency<object>({
        dispose: () => {
          throw failure
        },
      })
      const installation = runtime.install([])
      let notifyReading!: () => void
      const reading = new Promise<void>(resolve => {
        notifyReading = resolve
      })
      let streamSignal!: AbortSignal
      let closing: Promise<unknown> | undefined

      const stream = await runtime.withOverrides(
        provideFactory(useConnection, () => ({})),
        () =>
          runtime.createDetachedStream((_scope, signal) => {
            streamSignal = signal
            useConnection()
            if (reentry === "with") {
              signal.addEventListener("abort", () => {
                closing = stream.return().catch((error: unknown) => error)
              })
            }
            return {
              [Symbol.asyncIterator]: () => ({
                next: () =>
                  new Promise<IteratorResult<never>>((_resolve, reject) => {
                    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
                    notifyReading()
                  }),
              }),
            }
          }),
      )
      const pendingRead = stream.next().catch((error: unknown) => error)
      await reading
      await installation.close().catch(() => {})

      const error = await pendingRead
      expect(error).toBeInstanceOf(AggregateError)
      expect((error as AggregateError).errors).toEqual([streamSignal.reason, failure])
      expect(await closing).toBe(reentry === "with" ? failure : undefined)
      await runtime.dispose()
    },
  )

  it("reports a shutdown to a concurrent read after another read fails on its own", async () => {
    const runtime = createRuntime()
    const installation = runtime.install([])
    const failure = new Error("read failed")
    let streamSignal!: AbortSignal
    let reads = 0

    const stream = runtime.createDetachedStream((_scope, signal) => {
      streamSignal = signal
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            reads += 1
            const failing = reads === 1
            return new Promise<IteratorResult<never>>((resolve, reject) => {
              signal.addEventListener(
                "abort",
                () => (failing ? reject(failure) : resolve({ done: true, value: undefined })),
                { once: true },
              )
            })
          },
        }),
      }
    })
    const failingRead = stream.next().catch((error: unknown) => error)
    const endingRead = stream.next().catch((error: unknown) => error)
    await installation.close()

    expect(await failingRead).toBe(failure)
    expect(await endingRead).toBe(streamSignal.reason)
    await runtime.dispose()
  })

  it("does not report a pending read's child scope as leaked during shutdown", async () => {
    const runtime = createRuntime()
    let releaseDisposal!: () => void
    const disposal = new Promise<void>(resolve => {
      releaseDisposal = resolve
    })
    const useSlowResource = runtime.defineDependency<object>({ dispose: () => disposal })
    const installation = runtime.install([])
    // Created first, so the installation is still disposing its resource while
    // the stream is read.
    runtime.createScope(provide(useSlowResource, {}, { dispose: true }))
    let unblockRead!: () => void
    const readGate = new Promise<void>(resolve => {
      unblockRead = resolve
    })
    let notifyReading!: () => void
    const reading = new Promise<void>(resolve => {
      notifyReading = resolve
    })
    let streamSignal!: AbortSignal
    const stream = runtime.createDetachedStream((_scope, signal) => {
      streamSignal = signal
      return {
        [Symbol.asyncIterator]: () => ({
          next: () =>
            runtime.withOverrides([], async () => {
              notifyReading()
              await readGate
              return { done: false as const, value: "late value" }
            }),
        }),
      }
    })
    const pendingRead = stream.next()
    await reading
    const closing = installation.close()

    await expect(stream.next()).rejects.toBe(streamSignal.reason)
    releaseDisposal()
    unblockRead()
    await closing
    expect(await pendingRead).toEqual({ done: false, value: "late value" })
    await runtime.dispose()
  })

  it("closes the base scope when removing the external abort listener fails", async () => {
    const runtime = createRuntime()
    let disposed = 0
    const useConnection = runtime.defineDependency<object>({
      dispose: () => {
        disposed += 1
      },
    })
    const installation = runtime.install([])
    const failure = new Error("cannot remove listener")
    const externalSignal = new AbortController().signal
    externalSignal.removeEventListener = () => {
      throw failure
    }
    let streamSignal!: AbortSignal

    const stream = await runtime.withOverrides(
      provideFactory(useConnection, () => ({})),
      () =>
        runtime.createDetachedStream(
          (_scope, signal) => {
            streamSignal = signal
            useConnection()
            return (async function* () {
              yield "unreachable"
            })()
          },
          { signal: externalSignal },
        ),
    )

    const error = await installation.close().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(AggregateError)
    expect((error as AggregateError).errors).toEqual([failure])
    expect(streamSignal.aborted).toBe(true)
    expect(disposed).toBe(1)
    await expect(stream.next()).rejects.toBe(streamSignal.reason)
    await runtime.dispose()
  })

  it("reports a shutdown during opening to the first read", async () => {
    const runtime = createRuntime()
    let disposed = 0
    const useConnection = runtime.defineDependency<object>({
      dispose: () => {
        disposed += 1
      },
    })
    const installation = runtime.install([])
    let closing!: Promise<void>
    let streamSignal!: AbortSignal

    const stream = await runtime.withOverrides(
      provideFactory(useConnection, () => ({})),
      () =>
        runtime.createDetachedStream((_scope, signal) => {
          streamSignal = signal
          useConnection()
          closing = installation.close()
          expect(signal.aborted).toBe(true)
          return (async function* () {
            yield "unreachable"
          })()
        }),
    )
    await closing

    expect(disposed).toBe(1)
    await expect(stream.next()).rejects.toBe(streamSignal.reason)
    expect(await stream.return()).toEqual({ done: true, value: undefined })
    await runtime.dispose()
  })

  it("prefers shutdown over external cancellation during open()", async () => {
    const runtime = createRuntime()
    const installation = runtime.install([])
    const controller = new AbortController()
    // Opened first, so the closing installation notifies it before the stream
    // that is still opening.
    const first = runtime.createDetachedStream((_scope, signal) => {
      signal.addEventListener("abort", () => controller.abort())
      return (async function* () {
        yield "unreachable"
      })()
    })
    let closing!: Promise<void>
    let streamSignal!: AbortSignal

    const stream = runtime.createDetachedStream(
      (_scope, signal) => {
        streamSignal = signal
        closing = installation.close()
        return (async function* () {
          yield "unreachable"
        })()
      },
      { signal: controller.signal },
    )
    await closing

    expect(streamSignal.reason).toBeInstanceOf(ScopeClosedError)
    await expect(stream.next()).rejects.toBe(streamSignal.reason)
    await first.return()
    await runtime.dispose()
  })
})

describe("owned value lifecycle", () => {
  it("does not dispose borrowed values or borrowed parent values", async () => {
    const runtime = createRuntime()
    let createdDisposals = 0
    const useOwnedValue = runtime.defineDependency(() => ({}), {
      name: "owned-value",
      dispose: () => {
        createdDisposals += 1
      },
    })
    const borrowed = {}
    const parent = runtime.createScope([provide(useOwnedValue, borrowed)])
    const child = parent.createScope()

    expect(child.resolve(useOwnedValue)).toBe(borrowed)
    await child.close()
    await parent.close()
    await runtime.dispose()
    expect(createdDisposals).toBe(0)
  })

  it("disposes a child-owned value exactly once", async () => {
    const runtime = createRuntime()
    const useScopeOwner = runtime.defineDependency<object>()
    let disposed = 0
    const useOwnedValue = runtime.defineDependency(() => ({ owner: useScopeOwner() }), {
      name: "owned-value",
      dispose: () => {
        disposed += 1
      },
    })
    const child = runtime.createScope([provide(useScopeOwner, {})])
    child.resolve(useOwnedValue)

    const close1 = child.close()
    const close2 = child.close()
    expect(close1).toBe(close2)
    await close1
    expect(disposed).toBe(1)
    await runtime.dispose()
  })

  it("prefers asynchronous standard cleanup for factory-owned values", async () => {
    const runtime = createRuntime()
    const disposals: string[] = []
    const useResource = runtime.defineDependency(
      () => ({
        async [Symbol.asyncDispose]() {
          await delay(ASYNC_CONTEXT_DELAY_MS)
          disposals.push("async")
        },
        [Symbol.dispose]() {
          disposals.push("sync")
        },
      }),
      { name: "resource", dispose: true },
    )

    runtime.resolve(useResource)
    await runtime.dispose()
    expect(disposals).toEqual(["async"])
  })

  it("falls back to synchronous standard cleanup for provideFactory", async () => {
    const runtime = createRuntime()
    const disposals: string[] = []
    const useResource = runtime.defineDependency<Disposable>({
      name: "resource",
      dispose: true,
    })
    const scope = runtime.createScope(
      provideFactory(useResource, () => ({
        [Symbol.dispose]() {
          disposals.push("sync")
        },
      })),
    )

    scope.resolve(useResource)
    await scope.close()
    expect(disposals).toEqual(["sync"])
    await runtime.dispose()
  })

  it("captures standard cleanup for handed-over values and borrows plain values", async () => {
    const runtime = createRuntime()
    const disposals: string[] = []
    const useResource = runtime.defineDependency<AsyncDisposable>({
      name: "resource",
      dispose: true,
    })
    const owned = {
      async [Symbol.asyncDispose]() {
        disposals.push("captured")
      },
    }
    const borrowed = {
      async [Symbol.asyncDispose]() {
        disposals.push("borrowed")
      },
    }
    const ownedScope = runtime.createScope(provide(useResource, owned, { dispose: true }))
    const borrowedScope = runtime.createScope(provide(useResource, borrowed))

    owned[Symbol.asyncDispose] = async () => {
      disposals.push("replacement")
    }
    await ownedScope.close()
    await borrowedScope.close()
    expect(disposals).toEqual(["captured"])
    await runtime.dispose()
  })

  it("rejects standard cleanup when an owned value has no disposal method", async () => {
    const runtime = createRuntime()
    const useResource = runtime.defineDependency(() => ({}), {
      name: "resource",
      dispose: true,
    })

    expect(() => runtime.resolve(useResource)).toThrow(
      'Dependency "resource" configured dispose: true, but its owned value ' +
        "implements neither Symbol.asyncDispose nor Symbol.dispose.",
    )
    await runtime.dispose()
  })

  it("disposes unread owned values but not unread borrowed values", async () => {
    const runtime = createRuntime()
    const useOwned = runtime.defineDependency<object>({ name: "owned" })
    const useBorrowed = runtime.defineDependency<object>({ name: "borrowed" })
    let ownedDisposals = 0
    const borrowedDisposals = 0
    const scope = runtime.createScope([
      provide(
        useOwned,
        {},
        {
          dispose: () => {
            ownedDisposals += 1
          },
        },
      ),
      provide(useBorrowed, {}),
    ])

    await scope.close()
    expect(ownedDisposals).toBe(1)
    expect(borrowedDisposals).toBe(0)
    await runtime.dispose()
  })

  it("can transfer an existing value with the configured disposer", async () => {
    const runtime = createRuntime()
    const disposed: object[] = []
    const useOwnedValue = runtime.defineDependency(() => ({}), {
      name: "owned-value",
      dispose: value => {
        disposed.push(value)
      },
    })
    const value = {}
    const scope = runtime.createScope([provide(useOwnedValue, value, { dispose: true })])

    await scope.close()
    expect(disposed).toEqual([value])
    await runtime.dispose()
  })

  it("uses the configured disposer for a provideFactory value", async () => {
    const runtime = createRuntime()
    const disposed: object[] = []
    const useOwnedValue = runtime.defineDependency(() => ({}), {
      name: "owned-value",
      dispose: value => {
        disposed.push(value)
      },
    })
    const value = {}
    const scope = runtime.createScope([provideFactory(useOwnedValue, () => value)])

    expect(scope.resolve(useOwnedValue)).toBe(value)
    expect(disposed).toEqual([])
    await scope.close()
    expect(disposed).toEqual([value])
    await scope.close()
    expect(disposed).toEqual([value])
    await runtime.dispose()
  })

  it("applies cleanup configured without a built-in factory only to owned values", async () => {
    const runtime = createRuntime()
    const disposed: object[] = []
    const useExternal = runtime.defineDependency<object>({
      name: "external",
      dispose: value => {
        disposed.push(value)
      },
    })
    const borrowed = {}
    const borrowedScope = runtime.createScope([provide(useExternal, borrowed)])

    expect(borrowedScope.resolve(useExternal)).toBe(borrowed)
    await borrowedScope.close()
    expect(disposed).toEqual([])

    const owned = {}
    const ownedScope = runtime.createScope([provide(useExternal, owned, { dispose: true })])
    await ownedScope.close()
    expect(disposed).toEqual([owned])

    const created = {}
    const installation = runtime.install([provideFactory(useExternal, () => created)])
    expect(runtime.resolve(useExternal)).toBe(created)
    await installation.close()
    expect(disposed).toEqual([owned, created])
    expect(() => runtime.resolve(useExternal)).toThrow(MissingProviderError)

    await runtime.dispose()
  })

  it("does not clean up a failed external factory", async () => {
    const runtime = createRuntime()
    const failure = new Error("factory failed")
    let factoryCalls = 0
    let disposeCalls = 0
    const useExternal = runtime.defineDependency<object>({
      name: "external",
      dispose: () => {
        disposeCalls += 1
      },
    })
    const scope = runtime.createScope([
      provideFactory(useExternal, () => {
        factoryCalls += 1
        throw failure
      }),
    ])

    expect(() => scope.resolve(useExternal)).toThrow(FactoryError)
    expect(() => scope.resolve(useExternal)).toThrow(FactoryError)
    expect(factoryCalls).toBe(2)
    await scope.close()
    expect(disposeCalls).toBe(0)
    await runtime.dispose()
  })

  it("disposes consumers before dependencies and awaits async disposers", async () => {
    const runtime = createRuntime()
    const order: string[] = []
    const useDependency = runtime.defineDependency(() => ({}), {
      name: "dependency",
      dispose: async () => {
        await delay(ASYNC_CONTEXT_DELAY_MS)
        order.push("dependency")
      },
    })
    const useConsumer = runtime.defineDependency(() => ({ dependency: useDependency() }), {
      name: "consumer",
      dispose: () => {
        order.push("consumer")
      },
    })
    runtime.resolve(useConsumer)

    await runtime.dispose()
    expect(order).toEqual(["consumer", "dependency"])
  })

  it("aggregates disposer failures after running every finalizer", async () => {
    const runtime = createRuntime()
    const order: string[] = []
    const useDependency = runtime.defineDependency(() => ({}), {
      name: "dependency",
      dispose: () => {
        order.push("dependency")
        throw new Error("dependency failed")
      },
    })
    const useConsumer = runtime.defineDependency(() => ({ dependency: useDependency() }), {
      name: "consumer",
      dispose: () => {
        order.push("consumer")
        throw new Error("consumer failed")
      },
    })
    runtime.resolve(useConsumer)

    const error = await runtime.dispose().then(
      () => undefined,
      reason => reason as AggregateError,
    )
    expect(error).toBeInstanceOf(AggregateError)
    expect(error?.errors).toHaveLength(2)
    expect(order).toEqual(["consumer", "dependency"])
    expect(() => runtime.resolve(useDependency)).toThrow(ScopeClosedError)
  })

  it("rejects dependency reads and scope management during teardown", async () => {
    const runtime = createRuntime()
    const closedInstallation = runtime.install([])
    await closedInstallation.close()
    const installation = runtime.install([])
    const useOwner = runtime.defineDependency<object>({ name: "owner" })
    const useContext = runtime.defineDependency(() => "root", {
      name: "context",
    })
    const child = runtime.createScope([provide(useOwner, {}), provide(useContext, "child")])
    const operations: readonly [string, () => void | Promise<void>][] = [
      [
        "Dependency read",
        () => {
          useContext()
        },
      ],
      ["Runtime.install", () => runtime.install([])],
      [
        "Runtime.createScope",
        () => {
          runtime.createScope()
        },
      ],
      ["Runtime.withOverrides", () => runtime.withOverrides([], () => {})],
      ["Runtime.runDetached", () => runtime.runDetached(() => {})],
      [
        "Runtime.createDetachedStream",
        () => {
          runtime.createDetachedStream(async function* () {})
        },
      ],
      ["OverrideRunner.run", () => runtime.createOverrideRunner(() => []).run(() => {})],
      ["ValueOverride", () => runtime.createValueOverride(useContext)("value", () => {})],
      ["Runtime.dispose", () => runtime.dispose()],
      ["Installation.close", () => installation.close()],
      ["Installation.close (closed)", () => closedInstallation.close()],
      [
        "Scope.createScope",
        () => {
          child.createScope()
        },
      ],
      ["Scope.run", () => child.run(() => {})],
      ["Scope.withOverrides", () => child.withOverrides([], () => {})],
      ["Scope.retire", () => child.retire()],
      ["Scope.close", () => child.close()],
    ]
    const ownedValues = operations.map(([name, operation]) =>
      runtime.defineDependency(() => ({ owner: useOwner() }), {
        name,
        dispose: operation,
      }),
    )
    for (const useOwnedValue of ownedValues) {
      child.resolve(useOwnedValue)
    }

    const error = await child.close().then(
      () => undefined,
      reason => reason as AggregateError,
    )
    expect(error).toBeInstanceOf(AggregateError)
    expect(error?.errors).toHaveLength(operations.length)
    for (const failure of error?.errors ?? []) {
      expect(failure).toBeInstanceOf(DisposerContextError)
    }
    await installation.close()
    await runtime.dispose()
  })

  it("allows installation lifecycle in an independent runtime during teardown", async () => {
    const closingRuntime = createRuntime()
    const independentRuntime = createRuntime()
    const useOwnedValue = closingRuntime.defineDependency(() => ({}), {
      dispose: () => independentRuntime.install([]).close(),
    })
    closingRuntime.resolve(useOwnedValue)

    await closingRuntime.dispose()
    const replacement = independentRuntime.install([])
    await replacement.close()
    await independentRuntime.dispose()
  })

  it("retains the teardown restriction in async work started by a disposer", async () => {
    const runtime = createRuntime()
    const useOwner = runtime.defineDependency<object>({ name: "owner" })
    const useContext = runtime.defineDependency(() => "root", {
      name: "context",
    })
    let detachedRead: Promise<string> | undefined
    const useOwnedValue = runtime.defineDependency(() => ({ owner: useOwner() }), {
      name: "owned-value",
      dispose: () => {
        detachedRead = delay(ASYNC_CONTEXT_DELAY_MS).then(() => useContext())
      },
    })
    const child = runtime.createScope([provide(useOwner, {})])
    child.resolve(useOwnedValue)

    await child.close()
    await expect(detachedRead).rejects.toBeInstanceOf(DisposerContextError)
    await runtime.dispose()
  })

  it("releases child membership even when its disposer fails", async () => {
    const runtime = createRuntime()
    const useScopeOwner = runtime.defineDependency<object>()
    const useBad = runtime.defineDependency(() => ({ owner: useScopeOwner() }), {
      name: "bad",
      dispose: () => {
        throw new Error("bad dispose")
      },
    })
    const parent = runtime.createScope()
    const child = parent.createScope([provide(useScopeOwner, {})])
    child.resolve(useBad)

    await child.close().catch(() => {})
    await parent.retire()
    await runtime.dispose()
  })
})

describe("retire and close", () => {
  it("delegates asynchronous disposal to close", async () => {
    const runtime = createRuntime()
    const scope = runtime.createScope()

    await scope[Symbol.asyncDispose]()
    expect(() => scope.run(() => {})).toThrow(ScopeClosedError)
    await runtime.dispose()
  })

  it("retire waits for live children while they can inherit from the parent", async () => {
    const runtime = createRuntime()
    const useValue = runtime.defineDependency<string>({ name: "value" })
    const parent = runtime.createScope([provide(useValue, "parent")])
    const child = parent.createScope()
    const retirement = parent.retire()
    let settled = false
    void retirement.then(() => {
      settled = true
    })

    await Promise.resolve()
    expect(settled).toBe(false)
    expect(() => parent.resolve(useValue)).toThrow(ScopeClosedError)
    expect(child.resolve(useValue)).toBe("parent")
    expect(() => parent.createScope()).toThrow(ScopeClosedError)

    await child.close()
    await retirement
    expect(settled).toBe(true)
    await runtime.dispose()
  })

  it("force-close tears down the entire subtree and continues after child errors", async () => {
    const runtime = createRuntime()
    const useScopeOwner = runtime.defineDependency<object>()
    const closed: string[] = []
    const useBad = runtime.defineDependency(() => ({ owner: useScopeOwner() }), {
      name: "bad",
      dispose: () => {
        closed.push("bad")
        throw new Error("bad")
      },
    })
    const useGood = runtime.defineDependency(() => ({ owner: useScopeOwner() }), {
      name: "good",
      dispose: () => {
        closed.push("good")
      },
    })
    const parent = runtime.createScope()
    const badChild = parent.createScope([provide(useScopeOwner, {})])
    const goodChild = parent.createScope()
    const grandchild = goodChild.createScope([provide(useScopeOwner, {})])
    badChild.resolve(useBad)
    grandchild.resolve(useGood)

    await expect(parent.close()).rejects.toBeInstanceOf(AggregateError)
    expect(closed).toEqual(["bad", "good"])
    expect(() => badChild.resolve(useBad)).toThrow(ScopeClosedError)
    expect(() => goodChild.createScope()).toThrow(ScopeClosedError)
    await runtime.dispose()
  })

  it("reports the closing owner when an active child reads its cached value", async () => {
    const runtime = createRuntime()
    const useDb = runtime.defineDependency<object>({ name: "db" })
    const useBlocker = runtime.defineDependency<object>()
    let releaseCleanup!: () => void
    const cleanup = new Promise<void>(resolve => {
      releaseCleanup = resolve
    })
    const owner = runtime.createScope(provideFactory(useDb, () => ({})))
    owner.createScope(provide(useBlocker, {}, { dispose: () => cleanup }))
    const reader = owner.createScope()
    reader.resolve(useDb)

    const closing = owner.close()
    try {
      expect(reader.run(() => "active")).toBe("active")
      let ownerError: unknown
      let readerError: unknown
      try {
        owner.resolve(useDb)
      } catch (error) {
        ownerError = error
      }
      try {
        reader.resolve(useDb)
      } catch (error) {
        readerError = error
      }
      expect(readerError).toBeInstanceOf(ScopeClosedError)
      expect(readerError).toMatchObject({
        targetName: "db",
        scopeName: (ownerError as ScopeClosedError).scopeName,
        scopeId: (ownerError as ScopeClosedError).scopeId,
        state: "closing",
        message: (ownerError as ScopeClosedError).message,
      })
    } finally {
      releaseCleanup()
      await closing
      await runtime.dispose()
    }
  })

  describe("factories in a child still active while its ancestor closes", () => {
    /** Starts closing a scope that provides `config` and keeps its other child `reader` active. */
    function startClosing() {
      const runtime = createRuntime()
      const useConfig = runtime.defineDependency<string>({ name: "config" })
      const useBlocker = runtime.defineDependency<object>()
      const cleanup = Promise.withResolvers<void>()
      const events: string[] = []
      const owner = runtime.createScope(provide(useConfig, "owner"))
      // Children close in creation order, so this one holds back the reader.
      owner.createScope(provide(useBlocker, {}, { dispose: () => cleanup.promise }))
      const reader = owner.createScope()
      const closing = owner.close()
      return {
        runtime,
        useConfig,
        events,
        reader,
        openResource: () => {
          events.push("opened")
          return {}
        },
        dispose: () => {
          events.push("closed")
        },
        finish: async () => {
          cleanup.resolve()
          await closing
          await runtime.dispose()
        },
      }
    }

    it("rejects a factory that reads a value of the closing ancestor", async () => {
      const { runtime, useConfig, events, reader, openResource, dispose, finish } = startClosing()
      const useResource = runtime.defineDependency(
        () => {
          useConfig()
          return openResource()
        },
        { dispose },
      )

      expect(() => reader.resolve(useResource)).toThrow(ScopeClosedError)
      await finish()
      expect(events).toEqual([])
    })

    it("rejects a factory that reads such a value through a memo", async () => {
      const { runtime, useConfig, events, reader, openResource, dispose, finish } = startClosing()
      const readConfig = memoize(() => useConfig())
      const useResource = runtime.defineDependency(
        () => {
          readConfig()
          return openResource()
        },
        { dispose },
      )
      // Leaves a cached result, which the factory then reuses.
      expect(reader.run(() => readConfig())).toBe("owner")

      expect(() => reader.resolve(useResource)).toThrow(ScopeClosedError)
      await finish()
      expect(events).toEqual([])
    })

    it("cleans up the value of a factory that handles the rejection", async () => {
      const { runtime, useConfig, events, reader, openResource, dispose, finish } = startClosing()
      const useResource = runtime.defineDependency(
        () => {
          try {
            useConfig()
          } catch (error) {
            expect(error).toBeInstanceOf(ScopeClosedError)
          }
          return openResource()
        },
        { dispose },
      )

      reader.resolve(useResource)
      await finish()
      expect(events).toEqual(["opened", "closed"])
    })

    it("cleans up a value built without the closing ancestor", async () => {
      const { runtime, events, reader, openResource, dispose, finish } = startClosing()
      const useResource = runtime.defineDependency(openResource, { dispose })

      reader.resolve(useResource)
      await finish()
      expect(events).toEqual(["opened", "closed"])
    })
  })

  it("returns one lifecycle promise and escalates retire to force close", async () => {
    const runtime = createRuntime()
    const parent = runtime.createScope()
    const child = parent.createScope()

    const retirement = parent.retire()
    expect(parent.retire()).toBe(retirement)
    expect(parent.close()).toBe(retirement)
    expect(parent.close()).toBe(retirement)
    await retirement
    expect(() => child.createScope()).toThrow(ScopeClosedError)
    await runtime.dispose()
  })
})

describe("withOverrides cleanup", () => {
  it("supports scoped withOverrides relative to an existing scope", async () => {
    const runtime = createRuntime()
    const useValue = runtime.defineDependency(() => "root", {
      name: "value",
    })
    const parent = runtime.createScope([provide(useValue, "parent")])

    const value = await parent.withOverrides([], scope => {
      expect(useValue()).toBe("parent")
      return scope.resolve(useValue)
    })
    expect(value).toBe("parent")

    await parent.close()
    await runtime.dispose()
  })

  it("awaits an awaitable callback result before closing the scope", async () => {
    const runtime = createRuntime()
    const useUrl = runtime.defineDependency(() => "root", { name: "url" })
    const events: string[] = []
    const useQueryBuilder = runtime.defineDependency(
      () => createQueryBuilder(useUrl(), () => events.push("query")),
      {
        name: "query-builder",
        dispose: () => {
          events.push("dispose")
        },
      },
    )

    // The callback result is awaited like any other promise, so returning the
    // builder itself runs the query instead of handing the builder back, and
    // the scope closes only after that query settles.
    const rows = await runtime.withOverrides([provide(useUrl, "scoped")], () => useQueryBuilder())
    expect(rows).toEqual(["rows from scoped"])
    expect(events).toEqual(["query", "dispose"])

    // Wrapping the builder avoids the await, but the caller receives a value
    // whose scope has already closed.
    events.length = 0
    const wrapped = await runtime.withOverrides([provide(useUrl, "scoped")], () => ({
      builder: useQueryBuilder(),
    }))
    expect(wrapped.builder.url).toBe("scoped")
    expect(events).toEqual(["dispose"])

    // A manually managed scope keeps the value alive and never awaits it.
    events.length = 0
    const scope = runtime.createScope([provide(useUrl, "manual")])
    const direct = scope.run(() => useQueryBuilder())
    expect(direct.url).toBe("manual")
    expect(events).toEqual([])

    await scope.close()
    await runtime.dispose()
  })

  it("always closes its scope after success or callback failure", async () => {
    const runtime = createRuntime()
    const useScopeOwner = runtime.defineDependency<object>()
    const useOwnedValue = runtime.defineDependency(() => ({ owner: useScopeOwner() }), {
      name: "owned-value",
    })
    let successfulScope: Scope | undefined
    const result = await runtime.withOverrides([provide(useScopeOwner, {})], scope => {
      successfulScope = scope
      scope.resolve(useOwnedValue)
      return CALLBACK_RESULT
    })
    expect(result).toBe(CALLBACK_RESULT)
    expect(() => successfulScope?.resolve(useOwnedValue)).toThrow(ScopeClosedError)

    const callbackError = new Error("callback")
    let failingScope: Scope | undefined
    await expect(
      runtime.withOverrides([], scope => {
        failingScope = scope
        throw callbackError
      }),
    ).rejects.toBe(callbackError)
    expect(() => failingScope?.createScope()).toThrow(ScopeClosedError)
    await runtime.dispose()
  })

  it("reports and force-closes leaked children instead of hanging", async () => {
    const runtime = createRuntime()
    const useScopeOwner = runtime.defineDependency<object>()
    let disposed = 0
    const useOwnedValue = runtime.defineDependency(() => ({ owner: useScopeOwner() }), {
      name: "owned-value",
      dispose: () => {
        disposed += 1
      },
    })
    let leaked: Scope | undefined

    const error = await runtime
      .withOverrides([], scope => {
        leaked = scope.createScope([provide(useScopeOwner, {})])
        leaked.resolve(useOwnedValue)
        return "done"
      })
      .then(
        () => undefined,
        reason => reason,
      )

    expect(error).toBeInstanceOf(LeakedChildScopeError)
    expect((error as LeakedChildScopeError).leakedChildCount).toBe(1)
    expect(disposed).toBe(1)
    expect(() => leaked?.createScope()).toThrow(ScopeClosedError)
    await runtime.dispose()
  })

  it("preserves callback, leak, and cleanup errors together", async () => {
    const runtime = createRuntime()
    const useScopeOwner = runtime.defineDependency<object>()
    const useBad = runtime.defineDependency(() => ({ owner: useScopeOwner() }), {
      name: "bad",
      dispose: () => {
        throw new Error("cleanup")
      },
    })
    const callbackError = new Error("callback")

    const error = await runtime
      .withOverrides([], scope => {
        const leaked = scope.createScope([provide(useScopeOwner, {})])
        leaked.resolve(useBad)
        throw callbackError
      })
      .then(
        () => undefined,
        reason => reason as AggregateError,
      )

    expect(error).toBeInstanceOf(AggregateError)
    expect(error?.errors).toHaveLength(3)
    expect(error?.errors).toContain(callbackError)
    expect(error?.errors.some(item => item instanceof LeakedChildScopeError)).toBe(true)
    expect(error?.errors.some(item => item instanceof Error && item.message === "cleanup")).toBe(
      true,
    )
    await runtime.dispose()
  })
})
