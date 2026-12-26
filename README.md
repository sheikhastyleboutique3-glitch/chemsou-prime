# Chemsou Prime — إدارة توزيع الطرود والمستودع

An Arabic (RTL), mobile-first PWA for one warehouse and several delivery distributors. The whole system is keyed on the **Tracking Number**.

## Stack

| Part | Choice | Why |
|---|---|---|
| Server | Node.js ≥ 20 + Express 4 | Small dependency set (`express`, `pg`, `@electric-sql/pglite`, `html5-qrcode`) |
| Database | PostgreSQL: Neon in production (`DATABASE_URL`), embedded PGlite locally and in tests | Real transactions, row locks, constraints and triggers; same SQL everywhere |
| Realtime | Server-Sent Events (`/api/stream`) | Pushes changes to every open phone; reconnects automatically |
| Frontend | Plain ES modules, no build step | Installable PWA, works on any Android Chrome |
| Scanner | `html5-qrcode` 2.3.8 (ZXing), using the native `BarcodeDetector` when the phone has one | Rear camera, continuous scanning, flashlight |

## Deploy for free (Render + Neon + GitHub)

1. **Neon (database).** Sign in at [neon.tech](https://neon.tech) with GitHub → *Create project* (region **Europe (Frankfurt)**) → *Connect* → copy the connection string (`postgresql://…?sslmode=require`).
2. **Render (server).** Sign in at [render.com](https://render.com) with GitHub → *New* → *Blueprint* → choose this repository. Render reads `render.yaml` and asks for:
   - `DATABASE_URL`: paste the Neon string.
   - `ADMIN_PASSWORD`: choose the admin password (8+ characters). The admin username is `admin`.
3. Wait for the deploy, then open `https://chemsou-prime.onrender.com` (Render shows the exact address). Every push to `main` redeploys automatically. Data is never touched by redeploys.
4. **Distributor passwords.** They are printed once in the Render *Logs* on first start. Or log in as admin → الموزعون → choose a distributor → *إعادة تعيين كلمة المرور*.
5. **Android APK.** GitHub → *Actions* → **Build Android APK** → *Run workflow* (enter the Render address if it differs) → when finished, open *Releases* and download `chemsou-prime-N.apk` on the phone. Android asks once to allow installing from this source.

Free-tier limits:
- **Render** sleeps after 15 minutes without traffic, and the first request after that takes about 1 minute. Nothing is lost when it sleeps, because the data lives in Neon.
- **Neon free** gives 0.5 GB of storage.
- **The APK is debug-signed.** If you install a newer APK build, uninstall the old app first. You rarely need to, because the app loads the live server, so server updates reach phones automatically.

## Run locally

```bash
npm install
npm start            # http://localhost:3000, data in ./data/pg (embedded PGlite) unless DATABASE_URL is set
```

On first start the server creates the admin account and the four distributor accounts (هشام `hisham`, شمسو `shamsou`, أيوب `ayoub`, عبد الإله `abdelilah`). It **prints their temporary passwords once** in the console. Every account must change its password at first login. `ADMIN_USERNAME` / `ADMIN_PASSWORD` choose the admin credentials.

Environment variables: `DATABASE_URL` (Postgres; omit for embedded PGlite), `PORT` (3000), `DATA_DIR` (`./data`), `TIMEZONE` (`Africa/Algiers`; changeable in الإعدادات), `COOKIE_SECURE=1` (set automatically on Render).

### ⚠️ HTTPS is mandatory for the camera on phones

Android Chrome only allows camera access on `https://` (or `localhost`). Render provides HTTPS automatically.

Backup: in Neon, use *Branches* / point-in-time restore, or run `pg_dump "$DATABASE_URL" > backup.sql`.

## Daily workflow

1. **Open the day's session** (home screen → «فتح جلسة اليوم»). Warehouse intake, assignment and RECEIVER need an open session. Distributors are never blocked.
2. **إدخال للمستودع:** scan every parcel that arrives (camera, Bluetooth scanner, manual entry or paste). By default only parcels taken in can be assigned. On the assignment page, «⚡ إدخال وتوزيع مباشر» takes a new parcel in and assigns it in one scan; when it comes back, RECEIVER puts it into warehouse stock.
3. **توزيع:** choose a distributor and scan.
4. **Distributors** see their own parcels with status filters. They can act on one parcel, or select several (select all, scan, or manual entry), see how many are selected, and apply «تم التوصيل / تم الإلغاء / مرتجع» to all of them.
5. **RECEIVER:** scan each returned parcel: the scan itself is the receipt (no declaration from the distributor and no extra confirmation). Only a parcel of another distributor than the one selected, or an unaccounted one, waits for review. A receipt scanned by mistake can be undone.
6. **Close the session** to issue a numbered, permanent **Z report**: movements, stock at opening and closing, a per-distributor breakdown, parcels still out, and a per-status check that opening + in − out = closing.

Other features: filtered search (status, distributor / warehouse, date range, text) with CSV export; Bluetooth/USB keyboard-mode scanners (Arabic and AZERTY layouts handled); label printing (Code 128 + QR) on Bluetooth LE ESC/POS printers or system print; automatic app reload after each deploy, and an in-app notice when a newer APK is published.

## Corrections (admin)

- **Delete / edit an operation:** on the parcel page or in a distributor's activity, the latest operation of a parcel can be deleted (🗑) or, for delivered / cancelled / return, replaced by the correct one (✏️). Earlier operations: delete the later ones first. Each is confirmed in one window (red confirm / grey cancel), without password or reason; it is kept in the audit log. Deleted operations stay visible struck out and can be restored (↩). State, counters, reports and Z reports are rebuilt from the remaining operations; a closed Z report affected by a correction is marked «مُعدَّل» with its original numbers.
- **Distributors:** edit name and username; delete a distributor once nothing is left in their custody (their name stays in history).
- **Sessions:** the home screen shows counters for the open session only (starting from zero) plus parcels carried over. A session with no operations can be deleted; others can be hidden (and shown again).

## Notifications and updates

- **Notifications** (Android system notifications, the phone's default sound and vibration): the admin is notified of deliveries, cancellations and return declarations (bursts grouped per distributor). A distributor is notified of new parcels assigned to them, a parcel taken back to the warehouse, an admin correction on one of their operations, and their returns received at the warehouse. Each event can be turned off in «حسابي» / «الإعدادات». They arrive while the app is open or in the background; a fully closed app receives nothing until it is opened (that would need Firebase push).
- **Updates:** screens and features come from the server, so the app updates itself after every deploy. When a new APK is published, the app shows «تحديث»: it downloads the APK from GitHub Releases and opens Android's installer (one tap on «تثبيت»; the first time Android asks to allow installs from this app). «الإصدار والتحديثات» in «حسابي» / «الإعدادات» shows the installed version and checks for updates.

## Quick unlock (fingerprint / screen lock)

Android app only. After a password login the user can turn it on («حسابي»). The app is then locked at start and after a minute away until the fingerprint or the phone's screen lock is used. The server gives each phone a secret token (stored hashed, 90 days sliding, bound to the phone); on the phone it sits in the Android Keystore and is read only after the prompt succeeds. **Three wrong fingerprints** delete the token (phone and server), end the session and require the **password**; that password login turns quick unlock back on by itself. Password change/reset, deactivation or deletion revoke all tokens. PIN attempts inside Android's own prompt follow Android's limit.

At login the app also shows a window when a newer APK exists («تحديث الآن» / «لاحقاً»); the choice for later logins (ask / once a day / automatic / never) is in «حسابي».

## Chat and voice / video calls
- Admin <-> each distributor only; messages are never edited or deleted. Calls are logged in the conversation.
- Text with emoji, photos (camera / gallery, shrunk to JPEG on the phone, max 3 MB), voice messages (up to 5 min) and files (PDF, Word, Excel, text; max 8 MB). The server checks each file's real type from its bytes, stores it in Postgres (`chat_files`), and serves it only to that conversation. Total space is capped by `CHAT_FILES_MAX_MB` (default 250, Neon free has 0.5 GB).
- Calls use WebRTC over the internet (no phone credit). The server only relays small signalling messages; audio/video goes phone to phone.
- For reliable calls on mobile networks set a free TURN service in Render env vars: `CF_TURN_KEY_ID` + `CF_TURN_API_TOKEN` (Cloudflare Realtime TURN) or `METERED_APP` + `METERED_API_KEY`. Without it only STUN is used and some networks fail. Admin > Settings > Calls shows the state.
- Ringing works while the app is open or in the background; a fully closed app needs push notifications (not included).
- Android needs the microphone permission (APK #14 or newer).

## Push notifications (ringing and alerts while the app is closed)
Firebase Cloud Messaging, Android APK only. Setup (one time):
1. Firebase console: create a project, add an Android app with package `com.chemsouprime.app`, download `google-services.json`.
2. GitHub repo > Settings > Secrets > Actions: secret `GOOGLE_SERVICES_JSON` = the whole file. Rebuild the APK (push to main touching `android-app/` or run the workflow).
3. Firebase > Project settings > Service accounts > Generate new private key. Render > Environment: `FCM_SERVICE_ACCOUNT` = the whole JSON (or its base64).
4. Install the new APK and open it once; allow notifications. Admin > Settings shows the state.
Pushed: incoming calls (loud ring channel `cp-calls`, 40 s life; a missed call replaces the ring in the tray), chat messages, and the parcel events chosen in each user's notification settings. While the app is open the live connection shows them instead (no duplicates). Not included: a full-screen call screen over the lock screen, iOS, browser push.

## Long lists, selection and bulk actions
Parcel lists (distributor page, status lists, search results, session counters, the assign / receive / entry logs) show 25 / 50 / 100 / 200 per page with a search box inside the list. Rows can be ticked (also across pages, «تحديد الصفحة» / «تحديد الكل»); a bar at the bottom then offers the actions that apply: undo assignment, receive at the warehouse, mark unaccounted, found with the distributor / in the warehouse, delete the last operation (undo receipt / undo entry in the logs), print labels. One confirmation covers all; `POST /api/admin/bulk` runs the same rules as the one-by-one actions per parcel (100 per request), reports each refused parcel with its reason and writes one audit line per parcel. A live update keeps the page, search and ticks.

## How the reports are checked
`test/reports-audit.test.js` runs a seeded random mix of ~400 operations (assign, deliver, cancel, return, receive, unassign, unaccounted, delete / restore / correct, sessions closed and reopened, 13 days) and compares the dashboard, the Z report of every session, the daily report of every day, the CSV totals and each distributor's home numbers with numbers recounted independently from the raw operation log and the parcels table. Planted bugs (e.g. deleted operations still counted, wrong status bucket) make it fail. `e2e-reportscreens.js` checks that the numbers printed on the screens equal the server's.

## Tracking number format
New parcels (taken into the warehouse, or auto-registered by direct assignment) must look like `yal-XX00XX`: `yal-`, two letters, two digits, two letters, capital or small (`yal-LR78WA` = `YAL-lr78wa`). Anything else is refused with a message and nothing is created. Parcels that already exist in another format keep working everywhere (search, scan, assign, receive, deliver). `TRACKING_FORMAT=any` in the environment turns the check off (tests / emergencies).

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

> Permission checks live in the single server-side data layer (`server/core.js`), which is the only code that talks to the database. The browser never connects to the database, and the database credentials exist only on the server. Every write runs in one transaction and locks the parcel row (`SELECT … FOR UPDATE`), so two phones acting on the same parcel at the same moment cannot both succeed.

## Offline behaviour (distributor phones)

- An offline banner appears, and the last copy of *their own* parcels is shown.
- If an action is pressed offline, it is stored on the phone with an idempotency key and displayed as **"بانتظار المزامنة — غير محفوظة في الخادم بعد"**. It is never shown as saved.
- On reconnect the queue is sent. The server re-checks ownership and status, so an offline action can never bypass the rules. Replaying the same key never creates a duplicate. Rejected actions are shown to the distributor with the reason.
- Admin operations (assignment, RECEIVER) require a connection. The RECEIVER scan list is kept on the device until the admin confirms the session.

## Tests

```bash
npm test                 # 32 tests: full 200-parcel scenario, permissions, DB integrity, concurrency, HTTP security, SSE scoping, pg driver
CHROME_PATH=/path/to/chrome npm run test:e2e   # 27 real-browser checks (below)
CHROME_PATH=… node test/e2e/e2e-hw.js          # 33 checks: Bluetooth scanners, labels/printing, auto-update, multi-select
CHROME_PATH=… node test/e2e/e2e-flow.js        # 22 checks: sessions/Z report, intake-first, direct mode, filters, phone width
CHROME_PATH=… node test/e2e/e2e-edit.js        # 22 checks: delete/restore/edit operations, distributors, sessions
CHROME_PATH=… node test/e2e/e2e-nav.js         # 12 checks: back button, back key closes dialogs/camera
CHROME_PATH=… node test/e2e/e2e-chat.js        # 30 checks: chat live delivery/unread/ticks/privacy, real WebRTC audio+video calls (fake devices), decline/missed/busy, call log
CHROME_PATH=… node test/e2e/e2e-quick.js       # 52 checks: quick unlock (profile and admin settings), saved-session offer, old app shells, 3 strikes, relock, update window (with motion) and preferences
CHROME_PATH=… node test/e2e/e2e-export.js      # 13 checks: CSV/PDF downloads, PDF structure, Android share path
CHROME_PATH=… node test/e2e/e2e-counters.js    # 9 checks: every home / Z-report number opens a list of exactly the parcels it counts
CHROME_PATH=… node test/e2e/e2e-notify.js      # 18 checks: workflow notifications per role, grouping, settings, native channel
```

The browser test starts the real server with the 200-parcel demo data. It feeds **real Code 128 barcode video** to Chromium's camera through `--use-file-for-fake-video-capture`, so the full camera → decoder → API pipeline runs. It checks: continuous admin scanning with no duplicate assignments, distributor scan of an own parcel vs another distributor's parcel, the three action buttons, delivery, the offline queue and sync, RECEIVER, the reconciled daily report, RTL, and access control. Demo data only: `DATA_DIR=/tmp/demo npm run seed:demo` (local PGlite; refuses to overwrite an existing DB).

### Not verifiable in the build environment — test on a real phone

- Scanning printed labels with a real Android rear camera (focus, glare, small or damaged barcodes). The decode pipeline is tested with a simulated camera only.
- The flashlight (depends on the phone's camera driver).
- Sound and vibration feedback.
- PWA install prompt and home-screen launch.
