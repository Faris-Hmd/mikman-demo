# Status Poller Failure Analysis & Resolution Plan

> [!IMPORTANT]
> **Server Deployment Context**: The backend server runs on a **VPS** (remote environment), NOT on the local developer machine. Local inspection commands (`ps`, process checks) should not be performed locally.

---

## Executive Summary

The `statusPoller` service in `Mk-server` (`lib/statusPoller.js`) is responsible for executing background telemetry sweeps every 2 minutes across all configured MikroTik routers and writing snapshots to the SQLite status database (`historyDatabase.js`). 

Over time on the VPS, the poller appears to stop updating status records. Our deep code audit revealed **6 critical architectural & concurrency flaws** that cause the poller to freeze, fail database writes, or pile up concurrent sweeps.

---

## Identified Root Causes

### 1. Lack of Re-entrancy Lock (`isPolling` Guard)
* **Location**: `lib/statusPoller.js`
* **Issue**: `setInterval(pollAllRouters, 120000)` fires `pollAllRouters()` unconditionally every 2 minutes. If a sweep takes longer than 120 seconds due to network latency, VPN re-keying, or slow router responses, a new sweep starts while the previous one is still executing.
* **Impact**: Overlapping sweeps accumulate over time, resulting in socket depletion, memory bloat, and severe SQLite write contention.

---

### 2. SQLite Database Locking (`SQLITE_BUSY: database is locked`)
* **Location**: `lib/historyDatabase.js`
* **Issue**: SQLite is initialized without configuring a busy timeout (`busyTimeout`) or enabling **WAL (Write-Ahead Logging)** mode. Default SQLite journal mode fails immediately when concurrent writes/reads occur.
* **Impact**: When the poller attempts to save status history while the dashboard API (`getLatestAllRouterStatus`) or another concurrent poller sweep is querying SQLite, SQLite rejects with `SQLITE_BUSY`. The fallback save attempt in `statusPoller.js` also fails with the same error, dropping telemetry data.

---

### 3. Frequent Table Pruning Locking the Database
* **Location**: `lib/statusPoller.js` & `lib/historyDatabase.js`
* **Issue**: `pruneOldStatusHistory(7)` (`DELETE FROM router_status_history WHERE recorded_at < ?`) runs at the end of **every single 2-minute status sweep**.
* **Impact**: Running heavy row deletion operations on SQLite every 2 minutes locks the database file exclusively, causing all concurrent status inserts from active routers to throw `SQLITE_BUSY`.

---

### 4. Excessive Per-Router Timeout Accumulation inside `Promise.all`
* **Location**: `lib/statusPoller.js` & `lib/routerStatus.js`
* **Issue**: `checkRouterStatus(router)` executes up to **8 sequential REST API calls** (`/system/identity`, `/system/resource`, `/system/health`, `/interface`, `/ip/hotspot/active`, `/system/clock`, `/interface/wireless`, `/interface/wifi`). Each call allows 5 seconds timeout + retry delay (~11.5s).
* **Impact**: If a single router is flapping or semi-unreachable, checking that router takes up to **90 seconds**. If multiple routers flap simultaneously, total sweep time easily exceeds 2 minutes, hanging `Promise.all` indefinitely.

---

### 5. Heavy SQLite Group-By Subqueries on Dashboard Calls
* **Location**: `lib/historyDatabase.js` (`getLatestAllRouterStatus`)
* **Issue**: The query uses `GROUP BY router_id` and `MAX(recorded_at)` across the entire table without explicit index optimization for `(router_id, recorded_at DESC)`.
* **Impact**: As the history table grows (thousands of rows per week), every frontend dashboard request performs a full table scan, locking SQLite while the background poller tries to write.

---

### 6. Cache Invalidation Silence
* **Location**: `lib/statusPoller.js`
* **Issue**: `pollAllRouters()` gets router configurations from `getAllRouters()` (`cache.get('routers:all')`). If Supabase fails to initialize or cache is cleared, `getAllRouters()` returns `[]`, causing the poller to log `No routers configured. Skipping poll.` and skip telemetry without attempting to reload router definitions.

---

## Recommended Code Fixes

### Fix 1: Add Re-entrancy Lock (`isPolling` Flag) in `lib/statusPoller.js`
Prevent new sweeps from starting if a sweep is already running.

```js
let isPolling = false;

async function pollAllRouters() {
    if (isPolling) {
        console.warn(`[StatusPoller] Previous sweep still in progress. Skipping cycle.`);
        return;
    }
    isPolling = true;
    try {
        // ... sweep logic ...
    } finally {
        isPolling = false;
    }
}
```

---

### Fix 2: Enable WAL Mode & Busy Timeout in `lib/historyDatabase.js`
Configure SQLite to allow concurrent readers and writers without instant locking errors.

```js
const db = new sqlite3.Database(dbPath, (err) => {
    if (err) {
        console.error('❌ [SQLite] Failed to open SQLite status history database:', err.message);
    } else {
        console.log('🟢 [SQLite] Connected to SQLite status history database.');
        // Enable WAL mode & 5-second busy timeout for concurrent access
        db.run('PRAGMA journal_mode = WAL;');
        db.configure('busyTimeout', 5000);
        initializeDatabase();
    }
});
```

---

### Fix 3: Reduce Table Pruning Frequency
Prune history once per day (or every 12 hours) instead of every 2 minutes.

```js
// Schedule pruning once every 24 hours instead of during every 2-minute sweep
setInterval(async () => {
    try {
        await pruneOldStatusHistory(7);
    } catch (pruneErr) {
        console.error(`[StatusPoller] Daily pruning error:`, pruneErr.message);
    }
}, 24 * 60 * 60 * 1000);
```

---

### Fix 4: Add Per-Router Hard Timeout Wrapper
Wrap each router status check with a hard 15-second timeout so no single router can hang the background sweep.

```js
const withTimeout = (promise, ms) => 
    Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`Timeout after ${ms}ms`)), ms))
    ]);

// Usage inside pollAllRouters:
const details = await withTimeout(checkRouterStatus(router), 15000);
```

---

### Fix 5: Optimize `getLatestAllRouterStatus` Query
Rewrite the SQL query to utilize window functions or index-backed queries.

```sql
SELECT router_id, cpu_load, total_memory, free_memory, active_users, temperature, online, uptime_display, recorded_at
FROM (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY router_id ORDER BY id DESC) as rn
    FROM router_status_history
) WHERE rn = 1;
```

---

## Verification & Deployment Steps (on VPS)

1. Apply the fixes in `lib/statusPoller.js` and `lib/historyDatabase.js`.
2. Commit and push code changes to the repository.
3. Pull the updated code on the VPS server and restart the server process (`pm2 restart` or `systemctl restart`).
4. Monitor server logs on VPS (`journalctl` / `pm2 logs`) to verify output:
   `🟢 [StatusPoller] 2-minute background status poller initialized.`
   `[StatusPoller] Finished background status sweep.`
