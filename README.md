# Chemsou Prime — إدارة توزيع الطرود والمستودع

An Arabic (RTL), mobile-first PWA for one warehouse and several delivery distributors. The whole system is keyed on the **Tracking Number**.

## Stack

| Part | Choice | Why |
|---|---|---|
| Server | Node.js ≥ 22.5 + Express 4 | Only two runtime dependencies (`express`, `html5-qrcode`) |
| Database | SQLite (built-in `node:sqlite`), WAL mode | One file, real transactions, constraints and triggers, no separate DB server |
| Realtime | Server-Sent Events (`/api/stream`) | Pushes changes to every open phone; reconnects automatically |
| Frontend | Plain ES modules, no build step | Installable PWA, works on any Android Chrome |
| Scanner | `html5-qrcode` 2.3.8 (ZXing), using the native `BarcodeDetector` when the phone has one | Rear camera, continuous scanning, flashlight |

## Run

```bash
npm install
npm start            # http://localhost:3000
```

On first start the server creates the admin account and the four distributor accounts (هشام `hisham`, شمسو `shamsou`, أيوب `ayoub`, عبد الإله `abdelilah`). It **prints their temporary passwords once** in the console. Every account must change its password at first login. To choose the admin credentials yourself, set `ADMIN_USERNAME` and `ADMIN_PASSWORD`.

Environment variables: `PORT` (3000), `DATA_DIR` (`./data`), `TIMEZONE` (`Africa/Algiers`; changeable later in الإعدادات), `COOKIE_SECURE=1` (set this behind HTTPS).

Docker: `docker build -t chemsou . && docker run -p 3000:3000 -v chemsou-data:/data -e COOKIE_SECURE=1 chemsou`

### ⚠️ HTTPS is mandatory for the camera on phones

Android Chrome only allows camera access on `https://` (or on `localhost`). Deploy behind a TLS reverse proxy (Caddy, Nginx + Let's Encrypt, Cloudflare Tunnel…). Then open the site on the phone and choose **⋮ → Add to Home screen / Install app**.

Backup: copy `data/chemsou.db` (or use `sqlite3 data/chemsou.db ".backup backup.db"` while the server is running).

## Status model

| Status | Meaning | Physical custody |
|---|---|---|
| `IN_WAREHOUSE` | In the warehouse, never assigned | Warehouse |
| `ASSIGNED` | Assigned, not yet updated | Distributor |
| `DELIVERED` | Delivered | Customer (final) |
| `CANCELLED` | Distributor reported a cancellation | **Distributor** |
| `RETURN_PENDING` | Distributor declared a return | **Distributor** |
| `RETURNED_TO_WAREHOUSE` | Admin confirmed physical receipt (RECEIVER) | Warehouse |
| `UNACCOUNTED` | Admin flagged it during reconciliation (never automatic) | Unknown |

Allowed transitions are stored in the `status_transitions` table, and a trigger rejects any other transition, even from raw SQL. A CHECK constraint ties each status to its custody. History tables (`parcel_events`, `assignments`, `warehouse_receipts`, `daily_closings`, `audit_log`) cannot be updated or deleted. Parcels cannot be deleted, and a parcel's tracking number cannot change.

**Reconciliation:** for every distributor and day, `Assigned = Delivered + Returned to warehouse + Outstanding + Unaccounted`, where `Outstanding = not updated + cancelled + return pending`. A cancellation is a status, not a second deduction. Reports are rebuilt from the event log *as of the end of the selected day*, so earlier days stay correct. Closing a day stores an immutable snapshot.

## Security

- Passwords are hashed with scrypt. Sessions use a random 256-bit token stored only as a SHA-256 hash, sent in an `HttpOnly` + `SameSite=Strict` cookie. Sessions expire after 14 days.
- Login is locked for 5 minutes after 5 failed attempts per username and IP.
- Every `/api/admin/*` route requires the ADMIN role. Every `/api/my/*` route is scoped to the distributor in the session; any distributor id sent by the client is ignored. Admin users get a 403 from the distributor API.
- A distributor who scans or requests someone else's parcel gets 403 `NOT_YOURS` without the other owner's name, and the attempt is audit-logged.
- Realtime events are filtered per user: distributors only receive their own events.
- Write requests must be `application/json` (CSRF defence). Strict Content-Security-Policy. All UI text is set via `textContent`, so there is no `innerHTML` injection path.
- Deactivating a distributor or resetting their password ends their sessions immediately.

> The original spec mentions "row-level security". SQLite has no RLS, so the equivalent is enforced in the single server-side data layer (`server/core.js`), which is the only code that touches the database. The browser never talks to the database directly.

## Offline behaviour (distributor phones)

- An offline banner appears, and the last copy of *their own* parcels is shown.
- If an action is pressed offline, it is stored on the phone with an idempotency key and displayed as **"بانتظار المزامنة — غير محفوظة في الخادم بعد"**. It is never shown as saved.
- On reconnect the queue is sent. The server re-checks ownership and status, so an offline action can never bypass the rules. Replaying the same key never creates a duplicate. Rejected actions are shown to the distributor with the reason.
- Admin operations (assignment, RECEIVER) require a connection. The RECEIVER scan list is kept on the device until the admin confirms the session.

## Tests

```bash
npm test                 # 18 tests: full 200-parcel scenario, permissions, DB integrity, HTTP security, SSE scoping
CHROME_PATH=/path/to/chrome npm run test:e2e   # 27 real-browser checks (below)
```

The browser test starts the real server with the 200-parcel demo data. It feeds **real Code 128 barcode video** to Chromium's camera through `--use-file-for-fake-video-capture`, so the full camera → decoder → API pipeline runs. It checks: continuous admin scanning with no duplicate assignments, distributor scan of an own parcel vs another distributor's parcel, the three action buttons, delivery, the offline queue and sync, RECEIVER, the reconciled daily report, RTL, and access control. Demo data only: `DATA_DIR=/tmp/demo npm run seed:demo` (refuses to overwrite an existing DB).

### Not verifiable in the build environment — test on a real phone

- Scanning printed labels with a real Android rear camera (focus, glare, small or damaged barcodes). The decode pipeline is tested with a simulated camera only.
- The flashlight (depends on the phone's camera driver).
- Sound and vibration feedback.
- PWA install prompt and home-screen launch.
