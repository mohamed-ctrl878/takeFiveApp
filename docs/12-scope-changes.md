# 12. Scope changes from design v0.1 (decided 2026-12-11)

The design package (docs 01–06) describes a multi-tenant SaaS. The product owner changed scope:

| Design v0.1 | Implemented |
|---|---|
| Multi-tenant SaaS, `rest_id` on every row, Row-Level Security | **Single rest per deployment.** No `rest_id`, no tenant RLS. Isolation is by role (owner / admin / scanner / driver) and the runtime DB role's privileges. |
| Plans, subscriptions, billing, subscription gating (BR-9, doc 04 §7) | **Removed.** No subscription tables, no gating, no platform console. |
| Platform admin actor | **Removed.** The rest **owner** is the top role (manual adjustments, settings, creating admins). |
| QR payload has `rid` (rest id) | Payload is `{v, mid, kid, ts, n}`. |
| Redis for rate limiting / cache | In-memory limiter (single API instance). Swap the store if the API is ever scaled out. |
| `pg-boss` jobs | Interval scheduler in the worker process (`src/worker/main.ts`); outbox uses `FOR UPDATE SKIP LOCKED`. |
| Kysely/Knex | Parameterised SQL with `pg` (explicit transactions, row locks, savepoints). |
| S3 object storage | Local-disk driver with HMAC-signed, short-lived URLs behind the same interface. |

Everything else in docs 01–06 is implemented as specified.

## Additions and clarifications

- **`CommitThenThrow`** (`src/db.ts`): failed OTP attempts, failed staff logins and refresh-token reuse
  revocations are committed even though the request fails, so lockouts actually take effect.
- **New-destination cooldown (T14)**: a withdrawal to a destination never paid before cannot be
  *approved* until `newDestinationCooldownHours` after the request.
- **Server-side QR replay cache** (`qr_nonce_uses`): one use per (driver, nonce, purpose), kept for the
  whole offline window so late-synced events are checked too. `/scanner/scan` does not consume the nonce.
- **"Earliest wins" for offline cooldown conflicts** holds when events sync in time order. If a later
  event was already posted, the earlier one is flagged instead; posted entries are never reversed
  automatically. The admin resolves it from the flagged-events queue.
- **Revoked scanner devices may still upload**; their events after the revocation time are flagged
  `DEVICE_REVOKED`, earlier ones are processed normally.
- **Offline rewards cannot use overrides**; amounts always come from the server's current table, and a
  difference from the scanner's `rules_version` is recorded in the transaction `meta`.

## Trip cash by vehicle and nationality (migration 004)

- The cashier picks the vehicle on every driver visit; drivers no longer choose one when registering.
- Alone: the vehicle's `reward_points`. With passengers: the same points plus the cash in `vehicle_nationality_rates` for the vehicle + nationality. The amount is per trip and one nationality is chosen per trip.
- A pair without an active price is refused (`RATE_NOT_SET`). Clients never send amounts.
- `vehicle_classes.reward_cash_minor` is frozen. It is used only when an admin approves an offline event recorded before nationalities existed.
- `withdrawals.bank_reference` stores an optional bank/InstaPay operation number; the `WD-` reference stays automatic.

## Cashier withdrawals and manual additions (migration 005)

- Cashiers approve, pay and reject withdrawals of every method (`/v1/scanner/withdrawals`), online only, with the same state machine and new-destination cooldown as admins. Audit rows carry the cashier and device.
- Cashiers may ask to add points or cash by hand (`grant_requests`). The ledger is posted only when an owner/admin approves, once, as an `ADJUSTMENT` with source `grant_request`.

## Kitchen/cafe cashier (migration 006)

- `users.station` is `gate` (default) or `kitchen`. Kitchen cashiers can only sell menu items for points, print, and see their own sales; every other scanner endpoint returns 403, and offline rewards or cash sales from them are flagged `FORBIDDEN`.
- `POST /v1/scanner/kitchen/sales` `{client_event_id, qr, items, expected_total}` charges at once: the fresh, single-use QR is the consent, so there is no confirmation on the driver's phone (this differs from the gate sale). The driver is notified. `PRICE_CHANGED` (409) is returned instead of charging a total the cashier did not see.
- If the connection fails, the same `client_event_id` goes through the offline queue, so a sale whose response was lost is not charged twice. The offline spending cap applies.
- `orders.receipt_no` is given by a trigger when an order becomes paid. Receipts print from the browser on 58 mm paper; `GET /v1/scanner/orders/:id/receipt` reprints the cashier's own sales.
- There is no refund endpoint; corrections are balance adjustments by the owner.

## QR lives until scanned or one hour (migration 007)

- The driver's code no longer rotates every 30 s. It ends at the first scan, or after `qrWindowSec` (default and maximum 3600).
- `/scanner/scan` records the scan in `qr_scans`; a second scan by anyone returns `QR_REPLAYED`. The cashier who scanned may finish the reward or sale for `QR_FINISH_SEC` (10 min) beyond the hour. This replaces the earlier note that `/scan` does not consume the code.
- A kitchen sale that is refused (points short, price changed) does not end the code.
- The phone is told with the realtime event `qr.used`, with `GET /v1/driver/qr/:nonce` every 5 s as a backup. If the phone is offline the driver taps «رمز جديد».
- Offline scans are remembered per device. Two devices that are both offline cannot see each other's scans; a second purchase with the same code is flagged on sync.
- Accepted risk: a photo of a code that has not been scanned can be used until its time is over. The owner can shorten the time in Settings.

## Cashier withdrawal by scan (migration 008)

- `POST /v1/scanner/cash-outs` `{client_event_id, qr, amount_minor, method, bank_reference?}` (gate cashiers, online only): the scanned single-use QR is the driver's consent, so hold and payout post in one transaction and the withdrawal is created as `paid` with `at_counter = true`.
- No OTP, admin approval or new-destination cooldown, because the driver is present. The minimum withdrawal and the balance check apply. One scan pays once; repeating the same id with another amount returns `CONFLICT`.
- Audit action `withdrawal.counter` (cashier, device, amount, method, reference). The driver is notified.
- There is no per-cashier daily limit on withdrawals.
- The scan response now includes the driver's phone and the minimum withdrawal.

## Tips list of 18/8/2026

- `tf price-list [apply]` (`services/price-list.ts`) enters the list: 6 vehicles, 10 nationalities, 20 trip amounts. It previews by default, can be run again, is audited, and only reports what is not in the list.
- The list gives each person one meal: sandwich 30 + hot drink 15 + water 5 = 50 points. Everyone collects on their own account, so every vehicle and every companion type is worth 50 points per visit.
- The owner asked to follow the list for "Hiace, mixed nationalities" (4 people). With one account per person it needs no separate vehicle: four people scan four codes.

## Printed cards

- Permanent QR on paper (`T5C1.` + 128 random bits, migration 009). One card belongs to one account for life; an account has one working card. blank -> linked -> cancelled, and cancelled is final.
- Linked by the member (scan in the driver app, signed by the approved phone key) or by an admin (printed number, or issue and print). Cancelled by either.
- Owner's decision: no PIN. The card does everything the phone QR does, including withdrawals, and gate sales are paid without confirmation on the phone. Online only. Each operation records `card_serial` in the audit log, and the cashier sees the owner's name.

## Food wallet (migration 012)

