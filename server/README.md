# Mk-server (MikroTik Tenant Gateway)

Backend API gateway for managing multi-tenant MikroTik routers over WireGuard tunnels, including hotspot provisioning, voucher/profile management, revenue tracking, user subscriptions, and admin operations.

---

## How It Works

1. **Startup ([`src/server.ts`](src/server.ts))**:
   - Loads environment variables via `dotenv` and registers global `uncaughtException` / `unhandledRejection` handlers (safely ignoring `node-routeros` `UNKNOWNREPLY` / `!empty` quirks; exiting on other uncaught errors so PM2 restarts cleanly).
   - Initializes WireGuard server keys (`ensureKeys()`).
   - Loads all routers from Supabase (`loadRoutersFromSupabase()`), starts Supabase realtime/refresh watchers (`watchSupabaseRouters()`, `startRouterRefreshPoller()`), and starts background pollers (`startRevenuePoller()`, `startStatusPoller()`).
   - Starts the HTTP server on `process.env.PORT || 3000`.

2. **Request Pipeline ([`src/app.ts`](src/app.ts))**:
   - Configures JSON body parsing, CORS (`ALLOWED_ORIGINS` or `*.mikman.net`), and optional dev request logging (`ENABLE_LOGS=true`).
   - Mounts `/api/admin` first using its own admin key/email auth middleware.
   - Applies [`authMiddleware`](src/modules/auth/auth.middleware.ts) to all remaining `/api/*` routes:
     - Supports admin key override (`x-admin-key` / `x-admin-password` / `Bearer`).
     - Otherwise verifies the Supabase JWT (`getUserFromToken`), checks user approval & subscription expiry (`checkUserApprovalWithCache`), and allows a small allowlist of onboarding paths (`/api/users/register`, `/api/users/set-password-flag`, `/api/users/subscription-history`, `/api/users/plans`) before approval.
   - Mounts feature routers (`/api/routers`, `/api`, `/api/users`) with per-router ownership checks via [`router.middleware.ts`](src/modules/routers/router.middleware.ts).

3. **Router & Background Architecture**:
   - **WireGuard**: Routers connect to the VPS over WireGuard (`wg-api`). The server manages peer configs and keys via `wireguard.service.ts`.
   - **MikroTik REST API**: Commands to routers go through `mikrotik.api.ts` (`internalRouterFetch`) over the router's WireGuard/tunnel IP.
   - **Hotspot Provisioning**: Pushing hotspot portal files to a router uses `cleanup_router.py` (SSH cleanup) and `upload_hotspot.py` (legacy SCP upload of `hotspot/`).
   - **Revenue & Status Polling**: Background pollers periodically query routers for status telemetry and hotspot revenue records, caching results in-memory and persisting revenue to SQLite (`data/revenue.db`) / Supabase.

---

## Project Structure & File Reference

### Root & Config
| File | Purpose |
| :--- | :--- |
| [`package.json`](package.json) | Dependencies (`express`, `@supabase/supabase-js`, `sqlite3`, `cors`, `ws`) and scripts (`build`, `dev`, `start`, `deploy`, `status`, `logs`, `wg`). |
| [`tsconfig.json`](tsconfig.json) | TypeScript config (`rootDir: "./src"`, `outDir: "./dist"`, `target: "ES2022"`, `CommonJS`). |
| [`ecosystem.config.js`](ecosystem.config.js) | PM2 process config running `dist/server.js` as `mk-server`. |
| [`nodemon.json`](nodemon.json) | Watches `src/` for dev restarts, ignoring `data/`, `dist/`, `*.db*`, `*.key`. |
| [`scripts/generate-deployment-info.js`](scripts/generate-deployment-info.js) | Build-time script that writes git commit/deploy metadata into `deployment-info.json` and `dist/deployment-info.json`. |
| [`cleanup_router.py`](cleanup_router.py) | `pexpect` SSH helper that removes existing `/hotspot` files on a MikroTik router before upload. |
| [`upload_hotspot.py`](upload_hotspot.py) | `pexpect` SCP (`-O -C`) helper that uploads `hotspot/` templates to a MikroTik router. |
| [`hotspot/`](hotspot/) | Static HTML/CSS/JS/XML captive portal templates pushed to MikroTik routers. |
| [`data/`](data/) | Local runtime storage (`revenue.db`, `router_branding.json`, `status_history.db`). |

---

### `src/` Core
| File | Purpose |
| :--- | :--- |
| [`src/server.ts`](src/server.ts) | Process entry point: error handlers, WireGuard key init, Supabase router loading, background pollers, and HTTP server listen. |
| [`src/app.ts`](src/app.ts) | Express app setup: middleware, CORS, `/api/admin` mount, `authMiddleware`, and feature route mounting. |

---

### `src/modules/` (Feature Modules)

#### `auth/`
| File | Purpose |
| :--- | :--- |
| [`auth.middleware.ts`](src/modules/auth/auth.middleware.ts) | Validates admin key headers or Supabase Bearer JWTs, enforces user approval and subscription expiry checks. |

#### `admin/`
| File | Purpose |
| :--- | :--- |
| [`admin.routes.ts`](src/modules/admin/admin.routes.ts) | Admin-only `/api/admin/*` endpoints: login, VPS & system stats, user listing/approval/top-up/deletion, router overview, plan config CRUD, subscription history, diagnostics, and manual revenue poll trigger. |

#### `users/`
| File | Purpose |
| :--- | :--- |
| [`users.routes.ts`](src/modules/users/users.routes.ts) | User endpoints under `/api/users`: `GET /plans`, `POST /set-password-flag`, `POST /register`, and `GET /subscription-history`. |
| [`plans.service.ts`](src/modules/users/plans.service.ts) | Plan definitions, lookup, and runtime plan configuration updates (`getAllPlans`, `getPlanConfig`, `updatePlanConfig`). |

