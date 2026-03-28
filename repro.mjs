/**
 * Minimal reproduction: y-partyserver YProvider does not re-evaluate
 * `params` function on reconnect after WebSocket close.
 *
 * Expected: params function called on every reconnect (like partysocket)
 * Actual:   params function called once; reconnects reuse stale URL
 *
 * Run: npm install && npm run repro
 */

import { WebSocketServer } from "ws";
import { Doc } from "yjs";

const { default: YPartyServerProvider } = await import(
  "y-partyserver/provider"
);
const { default: PartySocket } = await import("partysocket");
const { default: WebSocket } = await import("ws");

// -- Config --
const PORT_YPROVIDER = 9876;
const PORT_PARTYSOCKET = 9877;
const CLOSE_AFTER_MS = 1000;
const TEST_DURATION_MS = 5000;

// ============================================================
// Shared: create a WebSocket server that logs tokens and closes
// ============================================================
function createServer(port, label) {
  const log = [];
  let t0;
  const ts = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;
  const wss = new WebSocketServer({ port });

  wss.on("connection", (ws, req) => {
    const url = new URL(req.url, `http://localhost:${port}`);
    const token = url.searchParams.get("token");
    log.push({ token, url: req.url, time: ts() });
    console.log(`  [${label} server ${ts()}] received connection with token=${token}`);

    setTimeout(() => {
      if (ws.readyState === ws.OPEN) {
        console.log(`  [${label} server ${ts()}] server closes connection`);
        ws.close(1000, "closed");
      }
    }, CLOSE_AFTER_MS);
  });

  return { wss, log, setT0: (t) => { t0 = t; } };
}

function runTest(label, setup) {
  return new Promise((resolve) => {
    const { wss, log, setT0 } = createServer(
      label === "y-partyserver" ? PORT_YPROVIDER : PORT_PARTYSOCKET,
      label
    );
    const t0 = Date.now();
    setT0(t0);
    const ts = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;

    const { paramsCallCount, cleanup } = setup(ts);

    setTimeout(() => {
      cleanup();
      wss.close();
      resolve({ label, log, paramsCallCount: paramsCallCount() });
    }, TEST_DURATION_MS);
  });
}

// ============================================================
// Test 1: y-partyserver YProvider (BUG)
// ============================================================
console.log("━".repeat(60));
console.log("TEST 1: y-partyserver YProvider");
console.log("━".repeat(60));

const ypResult = await runTest("y-partyserver", (ts) => {
  let callCount = 0;
  const doc = new Doc();

  let wsAttempt = 0;
  class TrackedWebSocket extends WebSocket {
    constructor(url, ...args) {
      wsAttempt++;
      const parsed = new URL(url);
      const token = parsed.searchParams.get("token");
      const isReconnect = wsAttempt > 1;
      if (isReconnect) {
        console.log(`  [y-partyserver ${ts()}] reconnecting with token=${token} (params was NOT re-called)`);
      }
      super(url, ...args);
    }
  }

  const provider = new YPartyServerProvider(
    `localhost:${PORT_YPROVIDER}`,
    "test-room",
    doc,
    {
      params: async () => {
        callCount++;
        const token = `fresh-token-v${callCount}`;
        console.log(`  [y-partyserver ${ts()}] params() called → returning "${token}"`);
        return { token };
      },
      connect: false,
      WebSocketPolyfill: TrackedWebSocket,
    }
  );

  provider.on("status", ({ status }) => {
    if (status === "disconnected") {
      console.log(`  [y-partyserver ${ts()}] disconnected — will reconnect...`);
    }
  });

  console.log(`  [y-partyserver ${ts()}] connecting...\n`);
  provider.connect();

  return {
    paramsCallCount: () => callCount,
    cleanup: () => { provider.disconnect(); provider.destroy(); },
  };
});

// ============================================================
// Test 2: partysocket PartySocket (WORKS)
// ============================================================
console.log("\n" + "━".repeat(60));
console.log("TEST 2: partysocket PartySocket");
console.log("━".repeat(60));

const psResult = await runTest("partysocket", (ts) => {
  let callCount = 0;

  const partySocket = new PartySocket({
    host: `localhost:${PORT_PARTYSOCKET}`,
    room: "test-room",
    party: "main",
    query: async () => {
      callCount++;
      const token = `fresh-token-v${callCount}`;
      console.log(`  [partysocket ${ts()}] query() called → returning "${token}"`);
      return { token };
    },
    WebSocket,
    // Keep backoff short so we get ~5 reconnects in the test window
    minReconnectionDelay: 100,
    maxReconnectionDelay: 200,
  });

  partySocket.addEventListener("close", (e) => {
    console.log(`  [partysocket ${ts()}] disconnected — will reconnect...`);
  });

  console.log(`  [partysocket ${ts()}] connecting...\n`);

  return {
    paramsCallCount: () => callCount,
    cleanup: () => { partySocket.close(); },
  };
});

// ============================================================
// Report
// ============================================================
console.log("\n" + "═".repeat(60));
console.log("RESULTS");
console.log("═".repeat(60));

for (const r of [ypResult, psResult]) {
  const fnName = r.label === "y-partyserver" ? "params()" : "query()";
  console.log(`\n${r.label}:`);
  console.log(`  ${fnName} called: ${r.paramsCallCount} time(s)`);
  console.log(`  connections:     ${r.log.length}`);
  r.log.forEach((c, i) => console.log(`    #${i + 1} [${c.time}] token=${c.token}`));
}

const ypStale = ypResult.log.length > 1 && ypResult.log.every((c) => c.token === ypResult.log[0].token);
const psFresh = psResult.log.length > 1 && !psResult.log.every((c) => c.token === psResult.log[0].token);

console.log("\n" + "─".repeat(60));
if (ypStale) {
  console.log("❌ y-partyserver: STALE — params() called once, all reconnects reused same token");
} else if (ypResult.log.length <= 1) {
  console.log("⚠️  y-partyserver: only 1 connection, increase TEST_DURATION_MS");
} else {
  console.log("✅ y-partyserver: FRESH — params() re-evaluated on reconnect");
}

if (psFresh) {
  console.log("✅ partysocket:   FRESH — query() re-evaluated on reconnect");
} else if (psResult.log.length <= 1) {
  console.log("⚠️  partysocket: only 1 connection, increase TEST_DURATION_MS");
} else {
  console.log("❌ partysocket: STALE — query() not re-evaluated");
}
console.log("─".repeat(60));

process.exit(0);