- Each visit gives food as well as points and cash: a number of units per **food kind** (`food_kinds`: sandwich, water, hot drink). The amount depends only on the vehicle or companion type (`vehicle_food_allowances`, set by the admin under Vehicles, step 4). Passengers and nationality do not change it.
- The food is kept apart from the money ledger. `food_lots` hold one lot per kind per visit, and `food_entries` is an append-only movement log (grant / redeem / extra / expire / adjust). `reconcile` checks that each lot's balance equals the sum of its movements.
- A visit's food expires after `foodValidHours` (default 6). The worker closes expired lots every minute. A visit synced after that time is granted and expired at once. The same cooldown as the reward applies, and a visit that gives only food still counts as a visit.
- Catalog items are handed out from a kind (`catalog_items.food_kind_id`). For example, tea and Turkish coffee both come from «مشروب ساخن». An item without a kind cannot be handed out from the wallet.
- Kitchen cashier: `POST /v1/scanner/kitchen/scan` (shows the wallet), then `/kitchen/redeem`. The scanning cashier may hand out several times with the same code for `QR_FINISH_SEC` (`useKitchenQr`). This is safe because the lots are locked and each hand-out is idempotent on its `client_event_id`. A hand-out is an `orders` row with `pay_asset = 'FOOD'`, where `total` is the number of units, and `order_items.extra_qty` marks the extra.
- Extras need a written reason and a valid visit. They must stay within the kind's `extra_max` per visit and the cashier's `kitchenDailyExtraCap` per day. Above those limits the cashier sends `food_extra_requests` to the administration, which approves (handed out once, cashier notified) or rejects with a reason. Pending requests end with the visit's food. Approved extras do not count toward the cashier's own cap.
- Admins can correct a balance with a reason (`/admin/drivers/:id/food-adjust`, audited as `food.adjust`).
- **Buying with points is off by default** (`pointsSpendingEnabled: false`). Points are still granted and shown, but kitchen, gate and offline purchases with points return `POINTS_SPENDING_OFF`. Cash sales at the gate work as before. The Settings switch brings points spending back with no code change.
- `tf price-list apply` creates the three kinds and links the list's items to them. It sets 1 + 1 + 1 for every listed vehicle and every companion type.
- Reports: units handed out per item, of which extra, and extras per kitchen cashier.

## Food and drinks counters, and cashiers' reports (migration 013)

- The kitchen station is split into **food** and **drinks** (`users.station`: gate / food / drinks). Existing kitchen cashiers become food cashiers, and the administration moves the drinks cashiers (Staff page, one select per cashier). Each food kind belongs to one counter (`food_kinds.station`; WATER and HOT are drinks). A counter's scan shows only its own kinds, and `/kitchen/redeem` refuses the other counter's items (`ITEM_UNAVAILABLE`, `station`). A person shows a fresh QR at the second counter. The API still accepts the old value `kitchen` and stores it as food.
- **Reports** (`staff_reports`, `staff_report_lines`) are made in the cashier app's «التقارير» tab, separate from scanning:
  - gate: `cash_in` (cash received from the administration) and `cash_out` (cash handed back);
  - food / drinks: `stock_in` (materials received) and `stock_count` (a full count of what is left, every material of the counter).
- Every report is `pending` until an owner or admin approves it, or rejects it with a reason. The cashier is notified either way. A report is never edited or deleted; a trigger enforces this, and only the decision may be set, once. Reports are idempotent on `client_key`.
- **Materials** (`stock_materials`) are set by the administration per counter, weighed (kg, to the gram) or counted (whole numbers, with a unit word). They can optionally be linked to a food kind. The counter and the measure cannot change after creation.
- **Cash held by a gate cashier** = approved cash_in − approved cash_out − cash withdrawals that cashier paid (`withdrawals.method = 'cash'`, `processed_by`). A hand-back above that, counting pending hand-backs, is refused. The admin page shows each cashier's opening, received, handed back, paid out and closing amounts for any period, and the cashier's movements with a running balance.
- **Material use** = the approved count at (or just before) the start of the period + approved receipts after it − the last approved count in the period. For a material linked to a kind, the units of that kind handed out between the same two counts are shown beside it, with the use per unit.
- Admin: «تقارير الكاشيرات» (`/staff-reports`) has a log with filters (period, status, kind, counter, cashier, material), cashier cash, materials use, and the materials list. Pending reports are counted in the menu and sent as urgent notifications.

## Ways of paying a driver, and moving staff between counters (no migration)

- **Payout methods** are switched on and off by the owner (Settings → «طرق صرف المال للسائق», one switch per method, saved at once). They are stored in `rest_settings.settings.withdrawalMethods` (`cash`, `instapay`, `wallet`, `bank`, all on by default).
  - A method that is off is not offered by the driver app (`GET /v1/driver/withdrawal-options`) or by the gate's cash-out screen (`withdrawal_methods` in the scan response).
  - A new withdrawal with that method is refused with `WITHDRAWAL_METHOD_OFF` (409). The driver's request is checked before the sign-in code is used up.
  - Requests sent before the switch keep their method and can still be approved and paid. With every method off, no withdrawal can be requested.
- **The gate cashier is now called «موظف الإكرامية»** in every screen. The food and drinks cashiers keep their names.
- **Moving a cashier to another counter takes effect at once.** Every request already read the station from the database. A station change no longer signs the person out; a suspension or a password reset still does.
  - The bootstrap response now carries `me` (`id`, `name`, `station`). When the cashier app hears its live `session` event, it bootstraps. If the station changed, it stores the new one and reloads on the new counter's screens and live rooms, then tells the person what changed.

## Approval limits and reason lists (migration 014)

- **Reasons from lists.** Each place where a cashier gives a reason has its own list, managed under «الحدود والأسباب»: extra on a gate reward (`reward_extra`), extra food at the kitchen (`food_extra`) and manual additions (`grant`). The cashier picks from a dropdown (`GET /v1/scanner/reasons/:context`). `settings.reasonOther` decides per list whether «أخرى» with a typed reason (3+ letters) is allowed; the owner changes it. The server refuses anything else with `REASON_NOT_ALLOWED`. Requests keep the text itself, so renaming or stopping a reason never changes an old request. Administration rejections keep free text.
- **Gate extra (new).** On top of the table, the gate cashier may add extra points and, on a trip with passengers, extra cash (`extra` on `POST /v1/scanner/rewards`, online only). The per-visit limits sit next to the defaults: `vehicle_classes.extra_points_max` per vehicle or companion type, and `vehicle_nationality_rates.extra_cash_max_minor` per vehicle + nationality. Up to the limit, and what is left of the cashier's day (`settings.gateDailyExtraCap`), it is given with the visit (`visits.extra_points`, `extra_cash_minor`, `extra_reason`). The rest becomes a grant request (`source = 'reward_extra'`, `visit_id`) with a notification to the administration; it is never refused.
- **Food extra.** Unchanged: the per-kind `food_kinds.extra_max` and `kitchenDailyExtraCap`. They are now also edited on the same page.
- **Manual additions.** `settings.grantNoApproval` (points / cash, default 0 = always the administration). A request within it, and within the cashier's daily gate cap, is approved at once by the system (`auto_approved`, audit `grant_request.auto_approve`, `decided_by` = the cashier).
- **Who edits.** Per-vehicle and per-rate limits and the reason lists: owner and admins (like the default amounts). Daily caps, `grantNoApproval` and «أخرى»: owner only.

## Driver without phone or card (migration 015)

A driver or companion who arrives with neither the phone nor the printed card can still be served at the gate (arrival reward) and at the kitchen (meal).