#### `routers/`
| File | Purpose |
| :--- | :--- |
| [`routers.routes.ts`](src/modules/routers/routers.routes.ts) | Router endpoints under `/api/routers`: status, history, cloud profiles, provisioning (hotspot server, Wi-Fi SSID, hotspot files, timezone), profile update/delete, revenue, interfaces, and NAT port-forwards. |
| [`routers.controller.ts`](src/modules/routers/routers.controller.ts) | Request handlers for router status, network clients, hotspot file upload jobs, provisioning, router CRUD, interfaces, and port forwarding. |
| [`router.middleware.ts`](src/modules/routers/router.middleware.ts) | `routerOwnership` middleware verifying that `req.user` owns the requested `:id` router (or is admin). |
| [`router.store.ts`](src/modules/routers/router.store.ts) | In-memory router registry synced with Supabase (`loadRoutersFromSupabase`, `watchSupabaseRouters`, `startRouterRefreshPoller`, `findRouter`, `getAllRouters`, `deleteRouterCompletely`). |
| [`router.status.ts`](src/modules/routers/router.status.ts) | Live router health/status fetching and caching (`getOrFetchRouterStatus`, `checkRouterStatus`). |
| [`router.branding.ts`](src/modules/routers/router.branding.ts) | Persists and enriches custom per-router hotspot/print branding metadata in `data/router_branding.json`. |
| [`status.poller.ts`](src/modules/routers/status.poller.ts) | Periodic background poller that checks router status across all registered routers. |
| [`history.db.ts`](src/modules/routers/history.db.ts) | Disabled no-op stub for SQLite status history (returns `0` / `[]` for performance). |

#### `hotspot/`
| File | Purpose |
| :--- | :--- |
| [`hotspot.routes.ts`](src/modules/hotspot/hotspot.routes.ts) | Hotspot user, profile, IP-binding, and client-info endpoints under `/api/routers/:id/...`. |
| [`mikrotik.routes.ts`](src/modules/hotspot/mikrotik.routes.ts) | Voucher and network-client endpoints under `/api/routers/:id/...` (create/delete/enable vouchers, jobs, records, batches). |
| [`hotspot.controller.ts`](src/modules/hotspot/hotspot.controller.ts) | Handlers for active hotspot users, IP bindings, and connected client info. |
| [`profile.controller.ts`](src/modules/hotspot/profile.controller.ts) | Handlers for MikroTik hotspot user profiles and syncing profile scripts across routers. |
| [`voucher.controller.ts`](src/modules/hotspot/voucher.controller.ts) | Handlers for voucher batch creation, deletion, enabling, job status, and audit records. |
| [`hotspot.utils.ts`](src/modules/hotspot/hotspot.utils.ts) | Helpers for RouterOS profile script generation, profile normalization, price badges, and comment/date metadata parsing. |
| [`mikrotik.api.ts`](src/modules/hotspot/mikrotik.api.ts) | `internalRouterFetch` client for talking to MikroTik RouterOS REST APIs over WireGuard. |

#### `revenue/`
| File | Purpose |
| :--- | :--- |
| [`revenue.controller.ts`](src/modules/revenue/revenue.controller.ts) | Handlers for `GET /api/routers/:id/revenue` and `GET /api/routers/:id/revenue-stats`. |
| [`revenue.poller.ts`](src/modules/revenue/revenue.poller.ts) | Background poller that collects hotspot sales/revenue metadata from routers and saves batches. |
| [`revenue.db.ts`](src/modules/revenue/revenue.db.ts) | SQLite persistence (`data/revenue.db`) for revenue records and aggregated stats. |

#### `wireguard/`
| File | Purpose |
| :--- | :--- |
| [`wireguard.routes.ts`](src/modules/wireguard/wireguard.routes.ts) | WireGuard endpoints: provisioning script generation, user VPN config, peer status, and peer deletion. |
| [`wireguard.controller.ts`](src/modules/wireguard/wireguard.controller.ts) | Handlers for generating RouterOS WireGuard provisioning scripts and managing user VPN peers. |
| [`wireguard.service.ts`](src/modules/wireguard/wireguard.service.ts) | Server key management (`wg_private.key`, `wg_public.key`) and `wg` CLI tunnel/peer lifecycle (`ensureKeys`, `ensureRemoteTunnels`, `teardownTunnel`, `pruneStaleTunnels`). |

---

### `src/shared/`
| File | Purpose |
| :--- | :--- |
| [`supabase.ts`](src/shared/supabase.ts) | Supabase service-role client and shared data helpers (auth token verification, user approval cache, router rows, audit logs, subscription history, and revenue delegation). |
| [`cache.ts`](src/shared/cache.ts) | Bounded (`MAX_CACHE_ENTRIES = 10000`) in-memory TTL cache with periodic expiry cleanup and router cache invalidation helpers. |
| [`utils.ts`](src/shared/utils.ts) | Shared formatting/parsing helpers (`formatUptime`, `extractTemperature`). |
| [`types.ts`](src/shared/types.ts) | Core TypeScript interfaces (`Router`, `SupabaseRouterRow`, `User`, `PlanConfig`, `DeploymentInfo`, `AdminStats`, `AuthenticatedRequest`, etc.). |

---

## Common Commands

```bash
npm run dev      # Run locally with tsx watch on src/server.ts
npm run build    # Generate deployment-info.json, compile TypeScript to dist/, copy hotspot/ & .py scripts
npm start        # Run compiled dist/server.js
npm run deploy   # Rsync to racknerd:/opt/mk-server, build, and restart PM2
```
