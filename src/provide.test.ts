import { describe, expect, it } from "bun:test"

import { OwnedProvisionReuseError } from "./errors"
import {
  claimOwnedProvisions,
  collectProvisions,
  provide,
  type Provision,
  provisionListOf,
} from "./provide"
import { createRuntime } from "./runtime"
import { asValue } from "./value"

it("rejects dispose: true when the dependency has no disposer", async () => {
  const runtime = createRuntime()
  const useValue = runtime.defineDependency<object>({ name: "value" })

  expect(() => provide(useValue, {}, { dispose: true })).toThrow(
    'Dependency "value" has no cleanup configuration to reuse.',
  )
  await runtime.dispose()
})

it("rejects an asValue marker passed as a plain value", async () => {
  const runtime = createRuntime()
  const useToken = runtime.defineDependency<Promise<string>>({ name: "token" })

  expect(() =>
    // @ts-expect-error A marker is not a value.
    provide(useToken, asValue(Promise.resolve("value"))),
  ).toThrow(TypeError)
  await runtime.dispose()
})

it("reads each element of a provision list once", async () => {
  const runtime = createRuntime()
  const useOwned = runtime.defineDependency<object>({ name: "owned" })
  const useBorrowed = runtime.defineDependency<object>({ name: "borrowed" })
  const owned = provide(useOwned, {}, { dispose: () => {} })
  const borrowed = provide(useBorrowed, {})
  let reads = 0
  const input: Provision[] = []
  Object.defineProperty(input, 0, {
    enumerable: true,
    get: () => (reads++ === 0 ? owned : borrowed),
  })

  const list = provisionListOf(input)

  expect(list[0]).toBe(owned)
  expect(list[0]).toBe(owned)
  expect(reads).toBe(1)
  await runtime.dispose()
})

describe("claimOwnedProvisions", () => {
  it("rejects a claim of the same provision made during preparation", async () => {
    const runtime = createRuntime()
    const useValue = runtime.defineDependency<object>({ name: "value" })
    const owned = provide(useValue, {}, { dispose: () => {} })

    expect(() =>
      claimOwnedProvisions([owned], () => claimOwnedProvisions([owned], () => {})),
    ).toThrow(OwnedProvisionReuseError)
    await runtime.dispose()
  })

  it("keeps provisions claimable when preparation fails", async () => {
    const runtime = createRuntime()
    const useValue = runtime.defineDependency<object>({ name: "value" })
    const owned = provide(useValue, {}, { dispose: () => {} })

    expect(() =>
      claimOwnedProvisions([owned], () => {
        throw new Error("prepare")
      }),
    ).toThrow("prepare")
    expect(claimOwnedProvisions([owned], () => "claimed")).toBe("claimed")
    await runtime.dispose()
  })
})

it("collects provisions and omits false and nullish inputs", async () => {
  const runtime = createRuntime()
  const useConfig = runtime.defineDependency<string>({ name: "config" })
  const useClock = runtime.defineDependency<number>({ name: "clock" })
  const config = provide(useConfig, "test")
  const clock = provide(useClock, 42)

  expect(collectProvisions(config, false, null, [clock], undefined)).toEqual([config, clock])
  await runtime.dispose()
})

it("skips holes in a sparse provision list", async () => {
  const runtime = createRuntime()
  const useConfig = runtime.defineDependency<string>({ name: "config" })
  const config = provide(useConfig, "test")
  const sparse: Provision[] = []
  sparse[1] = config

  const collected = collectProvisions(sparse)

  expect(collected).toHaveLength(1)
  expect(collected[0]).toBe(config)
  await runtime.dispose()
})
