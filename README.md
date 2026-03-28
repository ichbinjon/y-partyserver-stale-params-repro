# y-partyserver: `params` function not re-evaluated on reconnect

Issue: https://github.com/cloudflare/partykit/issues/367

When `params` is passed as a function to `YProvider`, it is only evaluated on the initial connection. When the WebSocket disconnects and reconnects, the params function is not called again, and the original resolved URL is reused.

This means dynamic params (e.g. refreshing auth tokens) go stale after the first connection.

```ts
const provider = new YProvider("localhost:1999", "my-room", doc, {
  params: async () => ({
    token: await getFreshToken() // only called once, never on reconnect
  })
});
```


Minimal reproduction showing that `YPartyServerProvider` from [`y-partyserver`](https://github.com/cloudflare/partykit/tree/main/packages/y-partyserver) does not re-evaluate the `params` function when reconnecting after a WebSocket close. This means dynamic auth tokens go stale after the first disconnect.

`partysocket`'s `PartySocket` handles this correctly — it re-evaluates the `query` function on every reconnect.

## Run

```bash
npm install
npm run repro
```

Requires Node.js 18+.

## What happens

Both tests pass a **function** that returns an incrementing token (`fresh-token-v1`, `fresh-token-v2`, ...). A local WebSocket server accepts connections, logs the token it received, then closes the connection after 1 second. The client reconnects automatically.

**y-partyserver** calls `params()` once on initial connect, bakes the result into `this.url` as a string, and every reconnect reuses that stale string:

```
[y-partyserver +0.0s] params() called → returning "fresh-token-v1"
[y-partyserver server +0.0s] received connection with token=fresh-token-v1
[y-partyserver server +1.0s] server closes connection
[y-partyserver +1.0s] disconnected — will reconnect...
[y-partyserver +1.1s] reconnecting with token=fresh-token-v1 (params was NOT re-called)
[y-partyserver server +1.1s] received connection with token=fresh-token-v1
[y-partyserver server +2.1s] server closes connection
[y-partyserver +2.1s] disconnected — will reconnect...
[y-partyserver +2.2s] reconnecting with token=fresh-token-v1 (params was NOT re-called)
  ...
```

**partysocket** re-evaluates `query()` on every reconnect and gets a fresh token:

```
[partysocket +0.0s] query() called → returning "fresh-token-v1"
[partysocket server +0.0s] received connection with token=fresh-token-v1
[partysocket server +1.0s] server closes connection
[partysocket +1.0s] disconnected — will reconnect...
[partysocket +1.1s] query() called → returning "fresh-token-v2"
[partysocket server +1.1s] received connection with token=fresh-token-v2
[partysocket server +2.1s] server closes connection
[partysocket +2.1s] disconnected — will reconnect...
[partysocket +2.2s] query() called → returning "fresh-token-v3"
  ...
```

## Root cause

`YProvider.connect()` correctly evaluates `params`:

```javascript
// y-partyserver/dist/provider/index.js ~L430
async connect() {
  const nextParams =
    typeof this.#params === "function"
      ? await this.#params()
      : this.#params;
  // ... builds URL from nextParams ...
  this.url = nextUrl.toString(); // baked into string
  super.connect(); // → setupWS(this)
}
```

But the close handler in the inherited `setupWS()` reconnects by calling `setupWS` directly, bypassing `YProvider.connect()`:

```javascript
// ~L142
websocket.addEventListener("close", (event) => {
  // ...
  setTimeout(setupWS, backoff, provider);
});
```

And `setupWS` reads `provider.url` as-is:

```javascript
// ~L101
const websocket = new provider._WS(provider.url); // stale URL
```

So the reconnect path is: `close` → `setupWS()` → reads stale `provider.url` — `YProvider.connect()` is never called again, so `this.#params` is never re-evaluated.

### Why partysocket works

`partysocket` stores the query as a **function reference** and re-evaluates it on every reconnect:

```javascript
// partysocket: _handleClose → _connect() → _getNextUrl()
_getNextUrl(urlProvider) {
  if (typeof urlProvider === "function") {
    return urlProvider(); // called fresh on every attempt
  }
}
```

The architectural difference: `partysocket` stores a function and calls it per-attempt. `y-partyserver` evaluates the function once in `connect()`, stores a string in `this.url`, and the inherited reconnect loop reads that string forever.

## Impact

Any application passing dynamic auth tokens via `params` will fail to reconnect after token expiry. The provider enters an infinite reconnect loop sending an expired token, but from the client's perspective it just looks like the server is unreachable.

## Versions

- y-partyserver: 2.1.3 (latest as of 2026-03-28)
- partysocket: 1.1.16
