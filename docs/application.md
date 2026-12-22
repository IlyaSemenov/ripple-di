# Application Wiring

Some dependencies get their real value only when the application starts.
Supply them once for the whole process with `install`:

```ts
// dependencies.ts
import { defineDependency } from "ripple-di"

export const useWebConfig = defineDependency<WebConfig>()
export const useTenantResolver = defineDependency<TenantResolver>()
```

```ts
// startup.ts
import { dispose, install, provide } from "ripple-di"

import { useTenantResolver, useWebConfig } from "./dependencies"

install([provide(useWebConfig, config), provide(useTenantResolver, resolveTenant)])

try {
  await runApplication()
} finally {
  await dispose()
}
```

Installed values apply everywhere: in request handlers, background jobs, tests, and any other code, while an override in a scope still takes precedence.
Installed factories run only when their values are first requested.

Install once during startup, before creating any scope.
Every process and worker thread installs its own values.

## Open an asynchronous resource at startup

A factory cannot wait for a connection, so open the connection before `install` and hand it over to the installation:

```ts
// dependencies.ts
export const useDb = defineDependency<Db>({
  dispose: db => db.close(),
})
```

```ts
// startup.ts
const db = await connectDb(config.databaseUrl)

try {
  install(provide(useDb, db, { dispose: true }))
} catch (error) {
  await db.close()
  throw error
}
```

With `dispose: true`, the installation owns the connection and closes it with the dependency's own `dispose` when the installation closes, such as at shutdown.
When the dependency has no `dispose`, pass a callback instead, such as `{ dispose: db => db.close() }`; [Value Lifetime](./lifetime#hand-a-provided-value-over) explains both forms.
If `install` throws, the installation never received the connection, so close it yourself.

## Collect the provisions of several modules

A runtime has one installation, so modules do not install their own values.
Let each module export a function that builds its provisions, and install them all in the composition root:

```ts
// core/provisions.ts
export function getCoreProvisions() {
  return [provide(useDbConfig, dbConfig), provide(useEmailTransport, emailTransport)]
}
```

```ts
// platform/provisions.ts
export function getPlatformProvisions() {
  return [provide(useAgentChatConfig, agentChatConfig)]
}
```

```ts
// startup.ts
import { install } from "ripple-di"

install(getCoreProvisions(), platformEnabled && getPlatformProvisions())
```

`install` accepts provisions and lists of them, and skips `false`, `null`, and `undefined`, so a module can be wired conditionally.
To combine provisions before installing them, such as to return them from a function, pass the same arguments to `collectProvisions`.

A function rather than a ready-made list gives each installation provisions of its own, which matters for values handed over with `dispose`: such a value can belong to one installation only.

Tests have a single composition root too: install the provisions of every module the suite needs from one preload file.

## Shut down

When the application stops, stop accepting new requests and jobs, let the current ones finish or cancel them, and then call `dispose()`:

```ts
import { dispose } from "ripple-di"

// Stop accepting new requests and pause the job queues.
await stopAcceptingWork()
// Wait for the requests and jobs in progress, cancelling those that take too long.
await finishCurrentWork()
await dispose()
```

`dispose()` closes the installation and every scope, and cleans up every value that Ripple DI still owns.
It does not wait for work in progress: it closes the scopes of that work too, and once the scope of a running request closes, its further dependency calls throw `ScopeClosedError`.
Wait for detached work before `dispose()` too: await the promises that `runDetached` returns, and [close long-lived streams](./background-work#read-an-async-source) with `await stream[Symbol.asyncDispose]()`.
The runtime cannot be used afterward, so do not call `dispose()` between tests; use [overrides](./testing) for each test instead.

Values created inside `withOverrides` do not wait for shutdown; they are cleaned up when their callback finishes.

## Support hot reload

Begin your startup code with `reset()`, so that every hot reload cleans up after the previous one:

```ts
// startup.ts
import { install, reset } from "ripple-di"

await reset()
install(getProvisions())
```

Put this code where your development server runs it again after a change, such as in the startup hook of your framework or in the server entry with Vite.
In the modules it imports, call dependencies inside functions, not at the top level.

### Restart a background worker

Define the worker as a dependency and stop it in `dispose`, as in this example with [kern-jobs](https://ilyasemenov.github.io/kern-jobs/):

```ts
// worker.ts
import { postgresJsDriver } from "kern-jobs/drivers/postgres-js"
import { startWorker } from "kern-jobs/worker"

export const useWorker = defineDependency(
  () => startWorker(postgresJsDriver(useSql()), { manifest }),
  { dispose: worker => worker.stop() },
)
```

If its jobs use other application-wide dependencies with `dispose`, call them in this factory too.

Start it after `install`:

```ts
// startup.ts
await reset()
install(getProvisions())
useWorker()
```

To let running jobs finish, stop the worker before `reset()`.

## Replace the installation

Close the installation before installing a replacement:

```ts
const installation = install(getProvisions(firstConfig))

await installation.close()
install(getProvisions(secondConfig))
```

Closing an installation removes its values and cleans up those it owns, including values built from what it provided.
Values built without anything the installation provided stay cached for the next installation.

For a resource that each installation must create and clean up itself, define the dependency without a factory and let its module export a function that returns `provideFactory` for it.
