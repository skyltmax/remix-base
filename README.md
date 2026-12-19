# @signmax/remix-base

**Production-ready server and shared utilities for React Router 8 apps.**

`@signmax/remix-base` bundles an opinionated Express 5 setup, middleware suite, instrumentation, and utilities so you
can ship React Router 8 projects without re-writing the same server glue.

## Requirements

- React Router `^8.5.1` (`react-router` and `@react-router/express`) — middleware and `RouterContextProvider` are
  unconditional in v8, so no future flags are needed
- Node `>=26.0.0`
- Express `^5.3.0`

### Upgrading to 2.0

2.0 changes defaults and raises the minimum versions above: `serveApp` no longer compresses responses (pass
`compression: true` to keep the 1.x behaviour), and proxy trust is a static private-network list instead of fetched
CloudFront ranges. See the [2.0.0 upgrade guide](docs/migrations/2.0.0.md) for every change and how to check which ones
affect your app.

## Quick Start

```bash
npm install @signmax/remix-base
```

```typescript
import { serveApp } from "@signmax/remix-base/server"
import type { ServerBuild } from "react-router"

const build = () => import("./build/server/index.js") as Promise<ServerBuild>

await serveApp(build, {})
```

## What You Get

- Express 5 server with sensible defaults and private-network proxy trust
- Middleware bundle (Helmet, CSP, no-index, trailing slash guard) plus optional device-key helper
- Built-in Sentry scope middleware that enriches every request with filtered params, tags, and user IP
- Structured logging via Pino and Prometheus metrics endpoint
- GraphQL helpers with cookie pass-through and shared-secret auth
- React Router 8 server context (`serverContext`) and optional GrowthBook context
- AWS Secrets Manager helper
- TypeScript-first API with comprehensive tests

## Server Setup

Switch to the options object when you need control over middleware, dev servers, or context creation:

```typescript
import { serveApp, createDefaultMiddleware, type ServeAppOptions } from "@signmax/remix-base/server"
import { getServerContext } from "@signmax/remix-base/router_context"
import { deviceKeyMiddleware, requestMiddleware } from "@signmax/remix-base/middleware"

const build = async () => import("../build/server/index.js")

const options: ServeAppOptions = {
  middleware: [...createDefaultMiddleware(), requestMiddleware(), deviceKeyMiddleware({ cookieName: "device_id" })],
  getLoadContext: (req, res) => getServerContext(req, res),
}

await serveApp(build, options)
```

Passing `middleware` replaces the defaults entirely, so spread `createDefaultMiddleware()` (trailing slash, Helmet, CSP)
when you still want them. `serveApp` always wires in the Sentry scope middleware, Pino request logger, cookie parser,
and a `/livez` health endpoint on top.

