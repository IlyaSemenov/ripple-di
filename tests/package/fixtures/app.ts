// Exports a value of every kind that users create with the package, so that the declarations of this module must name the types of the package.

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
  provide,
  provideFactory,
  withoutProvider,
  withOverrides,
} from "ripple-di"

export const useUrl = defineDependency<string>()
export const useDb = defineDependency(() => ({ url: useUrl(), close: async () => {} }), {
  dispose: db => db.close(),
})
export const createSession = () => asValue(Promise.resolve("session"))
export const useSession = defineDependency(createSession)
export const useFormat = defineFactoryDependency((value: number) => value.toFixed(2))

export class Report {
  @memo
  get url() {
    return useDb().url
  }
}
export const readUrl = memoize(() => useDb().url)

export const testProvisions = [
  provide(useUrl, "test"),
  provideFactory(useSession, createSession),
  withoutProvider(useFormat),
]
export const installApp = (url: string) => install(provide(useUrl, url))
export const createTestScope = () => createScope(testProvisions)
export const runTest = <T>(callback: () => T) => withOverrides(testProvisions, callback)
export const testOverrides = createOverrideRunner(() => testProvisions)
export const withUrl = createValueOverride(useUrl)

export const inspectDb = () => inspectDependency(useDb)

export const runtime = createRuntime({ name: "secondary" })
export const useCount = runtime.defineDependency(() => 1)

export const streamUrls = () =>
  createDetachedStream(async function* (_scope, signal) {
    if (!signal.aborted) yield useDb().url
  })