- **The driver's own PIN.** The driver sets 4 digits in the app («الرقم السري للكاشير» on the home page).
  - Easy PINs (1111, 1234, 9876…) are refused.
  - Changing it needs the old PIN. A forgotten PIN is cleared by an owner or admin from the driver's profile, and the driver sets a new one.
  - Only a scrypt hash is kept.
- **At the cashier** («سائق بدون هاتف أو كارت»):
  1. The cashier types the full phone number. There is no partial search, so no list of other people appears.
  2. The driver's name, type, vehicle, plate and license photo (or ID photo for companions) are shown, and the lookup is audited.
  3. The driver types the PIN on the cashier's device.
  4. The cashier gets a token valid for 15 minutes. It works only for that cashier and is accepted everywhere a scanned code is: `/scan`, `/rewards`, `/kitchen/scan`, `/kitchen/redeem` and `/kitchen/extra-requests`.
- **Only giving.** With the token, purchases and withdrawals are refused (`MANUAL_ID_NOT_ALLOWED`). It is online only, never queued offline.
- **Wrong PINs.** 5 wrong tries lock the PIN for 30 minutes, and the driver is notified. The tries are committed although the request fails.
- **Forgotten PIN, no PIN, locked, or the cashier over the daily count.**
  - The cashier sends a request with a reason from the new `identify` list. The cashier's device makes the token; only its hash is stored.
  - An owner or admin approves it on «خدمة بدون هاتف» (`/identify-requests`). The decision notifies the cashier, live, with sound, and the token then opens for 15 minutes.
  - Requests undecided after 2 hours end.
- **Trail.**
  - `manual_identifications` holds every identification, by PIN or by approval.
  - `visits.manual_id` and `orders.manual_id` link what was given; the reports show «بدون هاتف».
  - Audit rows carry `manual_id`, and the driver is notified every time.
- **Settings** (owner): `manualIdentify.enabled` (default on), and `manualIdentify.dailyCap` (PIN identifications per cashier per day, default 10). Both are on «الحدود والأسباب».

## Driver ranking: two tables, and the group ranking in the driver app

- Admin «الزيارات والمبيعات» → «ترتيب السائقين» shows two separate tables for the chosen period: drivers who arrived
  with a group (cash reward) and drivers who arrived alone (points only). Drivers only; companions are not ranked.
- The driver app home screen (drivers only, not companions) shows this month's ranking by arrivals with a group:
  the top ten with short names («محمد ع.»), and the driver's own place even outside the top ten. `GET /v1/driver/rank`.

## Shift handover at the food and drinks counters; meal options (migration 016)

- One cashier per counter at a time. At the end of a shift the cashier counts what they leave («تسليم الوردية», `stock_count`).
  The next cashier of the same counter sees it and receives it («استلام الوردية», `shift_in`): accepts it as it is, corrects
  it, or counts from scratch. Both are full counts of the counter's list («قائمة احتياجات الكاشير», set by the administration).
- Equal quantities approve both reports by themselves (`auto_approved`). Any difference keeps both pending and sends the
  administration an urgent «عدم مطابقة» notification with the materials that differ; the previous cashier is told too.
- A handover waits for the next cashier, not for the administration: it is not counted in the pending badge until received.
- The counter screen reminds the cashier to receive a waiting handover; serving is never blocked.
- Materials received from the administration (`stock_in`) are unchanged.
- Meal options: a menu item linked to a meal kind needs no sale price (e.g. «ساندويتش فول» and «ساندويتش بطاطس» under
  «ساندويتش»). The cashier picks the option; the person sees only the kind. Items without a price are never sold.

## Standard recipes and expected use (migration 017)

- Each menu item, meal options included, may have a recipe: what one unit takes from the counter's materials, in grams
  for a material counted by weight and in pieces for one counted by number («الأصناف والأسعار» ← «الوصفة»). An item handed
  out from a meal kind takes only materials of that kind's counter. `GET`/`PUT /v1/admin/catalog-items/:id/recipe`.
- Expected use between two approved counts = units sold or handed out (paid orders, any way of paying) × today's recipes.
  «خامات الطعام والمشروبات» shows it beside the use the counts give, with the difference.