Responses are not compressed by default, on the assumption that a proxy in front (Envoy, Caddy, a CDN) does it. Pass
`compression: true` when nothing in front compresses, or an options object for the
[`compression`](https://github.com/expressjs/compression#options) middleware to tune it:

```typescript
await serveApp(build, { compression: true })
await serveApp(build, { compression: { threshold: "4kb" } })
```

`preMiddleware` handlers run right after the Pino request logger and before compression (when enabled), static files,
cookie parsing and `middleware`. Use it for handlers that must answer without the app's response processing, such as a
reverse proxy that has to pass upstream responses through untouched. Requests keep their `X-Request-Id` and single
access log line; a handler that calls `next()` falls through to the regular stack.

`trustProxy` sets Express's `trust proxy` once at startup and defaults to `["loopback", "linklocal", "uniquelocal"]`, so
`req.ip` and `req.protocol` come from `X-Forwarded-*` when the TCP peer is a private-network proxy such as an in-cluster
Envoy. Pass `false` to ignore those headers.

On SIGTERM, SIGINT, an uncaught exception or an unhandled rejection, the servers `serveApp` and `startMetrics` started
stop taking new connections and wait for open requests; the metrics server closes last, so it keeps answering scrapes
during the drain. The process exits with code 0 once they are closed, or with code 1 after `shutdownTimeout`
milliseconds (default 10000) or after an error. Set it to the longest request the app should finish, and keep the pod's
`terminationGracePeriodSeconds` above it:

```typescript
await serveApp(build, { shutdownTimeout: 60_000 })
```

In development, pass a Vite dev server (`devServer: viteServer.middlewares`) and call `startMetrics()` when you want a
Prometheus endpoint.

## Router Context

`@signmax/remix-base/router_context` plugs into React Router's middleware context. `getServerContext` returns a
`RouterContextProvider` seeded with the per-request `serverContext` value (revision, logger, IP, CSP nonce, and the
GraphQL request function) — the shape React Router 8 requires every `getLoadContext` to return.

```typescript
import { serverContext } from "@signmax/remix-base/router_context"
import type { LoaderFunctionArgs } from "react-router"

export const loader = async ({ context }: LoaderFunctionArgs) => {
  const { gqlRequest, log, cspNonce } = context.get(serverContext)
  log.info("loading dashboard")
  const data = await gqlRequest(/* ... */)
  return { data, cspNonce }
}
```

The `gqlRequest` function is installed on `req.request` by `requestMiddleware` and surfaced through the context as
`gqlRequest`.

## Middleware & Utilities

```typescript
import {
  cspMiddleware,
  deviceKeyMiddleware,
  endingSlashMiddleware,
  helmetMiddleware,
  noIndexMiddleware,
  requestMiddleware,
} from "@signmax/remix-base/middleware"

import {
  BrowserDetection,
  isBotRequest,
  pipeHeaders,
  getConservativeCacheControl,
  makeTimings,
  time,
  getRevision,
} from "@signmax/remix-base/util"
```

- `cspMiddleware` seeds `res.locals.cspNonce` with a fresh nonce on every request.
- `deviceKeyMiddleware` is a factory that mints a `randomUUID()` anonymous identifier for any request that does not
  already carry the cookie, patches it onto the request so the same request can read it back, and writes the
  `Set-Cookie`. Options: `cookieName` (`device_key`), `maxAge` (one year), and `skip`:

  ```typescript
  import { deviceKeyMiddleware, isBotRequest } from "@signmax/remix-base/middleware"

  deviceKeyMiddleware({ cookieName: "sm_device_key", skip: isBotRequest })
  ```

  When `skip` returns true the middleware does nothing: no key is minted, no cookie header is patched onto the request,
  and no `Set-Cookie` is written, so downstream reads of the key return `undefined`. Pass `skip: isBotRequest` on any
  app serving public traffic. Crawlers do not retain cookies, so without it every crawler request mints a throwaway
  identifier — which inflates the device population of anything using the key as an experiment randomisation unit — and
  attracts a `Set-Cookie` header that many CDNs treat as a signal not to cache the response.

  `skip` is an injectable predicate rather than built-in detection because bot lists change faster than this package
  releases; `isBotRequest` is just `isbot(req.headers["user-agent"])` and can be swapped or extended freely.

- `requestMiddleware` is a factory that accepts GraphQL client options and returns middleware that attaches a GraphQL
  request helper to `req.request`:

  ```typescript
  import { requestMiddleware } from "@signmax/remix-base/middleware"

  const customRequestMiddleware = requestMiddleware({
    endpoint: "https://api.example.com/graphql",
    sharedSecret: process.env.SHARED_SECRET,
    sharedSecretHeader: "x-api-key",
    passthroughHeaders: ["x-tenant-id"],
    skipCookies: false,
  })

  // Or use with default options
  const defaultRequestMiddleware = requestMiddleware()
  ```

- Utility exports cover HTTP headers, server timing, revision lookup, and user-agent parsing helpers.

## Logging & Metrics

```typescript
import logger from "@signmax/remix-base/logger"
import { startMetrics } from "@signmax/remix-base/metrics"

logger.info("Application started")

const metrics = await startMetrics({ port: 9394 })
```

Fields set on `res.locals.log` before the response ends (e.g. `res.locals.log = { stack: "rails", upstream_ms: 12.3 }`)
are merged into the request logger's "request completed" line.

`startMetrics` spins up a dedicated Express app exposing `/metrics` and returns a handle so you can stop the server
during shutdown. It serves `metricsRegistry`, the global registry of the `@prometheus-io/client` peer dependency, so
create app metrics from that same package:

```typescript
import { Counter } from "@prometheus-io/client"

const orders = new Counter({ name: "orders_total", help: "Orders placed" })
orders.inc()
```

## GraphQL Client

```typescript
import { createClient, createRequest, createResponseMiddleware } from "@signmax/remix-base/client"

const requestFn = createRequest(req, res, createResponseMiddleware(req, res), {
  endpoint: "https://api.example.com/graphql",
  sharedSecret: process.env.SHARED_SECRET,
  passthroughHeaders: ["x-tenant-id"],
})
```

Set `includeDefaultPassthroughHeaders` to `false` when you want complete control over forwarded headers.

## AWS Secrets Manager

```typescript
import { loadSecrets } from "@signmax/remix-base/secrets"

const secrets = await loadSecrets<{ apiKey: string }>("my-app/production", {
  region: "us-east-1",
})
```

The region falls back to `AWS_REGION` or `eu-central-1`.

## Optional Integrations

- **Sentry** – peer dependencies `@sentry/react-router` and `@sentry/profiling-node` (`^11.11.0`) must be installed.
  Call `init` from your instrumentation entry (`--import ./instrument.mjs`) when `SENTRY_DSN` is set. The helper enables
  Sentry only in `production`/`staging` environments, wires Pino + HTTP + profiling integrations, and filters
  health-check traffic.

  ```typescript
  import { init } from "@signmax/remix-base/instrumentation"

  if (process.env.SENTRY_DSN) {
    init({
      dsn: process.env.SENTRY_DSN,
      environment: "production",
      tracesSampleRate: 0.1,
    })
  }
  ```

  Pass `httpIntegration` to merge options such as `ignoreIncomingRequests` or `ignoreOutgoingRequests` into the default
  `Sentry.httpIntegration({ maxRequestBodySize: "none" })` without restating the other integrations.

  Every request is automatically enriched with a Sentry isolation scope (method, path, host, IP, referrer, user-agent,
  filtered query/body params, and response status) via the built-in `sentryScopeMiddleware`. The values are set as both
  tags (errors) and attributes (spans and logs), since Sentry 11 no longer copies scope tags onto streamed spans.

- **GrowthBook** – install `@growthbook/growthbook` + `eventsource` and expose a scoped client through React Router's
  context.

  ```typescript
  import { createGrowthBook, createScopedGrowthBook, growthbookContext } from "@signmax/remix-base/growthbook"
  import { getServerContext } from "@signmax/remix-base/router_context"

  const growthbook = await createGrowthBook({ apiHost: "https://cdn.growthbook.io", clientKey: "key" })

  const getLoadContext = async (req, res) => {
    const context = getServerContext(req, res)
    context.set(growthbookContext, await createScopedGrowthBook(req, growthbook))
    return context
  }
  ```

  `createScopedGrowthBook` derives these attributes from the request on every call:

  | Attribute    | Source                     | Value                                                              |
  | ------------ | -------------------------- | ------------------------------------------------------------------ |
  | `url`        | `req.url`                  | Path **and** query string, e.g. `/products?ref=email`              |
  | `path`       | `req.path`                 | Path only, e.g. `/products`                                        |
  | `host`       | `Host` header              | e.g. `example.com`; `undefined` if the header is absent            |
  | `deviceType` | `BrowserDetection.mobile`  | `mobile` or `desktop`                                              |
  | `browser`    | `BrowserDetection.browser` | `chrome`, `safari`, `firefox`, `edge`, `opera`, `ie`, or `unknown` |
  | `bot`        | `isBotRequest`             | `true` for crawlers                                                |
  | `deviceId`   | `options.deviceId`         | Whatever you pass; `undefined` when omitted                        |

  `options.attributes` is merged last, so it can add new attributes or override any of the above. Pass `deviceId` as the
  value of your device-key cookie to use it as the experiment randomisation unit — and pair it with
  `deviceKeyMiddleware`'s `skip: isBotRequest` so crawlers never mint one.

  Pass a `stickyBucketService` (an implementation of the SDK's `StickyBucketService`) to persist experiment assignments
  across sessions. Bot requests skip the service entirely, and store failures fail open to hash-based assignment. If
  identity attributes only become known mid-request (e.g. after auth middleware), call
  `refreshStickyBuckets(gbInstance, growthbook, stickyBucketService)` after `updateAttributes` to load the assignments
  keyed on the new attributes.

  GrowthBook 2 matches targeting conditions only when the attribute has the type the rule uses: `"5"` no longer matches
  `5`, `1` no longer matches `true`, and a missing attribute no longer counts as `0`. Pass `debug: true` to
  `createGrowthBook` to log each `Type mismatch in condition` through the Pino logger.

## Environment Variables

- `NODE_ENV` – sets development/production mode
- `PORT` – HTTP port (`4000` by default)
- `BUILD_DIR` – static asset root (`build/client` by default)
- `ASSETS_DIR` – fingerprinted assets directory (defaults to `${BUILD_DIR}/assets`)
- `PROMETHEUS_EXPORTER_PORT` – metrics server port (`9394` by default)
- `AWS_REGION` – Secrets Manager region (`eu-central-1` by default)
- `SENTRY_DSN` – enables Sentry when set alongside a `production`/`staging` environment
- `GIT_REV` – optional release/commit override for logging and Sentry

## Testing Helpers

```typescript
import { gqlOpHandler } from "@signmax/remix-base/test/helpers"
```

MSW helpers simplify GraphQL mocking and reuse the package defaults. They need `msw` `^3.0.4` in your project, declared
as an optional peer dependency; `gqlOpHandler` takes the response as msw 3's `HttpResponse<JsonBodyType>`.

## Publishing

Releases are driven by GitHub Releases:

1. Update the version in `package.json` and refresh `CHANGELOG.md`.
2. Commit, push, and tag (`vX.Y.Z`).
3. Create a GitHub Release; CI publishes to npm.

## License

MIT
