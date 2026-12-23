// Uses the modules of the consumer through their emitted declarations; each checked call stays on one line, where every version of TypeScript reports its error.

import { MissingProviderError, provide } from "ripple-di"

import * as app from "../declarations/app.js"

await using installation = app.installApp("production")
await using scope = app.createTestScope()
void installation

export const urls: string[] = [
  app.useDb().url,
  app.readUrl(),
  scope.run(() => new app.Report().url),
  await app.runTest(async () => app.useDb().url),
  await app.testOverrides.run(() => app.useUrl()),
  await app.withUrl("other", () => app.useUrl()),
]
export const session: string = await app.useSession()
export const formatted: string = app.useFormat(1)
export const count: number = app.runtime.resolve(app.useCount)
export const inputNames: string[] = app.inspectDb().inputs.map(input => input.name)

for await (const url of app.streamUrls()) urls.push(url)

try {
  app.useUrl()
} catch (error) {
  if (error instanceof MissingProviderError) urls.push(error.dependencyName)
}

// @ts-expect-error The URL is a string.
provide(app.useUrl, 1)

// @ts-expect-error The value to format is a number.
app.useFormat("1")
