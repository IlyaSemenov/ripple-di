// Times common operations of the built package.
import { bench, do_not_optimize, group, run } from "mitata"

import { createRuntime, memoize, provide, provideFactory } from "../dist/index.mjs"

import { defineChain } from "./chain.mjs"

// On Node.js 26.13.1, a chain of 500 built from scratch fits the default stack and a chain of 1000 overflows it.
const CHAIN_LENGTHS = [10, 100, 500]
const FAN_IN_WIDTHS = [10, 100, 1000]
const SCOPE_DEPTH = 10
const BATCH_SIZE = 100
const CONCURRENCY_LEVELS = [1, 100]

/** Defines one dependency that reads every one of `width` inputs. */
function defineFanIn(runtime, width) {
  const inputs = Array.from({ length: width }, (_, index) =>
    runtime.defineDependency(() => index, { name: `input-${index}` }),
  )
  const top = runtime.defineDependency(() => inputs.reduce((sum, input) => sum + input(), 0), {
    name: "fan-in",
  })
  return { inputs, top }
}

function readBatch(dependency) {
  for (let index = 0; index < BATCH_SIZE; index += 1) {
    do_not_optimize(dependency())
  }
}

group("cached reads", () => {
  const runtime = createRuntime()
  const useConfig = runtime.defineDependency(() => ({ url: "postgres://localhost/app" }))
  const useDb = runtime.defineDependency(() => ({ url: useConfig().url }))
  const useLog = runtime.defineFactoryDependency(area => area)
  const scope = runtime.createScope(provide(runtime.defineDependency(), "unrelated"))
  let deepScope = scope
  for (let depth = 1; depth < SCOPE_DEPTH; depth += 1) {
    deepScope = deepScope.createScope()
  }
  useDb()
  deepScope.resolve(useDb)

  bench("call at the base scope", () => do_not_optimize(useDb()))
  bench(`${BATCH_SIZE} calls at the base scope`, () => readBatch(useDb))
  bench(`${BATCH_SIZE} calls inside scope.run`, () => scope.run(() => readBatch(useDb)))
  bench("scope.resolve", () => do_not_optimize(scope.resolve(useDb)))
  bench(`scope.resolve ${SCOPE_DEPTH} scopes deep`, () => do_not_optimize(deepScope.resolve(useDb)))
  bench("factory dependency call", () => do_not_optimize(useLog("billing")))
})

group("scope lifecycle", () => {
  const runtime = createRuntime()
  const useTenant = runtime.defineDependency()
  const useResource = runtime.defineDependency({ dispose: () => {} })
  const inputs = Array.from({ length: 10 }, () => runtime.defineDependency())

  bench("createScope and close", () => runtime.createScope().close())
  bench("createScope with 1 provision and close", () =>
    runtime.createScope(provide(useTenant, "tenant")).close())
  bench("createScope with 10 provisions and close", () =>
    runtime.createScope(inputs.map(input => provide(input, "value"))).close())
  bench("withOverrides with an empty callback", () =>
    runtime.withOverrides(provide(useTenant, "tenant"), () => {}))
  bench("withOverrides building and disposing a value", () =>
    runtime.withOverrides(
      provideFactory(useResource, () => ({})),
      () => useResource(),
    ))
})

group("definitions", () => {
  const runtime = createRuntime()

  bench("defineDependency without a name", () => do_not_optimize(runtime.defineDependency(() => 1)))
  bench("defineDependency with a name", () =>
    do_not_optimize(runtime.defineDependency(() => 1, { name: "named" })))
})

for (const length of CHAIN_LENGTHS) {
  group(`chain of ${length}`, () => {
    const runtime = createRuntime()
    const chain = defineChain(runtime, length)
    const top = chain.at(-1)
    const middle = chain[Math.floor(length / 2)]
    const useUnrelated = runtime.defineDependency(() => 0)
    top()
    // The parent has no cached values for this chain, so each cold read builds every dependency above the supplied input.
    const unbuiltChain = defineChain(runtime, length)
    const unbuiltTop = unbuiltChain.at(-1)

    bench("unrelated override, reused", () =>
      runtime.withOverrides(provide(useUnrelated, 1), () => do_not_optimize(top())))
    bench("middle override, upper half rebuilt", () =>
      runtime.withOverrides(provide(middle, { value: 0 }), () => do_not_optimize(top())))
    bench("first input override, rest rebuilt", () =>
      runtime.withOverrides(provide(chain[0], { value: 0 }), () => do_not_optimize(top())))
    bench("first input override, rest built from scratch", () =>
      runtime.withOverrides(provide(unbuiltChain[0], { value: 0 }), () =>
        do_not_optimize(unbuiltTop()),
      ))
  })
}

for (const width of FAN_IN_WIDTHS) {
  group(`fan-in of ${width}`, () => {
    const runtime = createRuntime()
    const { inputs, top } = defineFanIn(runtime, width)
    const useUnrelated = runtime.defineDependency(() => 0)
    top()

    bench("unrelated override, reused", () =>
      runtime.withOverrides(provide(useUnrelated, 1), () => do_not_optimize(top())))
    bench("one input override, top rebuilt", () =>
      runtime.withOverrides(provide(inputs[0], -1), () => do_not_optimize(top())))
  })
}

group("memo", () => {
  const runtime = createRuntime()
  const useLocale = runtime.defineDependency(() => "en")
  const useUnrelated = runtime.defineDependency(() => 0)
  const currentFormatter = memoize(() => ({ locale: useLocale() }))
  const unrelatedScope = runtime.createScope(provide(useUnrelated, 1))
  const germanScope = runtime.createScope(provide(useLocale, "de"))
  const frenchScope = runtime.createScope(provide(useLocale, "fr"))
  currentFormatter()
  unrelatedScope.run(() => currentFormatter())

  bench("cached at the base scope", () => do_not_optimize(currentFormatter()))
  bench("cached, read in a scope with an unrelated override", () =>
    do_not_optimize(unrelatedScope.run(() => currentFormatter())))
  bench("recomputed, read in two scopes in turn", () => {
    do_not_optimize(germanScope.run(() => currentFormatter()))
    do_not_optimize(frenchScope.run(() => currentFormatter()))
  })
})

group("concurrent scopes", () => {
  const runtime = createRuntime()
  const useRequest = runtime.defineDependency()
  const useConfig = runtime.defineDependency(() => ({ url: "postgres://localhost/app" }))
  const useHandler = runtime.defineDependency(() => ({
    config: useConfig(),
    request: useRequest(),
  }))

  for (const concurrency of CONCURRENCY_LEVELS) {
    bench(`withOverrides across await, batch of ${concurrency}`, () =>
      Promise.all(
        Array.from({ length: concurrency }, (_, index) =>
          runtime.withOverrides(provide(useRequest, index), async () => {
            await Promise.resolve()
            return useHandler()
          }),
        ),
      ))
  }
})

await run({ throw: true })
