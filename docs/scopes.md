# Explicit Scopes

`withOverrides` fits when one callback covers the whole lifetime of the overrides.
When several operations share the same overrides and the scope closes at a boundary you manage, create the scope with `createScope`:

```ts
import { createScope, provide } from "ripple-di"

await using scope = createScope(provide(useConfig, tenantConfig))
await scope.run(() => processTenant())
```

`await using` closes the scope at the end of the block; without it, call `scope.close()`.

- `scope.run` makes the scope current for a callback, returns the callback's result as it is, and leaves the scope open.
- `scope.resolve(useDb)` reads a dependency from that scope rather than the current one.
  A dependency factory can read dependencies only from its own scope.
- `scope.createScope` and `scope.withOverrides` create children of that scope instead of the current one.
- `scope.close()` closes the scope and its children, while `scope.retire()` waits for the children to close first.
  Closing cleans up the values the scope owns, and values reused from outer scopes stay open.

Close the child scopes created inside a `withOverrides` callback before it returns; Ripple DI closes the ones left open and reports an error.

Installations and runtimes support `await using` in the same way.

## Share values across requests for the same tenant

When each request provides its tenant with `withOverrides`, every value built from the tenant, such as the tenant's database pool, is built again for every request that uses it.
Keep one scope for each tenant instead, and run each request in a child of it:

```ts
import { createScope, defineDependency, provide, type Scope } from "ripple-di"

const useTenant = defineDependency<Tenant>()
const useRequest = defineDependency<Request>()

const useTenantDb = defineDependency(() => createPool(useTenant().databaseUrl), {
  dispose: pool => pool.end(),
})

const tenantScopes = new Map<string, Scope>()

function getTenantScope(tenant: Tenant) {
  let scope = tenantScopes.get(tenant.id)
  if (!scope) {
    scope = createScope(provide(useTenant, tenant))
    tenantScopes.set(tenant.id, scope)
  }
  return scope
}

export function serveRequest(request: Request) {
  return getTenantScope(findTenant(request)).withOverrides(provide(useRequest, request), () =>
    handleRequest(),
  )
}
```

The requests of one tenant share its `useTenantDb()` pool, and values whose factories call `useRequest()` are built in each request that uses them.

A tenant scope keeps the tenant it was created with.
When a tenant is removed or its settings change, delete its scope from the map and `await scope.retire()`, which closes the scope after its running requests finish.
Closing the installation closes the tenant scopes too, so clear the map along with it.

Call `getTenantScope` before the request enters any scope: inside a scope, `createScope` creates a child of that scope, which closes with it.
