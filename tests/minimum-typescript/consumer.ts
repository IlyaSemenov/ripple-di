// Uses the built package as a consumer on the oldest supported TypeScript version would.
// It is only type-checked, never run.
import type { Scope } from "ripple-di"
import {
  asValue,
  createDetachedStream,
  createOverrideRunner,
  createRuntime,
  createScope,
  createValueOverride,
  defineDependency,
  defineFactoryDependency,
  inspectDependency,
  install,
  memo,
  memoize,
  MissingProviderError,
  provide,
  provideFactory,
  runDetached,
  withoutProvider,
  withOverrides,
} from "ripple-di"

interface Db {
  readonly url: string
  close(): Promise<void>
}

const useUrl = defineDependency<string>()
const useDb = defineDependency((): Db => ({ url: useUrl(), close: async () => {} }), {
  dispose: db => db.close(),
})
const useCounts = defineDependency(() => asValue(new Map<string, number>()))
const useFormat = defineFactoryDependency((value: number) => value.toFixed(2))

// @ts-expect-error A provided value must have the type of its dependency.
provide(useUrl, 1)

class Report {
  @memo
  get url(): string {
    return useDb().url
  }
}
const readUrl = memoize(() => useDb().url)

await using installation = install(provide(useUrl, "postgres://primary"))
await using scope = createScope([
  provideFactory(useCounts, () => new Map()),
  withoutProvider(useFormat),
])
const formatted: string = useFormat(1)
const reportUrl: string = await withOverrides(provide(useUrl, "postgres://test"), (child: Scope) =>
  child.run(() => new Report().url),
)
const countSize: number = await runDetached(async () => useCounts().size)
const replicaUrl: string = await createOverrideRunner(() =>
  provide(useUrl, "postgres://replica"),
).run(() => readUrl())
const overriddenUrl: string = await createValueOverride(useUrl)(
  "postgres://other",
  () => useDb().url,
)
const inputNames: string[] = inspectDependency(useDb).inputs.map(input => input.name)

await using stream = createDetachedStream(async function* (_scope, signal) {
  if (!signal.aborted) {
    yield useDb().url
  }
})
for await (const url of stream) {
  const streamedUrl: string = url
  void streamedUrl
}

try {
  useUrl()
} catch (error) {
  const isMissing: boolean = error instanceof MissingProviderError
  void isMissing
}

await using runtime = createRuntime({ name: "secondary" })
const useLocalCount = runtime.defineDependency(() => 1)
const localCount: number = runtime.resolve(useLocalCount)

export {
  countSize,
  formatted,
  inputNames,
  installation,
  localCount,
  overriddenUrl,
  replicaUrl,
  reportUrl,
  scope,
}
