// Runs what depends on the APIs of the runtime: async context, stack traces, native promises and generators, disposal symbols, and abort signals.
// It is JavaScript because the oldest supported Node.js cannot run TypeScript.

import { setTimeout as delay } from "node:timers/promises"

import {
  asValue,
  createDetachedStream,
  createScope,
  defineDependency,
  memoize,
  provide,
  runDetached,
  withOverrides,
} from "ripple-di"

const closed = []
const useUrl = defineDependency(() => "default")
const useDb = defineDependency(
  () => ({
    url: useUrl(),
    [Symbol.dispose]() {
      closed.push(this.url)
    },
  }),
  { dispose: true },
)

function getError(callback) {
  try {
    callback()
  } catch (error) {
    return error
  }
}

// The diagnostic name of an unnamed dependency contains its definition site.
const useMissing = defineDependency()
const missingName = getError(useMissing).dependencyName

const parallelUrls = await Promise.all([
  withOverrides(provide(useUrl, "slow"), async () => {
    await delay(5)
    return useDb().url
  }),
  withOverrides(provide(useUrl, "fast"), async () => {
    await delay(1)
    return useDb().url
  }),
])

// `AsyncLocalStorage.run` of Node.js calls its callback with `null` as `this`, which a memo rejects.
const scope = createScope(provide(useUrl, "scope"))
const memoizedUrl = scope.run(memoize(() => useDb().url))
await scope[Symbol.asyncDispose]()

const usePromise = defineDependency(async () => "promise")
const useMarkedPromise = defineDependency(() => asValue(Promise.resolve("marked")))

// The stream outlives the scope that opened it, until its reader aborts it during a pending read.
const controller = new AbortController()
const stream = await withOverrides(provide(useUrl, "stream"), () =>
  createDetachedStream(
    async function* (_scope, signal) {
      yield useDb().url
      await delay(60_000, undefined, { signal })
    },
    { signal: controller.signal },
  ),
)
const streamedRead = await stream.next()
const pendingRead = stream.next()
controller.abort()
const abortedRead = await pendingRead
await stream.return()
const generatorError = await runDetached(async function* () {}).catch(error => error)

console.log(
  JSON.stringify({
    missingName,
    parallelUrls,
    memoizedUrl,
    promiseError: getError(usePromise).name,
    markedPromise: await useMarkedPromise(),
    streamedUrl: streamedRead.value,
    isStreamDone: abortedRead.done,
    generatorError: generatorError.name,
    url: useDb().url,
    closed: closed.sort(),
  }),
)
