# Getting Started

## Install

```sh
npm install ripple-di
```

Ripple DI runs on Node.js 18.18 or newer, Bun, and Deno with Node compatibility.
It relies on `node:async_hooks`, so it does not run in browsers.
The package is published as ESM only.

The type definitions require TypeScript 5.4 or newer.

## Define dependencies

Define each dependency once, in the module that owns it, and call it wherever the value is needed:

```ts
import { defineDependency } from "ripple-di"

export const useConfig = defineDependency(() => ({
  databaseUrl: process.env.DATABASE_URL,
}))

export const useDb = defineDependency(() => createDb(useConfig().databaseUrl), {
  dispose: db => db.close(),
})

export async function loadUsers() {
  return useDb().query("select * from users")
}
```

The factory of `useDb` runs on the first call, and later calls return the same database.

## Override a dependency

Replace a value for one operation with `withOverrides`:

```ts
import { provide, withOverrides } from "ripple-di"

const users = await withOverrides(provide(useConfig, { databaseUrl: testDatabaseUrl }), () =>
  loadUsers(),
)
```

`useDb` calls `useConfig()`, so inside the callback Ripple DI builds a separate database for the test configuration and loads the users through it.
The production database and everything unrelated to the configuration keep their instances, and the test database is closed when the callback finishes.

This is the ripple: override one input, and only the values derived from it are rebuilt.
