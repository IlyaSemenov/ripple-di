# Design Trade-offs

Two design decisions of Ripple DI shape code like this:

```ts
const useRequest = defineDependency<{ id: string }>()
const useLogger = defineDependency(() => createLogger({ requestId: useRequest().id }))
const useMailer = defineDependency(() => createMailer(useConfig()))

function sendWelcome(user: User) {
  useLogger().info("Sending a welcome email")
  return useMailer().send(user.email, "Welcome")
}
```

## Scoped service locator

`sendWelcome` calls its dependencies instead of receiving them as parameters, and each call returns the value for the current scope, so a test replaces the mailer with `withOverrides` without changing `sendWelcome`.
In exchange, its signature does not show which dependencies it reads, and a dependency without a provider fails at runtime.

## Derived lifetimes

Dependencies do not declare a fixed lifetime such as singleton or per-request.
Each request gets its own logger because `useLogger` reads the request-specific `useRequest()`.
Requests share one mailer because its factory reads only the application configuration.
In exchange, the definition of `useMailer` does not show that the mailer is shared: that follows from what its factory calls, including inside the functions it calls.
[Value Lifetime](./lifetime) explains which scope owns a value.