- When a count is approved (by the next cashier's matching receipt or by the administration), each material in a recipe
  used above the expected by more than `recipeVariancePct` (default 10; 0 = off; on «الحدود والأسباب») since the counter's
  previous approved count sends the administration `stock.variance`. Use with nothing sold also counts.
- No stock is taken off at sale time: the counts stay the reference. Material costs are not tracked.

## Reading codes every way at the cashier

- One reader on every scanning screen (gate, food, drinks, device pairing), all ways at once:
  - the camera, with a torch button where the camera has one, continuous focus, and a sharper frame for jsQR;
  - a hardware reader that types like a keyboard (USB or Bluetooth scanners, the built-in reader of rugged handhelds in
    keyboard output). No field needs focus: a fast burst of keys ended by Enter or Tab is a scan, a person typing is not.
    Keys are read by position, so a reader works with the Arabic keyboard layout too;
  - a photo of the code («مسح من صورة»), for a device whose live camera does not open;
  - typing or pasting the code, as before.
- The camera can be turned off on a device that uses a hardware reader only; the choice is kept on the device.

## Cashier ready for offline work

The offline base was already there:
- the app files are saved by the service worker;
- members, keys, prices and settings are kept in IndexedDB;
- sales and rewards wait in a queue that uploads on reconnect;
- the device stops at `offline_valid_until`.

This change closes the gaps:

| Gap | Now |
|---|---|
| Screen turned off during the shift | `useWakeLock()` (web-common) keeps it on while the app is shown, and asks again each time the page comes back, because the browser drops the lock when hidden. Also used for the driver's QR screen, which lost the lock after the phone was locked once. |
| Browser could clear the saved work when space is low | `persistStorage()` asks `navigator.storage.persist()` when the cashier opens. Chrome grants it to installed apps; where it is not granted, the readiness card offers a «حماية التخزين» button. |
| A weak signal that neither answers nor fails left the screen waiting | The cashier's API client gives up on writes after 15 s (`timeoutMs`). A sale or reward then goes to the offline queue with the same id, so it counts once. Reads are not limited. |
| No way to know before the connection drops | Card «الجاهزية للعمل بدون إنترنت» on the sync screen. It shows app files saved, members and prices loaded, hours left offline, storage protected, screen kept on, and space used. |

**Tests:** a new E2E test reads the readiness card, cuts the network, reloads the app, and checks that it opens from the device and shows the driver card from the saved keys.
- In CI the browser now starts with `--ignore-certificate-errors`, because service workers refuse Caddy's local certificate even with `ignoreHTTPSErrors`.
- Not tested in a browser: the wake lock and storage protection on real devices.

## Browser tests for every cashier and driver flow

The browser journey (`tests/e2e/specs/02-journey.spec.ts`) now also clicks through:

| Flow | Checked |
|---|---|
| Manual add by the gate, approved by the admin | The approval is saved before the page is left. The old reward-extra approval had the same race and is fixed too. |
| Cash out at the counter | Amount, confirm, and the driver's notification. |
| Cash sale with the network cut | Refused while offline cash sales are off; accepted when the owner turns them on; uploaded by itself on reconnect. Settings are restored afterwards. |
| Driver withdrawal to a wallet with the phone code | A new wallet is held for the safety period, so the gate rejects it and the money returns. With the period set to 0 (owner only), the gate approves and pays and the driver sees it paid. |
| Printed card | The admin makes and prints it; the driver links it by camera; the gate serves the driver by the card; the driver cancels it. |
| New phone | Sign-in code, then the admin's approval; the old phone's QR is refused. |
| Notifications and sound page | Added to the screen and accessibility sweep. |

**Fix found by these tests:** with offline cash sales off, the cashier saw «تم تجاوز الحد المسموح». It now has its own message, `OFFLINE_CASH_OFF`.

**On staging:** the two tests that change the owner's settings are skipped when the test admin is not the owner.


## Place workers (migration 018)

A new member type next to drivers and companions: **عامل في المكان**, for people who work at the rest and take sandwiches and drinks.

| Decision (owner) | How it works |
|---|---|
| Who registers them | The administration only: «السائقون» → «تسجيل جديد» → «عامل في المكان», with name, phone and ID-card photo. The driver app does not offer the type. The worker then signs in on their phone, or gets a printed card. |
| What they take | A free daily allowance, set on the «عامل في المكان» row of «المركبات والجنسيات» → «وجبة كل زيارة». Example: 2 sandwiches and 3 hot drinks. |
| When it renews | At `workerDayStartHour` (default 6, the rest's time), set by the owner in «الحدود». A day runs from that hour to the same hour the next day, so a night shift keeps its allowance after midnight. What is left ends with the day. |
| At the gate | Nothing: no points, no cash, no visit, no manual addition (`WORKER_NO_REWARD`). The gate shows «عامل في المكان» and only «إنهاء». |
| Above the allowance | Never at the counter (`WORKER_DAILY_DONE`). The cashier sends «اطلب موافقة الإدارة», as for any extra food. |

**How the allowance is given:** a worker has no visits. The first time a counter scans them in a work day, or their app opens the food card, the day's lots are made from the worker row (`ensureWorkerDay`).
- Each lot carries `work_day`, unique per person and kind, so the day is given once.
- The entries are `grant` with the note `daily`.
- Days the worker does not come leave nothing behind.
- If the administration changes the allowance during the day, it applies from the next day. A kind added during the day is given at the next scan.

**Recipes:** the worker's orders are paid FOOD orders, so they count in the expected use like every other order.

**Rules kept in the database:** the worker row can never carry points (`vehicle_classes_worker_no_points`), and, like companions, never cash. A driver who holds points or cash cannot be turned into a worker.

**Tests:** `apps/api/test/workers.test.ts` covers:
- registration by the administration only;
- the refusals at the gate and in the administration;
- both counters handing out the allowance once, and the extra going to the administration;
- the renewal at the set hour;
- nothing for a worker who is not approved yet.

## Shift analysis

A new admin page, «تحليل الورديات» (`/shift-analysis`), adds no tables. It reads the cashiers' reports, the orders and the recipes.

| Counter | What it shows |
|---|---|
| Food and drinks | Per material: what the cashier received at the start + what the administration delivered (approved) − what the sales take by the recipes = **what should be left**. Beside it: what was left at the next count, the actual use, and the difference (shortage in red above `recipeVariancePct`). Below that, **what was made**: units per item, split into food allowance (with extras), wallet balance (with value) and points. |
| Gate (cash) | What the cashier held at the start + cash received from the administration − cash paid to drivers − cash handed back = **what they should hold**, with every movement and the balance after it. |

**How long to analyse** (`mode`):
- **By shift** (the default) is the latest shift, or one chosen from the list, optionally of one cashier.
  - A food or drinks shift starts at a cashier's «ما استلمته» (`shift_in`). It ends at their «ما تركته» (`stock_count`), or at the next cashier's `shift_in`, whichever comes first. Until then it is open and runs to now.
  - A gate shift starts at a cashier's first `cash_in` with nothing before it, or with a `cash_out` just before it. It ends at their next `cash_out`. Further `cash_in` reports in between belong to the same shift.
- **By period** uses the usual presets or set days and hours.
  - The materials run between the counter's approved counts: the last at or before the start, else the first inside the period, to the last inside it.
  - The sales can be narrowed to one cashier.

**Report statuses:**
- Rejected reports never count.
- A pending count can still bound a shift.
- Pending deliveries and pending cash are shown apart, not added to the totals.
- Times are kept as exact database text, because a JavaScript date drops the microseconds, so a count is never taken as being on both sides of a bound.

**API:**
- `GET /v1/admin/shift-analysis/shifts?station=` lists the shifts.
- `GET /v1/admin/shift-analysis?station=&mode=shift|period&shift_id=&from=&to=&scanner_id=` gives the analysis.

**Tests:**
- `apps/api/test/shift-analysis.test.ts` covers a drinks shift (open, then closed with a shortage, by id, by period) and a gate shift (with a top-up and a hand-back, then an open shift with a pending receipt).
- In the browser test, the gate shift is shown, and the page is checked for layout and accessibility at every screen size.

## «إضافة رصيد وسحبه» at the gate

**Request:** the tip worker gives a reward with cash and hands that cash to the driver at once, in one operation and one button. Pressing the button shows an alert that names the amount and the driver's balance.

| Item | How it works |
|---|---|
| Where | After the scan, «نعم، معه ركاب» → vehicle → nationality. Under «تأكيد» there is a second button: «إضافة رصيد وسحبه نقداً (المبلغ)». |
| The alert | «إضافة رصيد X وسحبه نقداً لـ(الاسم)؟» It shows the balance now, the balance after (the same), the points the driver keeps, and «سلّم X للسائق نقداً». If part of the extra goes to the administration, the alert says that part reaches the balance after approval and is not withdrawn now. |
| What happens | `POST /v1/scanner/rewards` with `cash_out: true`. One transaction records the visit and the reward, then a paid counter withdrawal (`method = cash`) of the cash just given, including the extra within the limit. If any step fails (cooldown, caps, plate photo, cash payouts off), nothing is saved. |
| Result | «تمت إضافة رصيد X وسحبه نقداً: سلّمه للسائق · رصيده الآن Y · مرجع WD-…». The driver gets both notices: the reward and the withdrawal. |
| Minimum withdrawal | Does not apply: the money is the reward that was just added. |
| When it is not offered | Offline, a driver served without phone (PIN or approval), companions, a trip without passengers, or when the administration turned cash payouts off. The server refuses `cash_out` outside a reward with cash (`VALIDATION_FAILED`, field `cash_out`) and for a driver without phone. |
| Records | The withdrawal is `at_counter`, named «مكافأة سُحبت نقداً عند موظف الإكرامية». Its ledger entry and audit (`withdrawal.counter`, `with_reward`) carry the visit. It counts in the cashier's cash in hand («صرف نقدي»), so the shift analysis subtracts it. |
| Retries | The same `client_event_id` pays once. A reward saved without paying out is not paid out by a later retry. |

**Tests:**
- `apps/api/test/reward-cash-out.test.ts` (9 tests) covers:
  - the payout and the balances;
  - the audit and the cashier's cash in hand;
  - retries;
  - the refusals with nothing saved;
  - cash payouts turned off;
  - the cooldown, the caps and the photo;
  - the extra within and above the limit;
  - a driver without phone;
  - another station.
- The browser journey presses the button and checks the alert and the result.

## Reading the license photo at registration (migration 019)

**Request:** the driver app reads the license photo and fills the registration form by itself.

| Item | How it works |
|---|---|
| Driver app | For a driver, the license photo is now the first item of the form. When it is picked, it is uploaded at once and read («جارٍ قراءة الرخصة…»). The name, license number and national ID fill in, but only fields that are still empty. The app then says which fields it filled and asks the driver to check them before sending. If the photo shows an expired license, it says so. If the read fails, the driver types the details as before; registration never waits for the read. |
| Server | `POST /v1/driver/license/read` with the uploaded photo's key. Claude Opus 5.5 at low effort reads the photo (`apps/api/src/lib/license-reader.ts`). The answer is structured (JSON schema), and values the photo does not show clearly come back empty, never guessed. The plate number is not on a driving license, so the driver always types it. |
| Records | Each read is kept in `license_reads`, failed ones too, with the model and the time it took. A person gets at most 10 reads in 24 hours. |
| Administration | The driver's page shows «مقروء من صورة الرخصة»: what the photo says beside what the driver typed, marked «مطابق» or «مختلف عما كتبه», plus the end date and whether it has passed. The name comparison ignores spaces and hamza / taa marbuta forms, and the numbers ignore Arabic digits and dashes. The approval stays a person's decision. |
| Turning it on | Put `ANTHROPIC_API_KEY` (from the Claude Console) in the server's `.env.prod`, then run `tf up`. Without a key the feature is off and nothing changes for drivers. `LICENSE_READER=off` turns it off with a key set, and `LICENSE_READER_MODEL` picks another model. |
| Test mode | `LICENSE_READER=fake` gives a fixed answer with no key and no cost. It is refused in production and used by the CI test stack. |
| Privacy | The photo is sent to Anthropic's API to be read. The driver app tells the driver that the photo is read automatically. |
| Cost and time | About 17 USD per 1,000 photos with Opus 5.5, a few seconds each. Usage is billed by the Claude Console account that owns the key. |

**Tests:** `apps/api/test/license-read.test.ts` (8 tests) covers:
- the read and its record;
- the feature turned off;
- bad or missing keys;
- a failed read;
- the daily limit;
- the administration's comparison (matching, different, expired, no read);
- the helpers that clean values and compare names.

The browser journey picks the photo first, checks that the fields fill in, and checks the comparison on the admin page.

## What the driver app shows (settings, no migration)

**Request:** the administration chooses which of the driver's entitlements the driver app shows. This is about seeing only: rewards, meals and the ranking are given exactly as before.

| Item | How it works |
|---|---|
| Administration | Settings › «ما يراه السائق في تطبيقه»: five switches, each saved at once and audited. Only the owner can change them. They apply to every account (drivers, companions, place workers). All five are on by default. |
| النقاط | The points balance on the home screen. In «السجل» the points entries stay (what happened and when) without their amount. Notifications of a points grant say «تمت إضافة رصيد إلى حسابك» with no number. |
| الرصيد النقدي | The same for the cash balance, on the home screen and on the withdrawal page. The withdrawal tab stays: the driver can still ask to withdraw, and the server still refuses more than the balance. Withdrawing at the gate counter is not affected. |
| الطعام والشراب | The «وجبتك» or «حصتك اليوم» card and the meals history. The kitchen still sees and gives the meal. |
| مركزه في الترتيب | The driver's own place and count this month. In the top list they are then neither marked nor named in full, so the place does not show there either. |
| قائمة الترتيب | The top-ten list. With both ranking switches off the ranking card is gone. |
| Enforced by the server | A hidden part is left out by the API, not only by the screen: `/v1/driver/wallet` returns `null` for a hidden balance, `/food` and `/food/history` return nothing, `/rank` leaves out the place or the list, and `/transactions` returns `amount: null` with `direction`. The instant balance update over the socket and the push notification are masked the same way. Older notifications are masked when they are read, and show again when the part is shown again. |
| Live | Changing a switch tells every open driver app (`drivers` room, `view` topic), so the screen changes without a reload. |
| Not hidden | The amount of a payment the driver confirms on their phone, and the driver's own withdrawal requests, because the driver acts on them. |

**Tests:** `apps/api/test/driver-view.test.ts` (7 tests) covers each part hidden and shown, the ledger and the kitchen unchanged, a withdrawal while the cash is hidden, older notifications, owner-only changes and the audit. `realtime.test.ts` checks the masked socket update and the `view` message. The browser journey hides the points from an open driver app and shows them again.

## Gate cashier takes money off a balance (migration 020)

**Request:** the tip worker at the gate can reduce a driver's balance without asking the administration.

| Item | How it works |
|---|---|
| Gate | After a scan, «خصم من الرصيد» (shown when the person has a balance). The cashier picks money or points, types the amount and picks a reason. A confirm dialog shows the balance now, what is left after, and whether it is taken off at once or sent to the administration. More than the balance cannot be sent. |
| Daily limit | Settings › Limits: points and money one cashier may take off per day without approval (defaults 100 points and 100 EGP; 0 = every deduction asks). Within what is left of it the deduction is done at once. Above it, the request waits in «طلبات إضافة الرصيد وخصمه» and nothing is taken until an owner/admin approves. The addition limits are separate and not used by deductions. |
| Reasons | Its own reason list «خصم من الرصيد يدوياً» in Limits, with «أخرى» on or off like the other lists. Starts with three reasons. |
| Driver | A notification «خصم من رصيدك» with the amount and the reason (without the amount when the administration hides that balance). In «السجل» the entry reads «خصم من الرصيد». |
| Records | Same table as manual additions (`grant_requests.direction = 'deduct'`), the same audit entries marked «خصم من الرصيد», and a ledger ADJUSTMENT from the driver to the adjustments account. The ledger refuses a deduction above the balance, also at a late approval (the request then stays pending). |

**Tests:** `apps/api/test/gate-deduct.test.ts` (7 tests) covers a deduction within the limit, one above it approved later, the balance check at request and at approval, a repeated tap, the reasons, companions and a limit of 0, and the hidden-cash notification. The browser journey takes 5 EGP off at the gate and checks the driver's notification.

## Bonuses from the administration (migration 021)

**Request:** a place for bonuses, to a group or to one person, given once or repeating, with how often it repeats.

| Item | How it works |
|---|---|
| Page | «المكافآت» in the admin menu. The owner adds, pauses, resumes and ends bonuses. Admins can see them and preview who would get one. |
| What | A title (shown to the person), money or points, and the amount per person. |
| To whom | All drivers; chosen account types (driver, security, photographer, trip leader); people chosen by name (one person or a list); or the top N of the ranking by arrivals with a group. Money goes to drivers only, because companions hold points only and place workers hold nothing. Only approved, active accounts are paid. |
| When | Once (now, or at a chosen time), or every N days, weeks or months from a first time, with an optional end. A month later means the same day of the month, in the rest's timezone. |
| Repeating options | «فقط لمن وصل الاستراحة في الفترة منذ آخر صرف» pays only people who came during the last cycle. For the top N, a repeating bonus ranks the last cycle; a one-time bonus ranks the month so far. |
| Preview | «معاينة من يستحقها» shows how many people would get it now, the total, and the first names. The save dialog repeats it. |
| Paying | A bonus that starts now is paid when it is saved. The worker pays the others when they fall due (checked every minute). Each payment is a ledger ADJUSTMENT per person, idempotent per run and person, so a retry never pays twice. If the worker was down over several due times, it pays once and moves on to the next future time. Resuming a paused bonus does not pay for the paused time. |
| Person | A notification «مكافأة: <title>» with the amount (without it when the administration hides that balance). In «السجل» the entry reads «مكافأة من الإدارة». |
| Records | `bonuses`, `bonus_runs` (each payment: when, the period, how many, the total) and `bonus_payouts` (who got what). «السجل» on each bonus lists the runs and the people. Creating, each run, pausing, resuming and ending are in the audit log. |

**Tests:** `apps/api/test/bonuses.test.ts` (7 tests) covers:
- one person once;
- all drivers, and account types (no cash to companions);
- the top of the ranking;
- a repeating bonus over several due times, including missed ones;
- only those who came;
- a later start and an end;
- pause, resume and end, owner-only changes, the preview and the audit.

The browser journey gives a one-time bonus to the test driver by name and checks the driver's notification.

## Food and drink bonuses (migration 022)

**Request:** bonuses can give food or drinks too, not only points or money.

| Item | How it works |
|---|---|
| Admin | In «المكافآت», the type «طعام وشراب»: pick the food kind, how many per person (up to 100), and how long it stays valid (hours or days, up to 90 days). Everything else is as for other bonuses: who gets it, once or repeating, preview. |
| Who | Like other bonuses. Place workers can get food bonuses (only food), so the account types include «عامل في المكان» for this type. |
| Giving | Each person gets a food lot of that kind valid for the chosen time. The food and drinks counters see it with the visit meal and give it with the person's code. The lot with the nearest end is used first, so the visit meal goes before a longer bonus. What is not received by the end expires like the meal. No money moves (no ledger entry). |
| Person | A notification «مكافأة: <title>» with «<kind> × n», the item in «وجبتك», and «مكافأة من الإدارة» in the meals history. When the administration hides the food from the app, the notification has no details. |
| Records | `bonuses.food_kind_id` and `food_valid_hours`; `bonus_payouts.food_lot_id` instead of a ledger transaction; `food_entries.reason = 'bonus'`. |

**Tests:** `apps/api/test/bonuses.test.ts` adds a food test: the lot and its validity, the notification and history, the kitchen giving it, place workers, and the checks. The browser journey gives a 3-day food bonus by name and sees it in the driver's meal card.

## Kitchen and cafe consumption page

**Request:** a page for what left the kitchen and the cafe: finished items (bottles of water, cups of coffee), not raw materials. It shows how many, to whom, who gave them and when, with a food / drinks filter.

| Item | How it works |
|---|---|
| Page | «استهلاك المطبخ والكافيه» in the admin menu (`/consumption`). The default period is today. Periods are the same as on the other report pages. |
| What counts | Every paid order line, however it was given: from the meal, extra above the meal, points or cash. A line belongs to the counter of its item's food kind; an item with no food kind belongs to the counter of the cashier who gave it. Lines given at the gate without a food kind are not counted. |
| Filters | Counter (all / food / drinks), item, cashier, how it was given, and a search by person (name, phone, plate or receipt number). Clicking a name or an item in a table filters by it. Filters live in the address, so a view can be shared or reloaded. |
| Indicators | Pieces out, food, drinks, people, times given, extra above the meal. |
| Charts | Stacked columns over time, food and drinks: hourly for a day, daily for a month. A chart of busy hours. Bars per item. Every number in a chart is also in a table. |
| Tables | Items (meal / extra / points / cash, how many people, last time); who gave them (per cashier, with extras); who got them (top 100, with what each got); and the log of every line (time, item, count, how, person, cashier, receipt), last 200. |
| Updates | The page refreshes by itself when an order is recorded. |
| API | `GET /v1/admin/reports/consumption` with `from`, `to`, `station`, `item_id`, `scanner_id`, `driver_id`, `how`, `q`, `bucket`, `limit`. |

**Tests:** `apps/api/test/consumption.test.ts` covers counts per item, counter, cashier and person, plus every filter and staff access being refused. The browser journey opens the page after the kitchen gives the meal, finds the item, the person and the cashier, and checks the counter filter. The page is also part of the screen and accessibility check.

## Branches, stage 1: branches, staff and where things happen (migration 023)

**Request:** the rest has branches in different places. Each branch has its own services and analytics. Staff work in a branch; drivers and companions belong to none. A scan belongs to the branch of the staff member who scanned.

**Decisions:**

| Topic | Decision |
|---|---|
| Balances | Separate per branch: points, money and food given in a branch are used in that branch only. Comes in stage 2. |
| Settings | Shared, and a branch overrides only what differs (stage 3). |
| Wait between visits | Per branch (stage 2). |
| Admins | The owner sees all branches. An admin can be tied to one branch (a branch manager). |

**Stage 1 (this change):**

| Item | How it works |
|---|---|
| Branches | «الفروع» page (owner): add, rename, address, phone, stop or restart. Everything recorded before branches is in «الفرع الرئيسي». The last open branch cannot be stopped. A stopped branch's cashiers stop at once; nothing is deleted. |
| Staff | Each cashier works in one branch. An admin works in one branch or in all of them. Moving a cashier unbinds the tablets of the old branch and ends their sessions; what they recorded before stays with the old branch. |
| Tablets | Each tablet stands in one branch and takes only that branch's cashiers. |
| Where things happen | Visits, sales, add/deduct requests, extra food requests, identification requests, cashier reports, code scans and flagged events carry the branch. The database stamps it from the cashier when the record is made, so online, offline sync and printed cards all get it, and it never changes. |
| Branch manager | Sees only their branch: staff, tablets, request queues and their counts, cashier reports, flagged events, visits and sales. Decides only their branch's requests (another branch's gives «هذا يخص فرعاً آخر»). Cannot change what all branches share (prices, vehicles, food kinds, reasons, settings, balances). |
| Owner | Sees everything. Lists of visits, sales and requests take `branch_id` to show one branch. |
| Cashier app | The header and receipts show the branch name. |

**Next:** stage 2 makes balances, food and the wait time per branch. Stage 3 adds products and settings per branch. Stage 4 adds a branch filter and branch managers' limits on every report and analytics page.

**Tests:** `apps/api/test/branches.test.ts` (5 tests) covers adding branches, records stamped with the cashier's branch, the branch manager's limits, tablets and moves, and stopped branches. The browser journey adds a branch, sees branches on the staff page, and stops the branch.

## Branches, stage 2: balances per branch (migration 024)

**Request:** points, money and food that a branch gives are used in that branch only. A bonus from the administration belongs to the person, not to a branch. The owner chooses the branches where it can be used; choosing none means every branch. Money leaves only as cash at the counter for now. Paying out through the app is not built until the points logic is complete, so it has no branch rules yet.

**How it works:**

| Item | How it works |
|---|---|
| Balance pockets | A person's balance is kept in pockets. Each pocket says where it can be used: one branch, several branches, or every branch. The total is the sum of the pockets. Existing balances moved to «الفرع الرئيسي». |
| Visit | Points, money and the visit meal go to the pocket of the cashier's branch. The wait between visits counts only visits in the same branch. Offline tablets get the wait and the balances of their own branch. |
| Spending | A sale, cash at the counter or a deduction in branch X uses only what can be used in X. It takes from X's own pocket first, then from pockets shared with other branches, and from the every-branch pocket last. |
| Undo | A refused or cancelled withdrawal returns the money to the same pockets it came from. |
| Cashier requests | An approved addition goes to the requesting cashier's branch. A deduction comes only from what that branch can use. |
| Administration | A grant from the driver page and a positive manual adjustment can be limited to some branches (none ticked = every branch). A negative adjustment can be limited to one branch, or taken from any. A food adjustment works the same way. |
| Bonuses | «الفروع التي تُصرف فيها» on the bonus form: none = every branch. The list shows the branches. The person's notice names the branches. A food bonus is received only at the kitchens of those branches. |
| Cashier screen | The card shows only what can be used in that branch. |
| Driver app | The total stays at the top. With several branches, a «رصيدك في كل فرع» card shows what can be used where, and the meal card says which branch to receive each item in. History lines name the branches they concern. |
| Driver page (admin) | Shows each pocket and where it can be used. |

**Tests:** `apps/api/test/branch-wallets.test.ts` covers:
- a balance from one branch cannot be spent at another branch's cashier;
- the wait between visits is per branch;
- cashier additions and deductions stay in their branch;
- a bonus for every branch versus one for named branches, and the spending order;
- administration grants and adjustments limited to branches;
- the meal and a food bonus per branch.

Every test ends with a ledger reconcile.

## Branches, stage 3a: a branch's own settings and products per branch (migration 025)

**Request:** settings are shared, and a branch changes only what differs. Each branch has its own products.

**How it works:**

| Item | How it works |
|---|---|
| A branch's own settings | «الفروع» → «الإعدادات» on a branch (owner changes, branch manager sees their own). Each box shows the shared value faintly; an empty box follows the shared settings, so a later shared change reaches that branch. |
| What a branch may set | Wait between visits, cashier daily reward and cash limits, manual change of a reward amount, gate extra and deductions without approval, manual additions approved at once, food validity, kitchen extra per day, phone identifications per day, offline limits per tablet. |
| What stays shared | What the driver app shows, withdrawal methods and minimum, the QR, buying with points, reason lists, place workers' day, stock variance (stock per branch comes in stage 3b). |
| Where it applies | Everything a cashier does follows their branch's settings: rewards, the card after a scan, food, additions and deductions, phone identification, offline sales and sync. An offline tablet gets its branch's settings. |
| Products | «يُباع في» on a product: none = every branch. A cashier sees and sells only their branch's products (sales, kitchen and offline list). A sale of another branch's product is refused with «الصنف غير متاح». |

**Next (stage 3b):** reward amounts per vehicle, the visit meal and stock materials per branch.

**Tests:** `apps/api/test/branch-settings.test.ts` covers:
- a branch's wait and deduction limit, and clearing them back to the shared values;
- which keys a branch may set, owner-only changes, and the branch manager's view;
- an offline tablet getting its branch's settings;
- a product sold in one branch only (menu, sale, offline list).

## Branches, stage 3b: reward amounts, visit meal and stock per branch (migration 026)

**Request:** each branch can give its own amounts and its own visit meal, and each branch's counter keeps its own stock.

**How it works:**

| Item | How it works |
|---|---|
| Reward amounts | «الفروع» → «الإعدادات» on a branch → «المكافآت ووجبة الزيارة». A branch can set its own points and extra points for a vehicle or companion type, and its own trip cash and extra for a vehicle and nationality. An empty box follows the shared table; clearing it returns to the shared amount. Only the owner changes them; a branch manager sees their own branch. |
| Where amounts apply | The reward at the gate, what the cashier picks from after a scan, and an offline tablet's table all use the cashier's branch. Each change makes a new table version, so offline rewards recorded with older amounts are still marked. |
| Visit meal | A branch can set its own meal for a vehicle or companion type: the whole list, or no meal at all. «رجوع للعامة» returns to the shared meal. |
| Stock materials | «موجودة في» on a material: none = every branch. A cashier counts and receives only their branch's materials. |
| Counts and handovers | What a cashier leaves waits for the next cashier at the same counter in the same branch. Counts, deliveries, expected use by recipes, units handed out, and variance alerts are all per branch. A variance alert goes to the owner and the admins of that branch. |
| Stock reports | «تقارير الموظفين» → stock and «تحليل الورديات» show one branch at a time. They have a branch choice (none = the main branch); a branch manager always sees their own. |

**Tests:** `apps/api/test/branch-rewards-stock.test.ts` covers:
- a branch's own points and trip cash, online and offline, and clearing them back to the shared table;
- owner-only changes and the branch manager's view;
- a branch's own meal, an empty meal, and back to the shared one;
- materials kept per branch, handovers within a branch, and the stock summary and shifts per branch.

## Branches, stage 4: reports per branch (migration 027)

**Request:** every report can show one branch or all of them; a branch manager sees their own branch only; the driver ranking per branch.

**How it works:**

| Item | How it works |
|---|---|
| Branch choice | A «الفرع» choice next to the period on: visits, sales, driver ranking, driver flow, kitchen consumption, staff reports, gate cash, and the dashboard. The default is «كل الفروع». It is hidden when there is one branch. |
| Branch manager | No choice: every report shows their branch. Asking for another branch is refused («هذا يخص فرعاً آخر»). |
| Dashboard | Given, spent and paid out per branch, the cashiers of the branch, and its pending work. Driver balances for a branch = what drivers can spend there, including pockets usable in other branches too, so the branches do not add up to the total. |
| Where a money transaction happened | Every transaction now records its branch: a reward, sale or withdrawal = the counter's branch; something the administration gives for one branch = that branch; for several branches or all = none (it counts under «كل الفروع» only). Older transactions follow their visit, order or cashier; before branches, the main branch. |
| Driver ranking (driver app) | With more than one branch, the ranking card has a choice: «كل الفروع» or one branch. |
| Not split by branch | Alerts (they concern a driver, not a counter). |

**Tests:** `apps/api/test/branch-reports.test.ts` covers:
- visits, flow, ranking, the dashboard and gate cash for one branch and for all;
- the driver's ranking per branch;
- a branch manager kept to their own branch on every report.

## Each item against its recipe

**Request:** see what each product really took against its recipe, not only per material.

**How it works:**

| Item | How it works |
|---|---|
| Where | «تحليل الورديات» (food or drinks) and «تقارير الكاشيرات» → «خامات الطعام والمشروبات»: a new table «كل صنف مقابل وصفته», and under each material's expected use the items it comes from («من: شاي × 40، قهوة × 10»). |
| Per item | For every material in its recipe: the recipe for one unit, what one unit really took, the expected and real totals, and the difference (red above the variance percent in «الحدود»). |
| Exact or estimate | A count is for the whole material. A material used by one item only gives that item's exact use («دقيق»). A material used by several items has its real use split over them by what each should have taken («تقديري»): it shows how big the gap is per item, not which item caused it. |
| Needs | Recipes on the items and two approved counts (shift handover and receipt count as counts). |

**Tests:** `apps/api/test/recipes.test.ts`: tea and coffee sharing sugar (split), tea alone using tea bags (exact), the same in the stock summary and the shift analysis.

## Lowering a visit's reward; serving a driver without phone directly (migration 028)

**Request:**
- The gate cashier may lower the reward of the visit being recorded (for example 250 EGP → 200 EGP), without the administration. It is not taken off what the driver already holds.
- A driver without phone or card: after the cashier finds them by phone number and sees their name and license photo, «تأكيد» goes straight to the usual reward screen, without the administration.

**How it works:**

| Item | How it works |
|---|---|
| «تخفيض المكافأة» | On the reward screen, after the vehicle (and the nationality): points and/or cash to take off, up to the whole reward. Online only, not together with an extra. Works with «إضافة رصيد وسحبه» (the lowered amount is handed over). |
| What is kept | The visit keeps the given amount and the cut. «الزيارات والمبيعات» shows «خُفّض ...» under the amount. |
| Driver without phone | Phone number → name, vehicle, plate and license photo → «تأكيد، هذا هو» → the same screen as after a scan. Rewards only (no sale, no withdrawal), for this cashier, for 15 minutes. |
| Daily count | «الحدود» → serving without phone: times per day per cashier without approval (default 10). Above it, the cashier asks the administration (as before). The PIN still works and counts in the same number. |
| Records | Every direct service is in «خدمة بدون هاتف» (method «مباشرة من الكاشير») and the audit log. |

**Tests:** `apps/api/test/reward-reduce.test.ts`, `apps/api/test/manual-id.test.ts` (direct service, daily count), E2E: the gate serves a driver without phone.

## Gifts with no end date (migration 029)

**Request:** a gift (bonus) of food or drinks must not end: the person receives it whenever they come. A one-time gift showed «انتهت», which read as expired.

| Item | How it works |
|---|---|
| Food and drinks from a bonus | No end date. The ending job never closes them. Received at the counter a little at a time, with or without a visit. |
| Already given | Gifts given before this change and not yet ended no longer end. |
| Order of use | A visit meal (which ends) is used before a gift. |
| «المكافآت» list | A one-time bonus that was given shows «تم الصرف» (not «انتهت»), and food shows «بدون تاريخ انتهاء». The form has no validity field. |
| Cashier and driver app | The balance shows «بدون تاريخ انتهاء». Extras above it still need the administration when there is no visit. |
| Taking back | The administration can still correct by hand (food adjust). |

**Tests:** `apps/api/test/bonuses.test.ts` («gifts with no end date», 10 cases), E2E: food bonus with no end date.

## Recipe tests; wiping test data on staging

**Recipes:** `apps/api/test/recipe-feature.test.ts` covers the recipe feature end to end: received 500 kg, 4 cups handed out (200 g), 400 kg left → the 99.8 kg shortage in the notification, «تحليل الورديات» and the materials report; an exact shift; sales and gift hand-outs both counted; a material shared by two items split; deliveries counted once approved; a count that jumps up without a delivery; the notification threshold; handovers; materials and items without a recipe; the recipe rules; count rules; food and drinks counters apart; by period and by cashier.

**Wiping test data (staging only):** «الإعدادات» → «مسح بيانات التجربة», owner only, typed word «امسح». It shows and works only when the server is staging (`tf staging on`); on production the server refuses.

| Group | What is wiped |
|---|---|
| النشاط (always) | Visits, sales, balances (back to zero), withdrawals, requests, food balances, shift reports, gifts, notifications, alerts |
| السائقون والمرافقون والكروت | Their accounts, devices and the printed cards |
| الكاشيرات والمديرون | Every staff account except the owner |
| الطعام والشراب | Items and prices, meal kinds, visit meals, materials, recipes |
| جداول المكافآت | Driver vehicles, nationalities, trip prices, branch amounts (with the drivers) |

Always kept: the owner, the branches, the settings, the audit log (the wipe itself is recorded there), the companion types and the system wallets. Report numbers start again from 1.

## Gate modes per branch («طريقة الإكرامية»)

**Request:** branches work differently at the gate. Keep the current way, add a new one, and choose per branch.

| Mode | Alone | With passengers |
|---|---|---|
| الجداول (default, as before) | The vehicle's points + meal | Points + cash from the tables (vehicle → nationality) + meal |
| يدوي | The vehicle's meal only | The points and cash the cashier types, up to the branch's most for one visit, **without approval**, + meal |

- Set in «الفروع» → the branch's settings → «طريقة الإكرامية في البوابة», with «الإكرامية اليدوية: أقصى نقاط / أقصى مبلغ للزيارة» (default 100 points, 500 EGP). Empty = the shared setting.
- The cashier's daily limits still apply. No table extras or reductions in the manual mode; the vehicle is still chosen (for the meal and reports). Companions keep their fixed points.
- Manual mode needs a connection (the server decides it). «إضافة رصيد وسحبه» works with a typed cash amount.

**Tests:** `apps/api/test/gate-modes.test.ts` (9 cases).

## Security fixes from the test campaign, phase 2
**Found by:** `docs/13-test-campaign.md`, phase 2 (who may call what, branch managers, sign-in, tokens, files, input).

| Change | Before | Now |
|---|---|---|
| Audit log | A branch manager saw every branch's audit log | Only the owner and admins of all branches; the link is hidden for a branch manager |
| Withdrawal queue | A branch manager and a gate cashier saw and could open withdrawals paid at other branches' counters | Each sees their own branch's withdrawals plus requests from the driver app (those belong to no branch); another branch's is `OTHER_BRANCH` (403) |
| A null character (U+0000) in any text | Server error (500) | Refused as bad input (400) on every route |
| License photo at sign-up | Any text was accepted as the photo key | Must be a license photo uploaded through its own link, as the ID card photo already was |

**Tests:** `apps/api/test/p2-access-matrix.test.ts`, `p2-branch-scope.test.ts`, `p2-identity.test.ts`, `p2-inputs.test.ts`.

## Time and clocks fixes from the test campaign, phase 2b
| Change | Before | Now |
|---|---|---|
| Monthly bonus on the 31st | Paid on 28 February, then on the 28th forever (each time counted from the last run) | Counted from its first time: the 31st, or the last day of a shorter month, then back to the 31st |
| Memory of used codes (replay check) | 25 hours: about 12 minutes shorter than the oldest code an offline upload may carry | offline window + clock skew + QR life + finish time + 1 hour, from the settings |
| Driver app clock | Measured once, when the app opens | Also when it comes back to the screen, when the connection returns, every 10 minutes, and at once when a cashier's scan is refused for the code's time (the server sends its clock to that phone: event `qr.refused`; only for a code that phone signed) |
| Never synced phone | Nothing shown | Under the code: «لم نضبط الوقت مع الاستراحة بعد. اتصل بالإنترنت مرة واحدة» |
| Time refusals | Not logged | Logged with the difference in seconds (`qr refused: phone clock ahead` / `code too old`) |

**Tests:** `packages/web-common/src/clock.test.ts`, `apps/api/test/p2b-time.test.ts`.

## Food, stock and gifts fixes from the test campaign, phase 3
| Change | Before | Now |
|---|---|---|
| Recipe changed | Every sale, also the ones before the change, was counted with the new recipe: past shifts and reports changed | Each sale uses the recipe in force when it was sold (`recipe_history`, migration 030; `recipe_lines` stays the current recipe) |
| Gate cash analysis over a period | Summed the gate cashiers of every branch, whatever branch was chosen | The chosen branch only (a cashier without a branch counts in the main one) |
| Expired extra-food request, approved | Refused, but the «expired» mark was rolled back with the refusal | Marked expired at once |
| Gift preview with a list | Accepted people the save then refused (a worker in a points gift, a companion in a cash gift) | Refused the same way as saving |

**Tests:** `apps/api/test/p3-food-stock.test.ts`.

## Branch settings fixes from the test campaign, phase 4
| Change | Before | Now |
|---|---|---|
| Memory of used codes | Counted from the shared offline hours | From the longest offline hours of any branch (a branch may allow more) |
| Alert «visit right after the wait» (`COOLDOWN_EDGE`) | The shared wait, visits of all branches together | Each branch's own wait, visits in that branch only |
| Alert «tablet offline too long» (`DEVICE_OFFLINE_LONG`) | The shared offline hours | The offline hours of the tablet's branch |

Every request path already read the branch's value; only the background worker read the shared one.

**Tests:** `apps/api/test/p4-branches.test.ts`.

## Offline fixes from the test campaign, phase 5
| Change | Before | Now |
|---|---|---|
| A tablet's offline limits (grants, cash) and a driver's offline purchase limit | Counted from the tablet's last bootstrap. The cashier app bootstraps before uploading when it opens online, so the count restarted and every saved event passed | Every bootstrap is kept (`scanner_device_syncs`, migration 031). An offline event counts against the stretch between the tablet's last time online before it and the next one; a bootstrap after the event does not restart the count |

Old times online are cleared by the worker, with the same retention as used codes (each tablet's last one is always kept).

**Tests:** `apps/api/test/p5-offline.test.ts`.
