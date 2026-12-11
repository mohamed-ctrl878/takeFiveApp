# 06. Offline Mode and Sync

The rest is in a desert. Even if connectivity is good today, the scanner must keep working when it drops. The model: **record locally first, sync later, and let the server re-validate everything**.

## 1. Design goals

1. Staff can keep rewarding drivers and serving them during an outage.
2. No secret or privileged capability is stored on the scanner.
3. The server never trusts the scanner's decision: every event is re-validated at sync.
4. Exposure during an outage is bounded by caps, not by trust.
5. Nothing is silently lost: every event ends as `accepted` or `flagged`.

## 2. What works offline

| Operation | Offline | Control |
|---|:-:|---|
| Verify driver QR | Yes | Cached public keys and driver directory |
| Grant points / points + cash | Yes | Local cooldown, local caps, cached reward table (`rules_version`) |
| Purchase paid with points | Yes, capped | Limited by last known balance minus queued spends, and an offline cap per driver |
| Purchase paid with cash balance | Optional, tighter cap or disabled | Real money; per-rest setting |
| Driver confirmation of a purchase | Not available | Replaced by caps (see section 8 for a later two-way QR option) |
| Withdrawals | No | Online only |
| Price, reward and staff configuration | No | Admin console, online only |

## 3. Data cached on the scanner

Downloaded through `GET /v1/sync/bootstrap?cursor=...` (delta since the last cursor, ETag supported).

| Data | Fields | Notes |
|---|---|---|
| Driver directory | `member_id`, name, plate, vehicle class, status, `kid`, public key | This rest only; no PII beyond what the scanner needs |
| Revoked keys and suspended drivers | ids | Applied immediately on sync |
| Reward table | vehicle class to points and cash, `rules_version` | Versioned so the server knows what the scanner applied |
| Catalog | items, prices | Snapshot version stored per order |
| Recent visits | last N hours of visits per driver | For local cooldown |
| Last known balances | points and cash per driver | Stale by design; used only for caps |
| Settings | cooldown, caps, offline window, `offline_valid_until`, server time offset | Subscription expiry carried as a date |

Storage: IndexedDB (Dexie). No private keys, no tokens beyond the scanner session.

## 4. Event model

```json
{
  "client_event_id": "018f...",          // UUID v7, unique forever
  "type": "REWARD | PURCHASE",
  "device_id": "...",
  "scanner_member_id": "...",
  "occurred_at": "2026-12-11T14:03:22Z", // device time corrected by server offset
  "rules_version": 12,
  "driver_proof": { "qr": "<signed token as scanned>" },
  "payload": {
    "outcome": "POINTS_AND_CASH",
    "vehicle_class_id": "...",
    "items": [ { "item_id": "...", "qty": 2 } ],
    "pay_asset": "POINTS"
  }
}
```

The signed QR is stored with the event as **proof of presence**; the server re-verifies signature and timestamp.

## 5. Event lifecycle on the device

```mermaid
stateDiagram-v2
  [*] --> queued: saved to IndexedDB
  queued --> uploading: connection available
  uploading --> accepted: server posted ledger txn
  uploading --> flagged: server validation failed
  uploading --> queued: network error, retry with backoff
  accepted --> [*]: removed after retention period
  flagged --> [*]: result shown, admin decides
```

## 6. Sync protocol

```mermaid
sequenceDiagram
  participant SA as Scanner PWA
  participant API as API
  participant DB as PostgreSQL
  participant Q as Review queue
  SA->>SA: Connectivity returns, or app opens, or manual Sync
  SA->>API: POST sync/events [batch up to 200, ordered by occurred_at]
  loop each event
    API->>API: Verify QR proof, driver status as of occurred_at
    API->>DB: Check idempotency, cooldown, caps, balance
    alt valid
      API->>DB: Post ledger txn (savepoint)
      API->>API: result = accepted
    else invalid
      API->>Q: Insert flagged_event with reason
      API->>API: result = flagged
    end
  end
  API-->>SA: Per-event results
  SA->>SA: Update event states, show summary
  SA->>API: GET sync/bootstrap?cursor=
  API-->>SA: Fresh directory, rules, catalog, balances
```

Server rules for a batch:
- Process events in `occurred_at` order, each in its own **savepoint**, so one failure never aborts the batch.
- Duplicate `client_event_id` returns the original result (idempotent).
- Large backlogs (> 200 events) upload as several batches; processing runs inline up to a threshold, then via the worker with a status endpoint.

## 7. Conflict and validation rules

| Case | Rule | Outcome |
|---|---|---|
| Duplicate event | Same `client_event_id` | Return original result |
| QR proof invalid or outside window | Reject | `flagged: QR_PROOF_INVALID` |
| Driver not approved at `occurred_at` | Checked with `member_status_events` | `flagged: DRIVER_NOT_ACTIVE` |
| Two scanners rewarded the same driver in one cooldown window | **Earliest `occurred_at` wins** | Later event `flagged: COOLDOWN_CONFLICT` |
| Reward amounts differ from the server table at `rules_version` | Server recomputes from its table | Accept with server amounts, note the difference in `meta` |
| Scanner exceeded daily cap | Events beyond the cap | `flagged: CAP_EXCEEDED` |
| Offline purchase exceeds the real balance | Wallet cannot go negative | `flagged: INSUFFICIENT_FUNDS` |
| Subscription inactive at `occurred_at` | Events after expiry | `flagged: SUBSCRIPTION_INACTIVE` |
| Device revoked | All its events after revocation time | `flagged: DEVICE_REVOKED` |

**Resolution by the rest admin** for flagged events:

| Action | Effect |
|---|---|
| Approve | Post the ledger transaction now (actor = admin, original `occurred_at` kept in `meta`) |
| Reject | No ledger effect; event closed |
| Write off | For purchases already served but not payable: recorded as a loss for reporting |

## 8. Safety valves (bounding exposure)

| Control | Default |
|---|---|
| Maximum offline duration per device | 24 h, then the app locks until a successful sync |
| Maximum number of offline grants per device | 200 |
| Maximum offline cash granted per device | Configurable per rest |
| Offline purchase cap per driver | min(last known balance, per-rest cap) |
| Subscription expiry carried to device | `offline_valid_until`; grants stop after it |
| Exposure bound | (devices at the rest) x (per-device caps), known to the owner in advance |

**Optional later:** driver confirmation without internet by a two-way QR. The scanner shows an order QR, the driver app scans it and shows a signed approval QR, and the scanner stores the signature as proof.

## 9. Clock handling

- The scanner stores `server_offset = server_time - device_time` at every sync and applies it to `occurred_at`.
- The server validates `occurred_at` against `recorded_at`: it must not be in the future and must be within the maximum offline window.
- Events whose `occurred_at` is implausible are flagged `CLOCK_SUSPECT`.

## 10. UX requirements

- A persistent, unmistakable banner: **Offline, N events waiting**.
- Sync runs automatically on reconnect and on app open (Background Sync is not reliable on iOS), plus a manual button.
- After a sync, show a summary: accepted, flagged and why, in simple Arabic.
- The scanner never shows a balance as exact while offline; it shows "last known".

## 11. Failure scenarios

| Scenario | Behavior |
|---|---|
| Internet drops mid-request | Event stays `queued`; retry is idempotent |
| App closed or crashed offline | IndexedDB is durable; queue resumes on next open |
| Browser storage cleared | Unsynced events are lost; mitigated by sync-on-reconnect and a warning if the queue is non-empty before logout |
| Scanner device stolen | Admin revokes device; its events after revocation are flagged |
| Long outage (> offline window) | App locks; a manual override by the admin is possible after reviewing exposure |
| Time jump on the device | `CLOCK_SUSPECT` flag, admin review |

## 12. Test scenarios (must pass before pilot)

1. Offline grant, then sync: ledger shows one transaction; retry sync produces none.
2. Two scanners offline reward the same driver: first accepted, second flagged.
3. Offline purchase above real balance: flagged, wallet unchanged.
4. Driver suspended while the scanner was offline: events flagged.
5. Subscription expires during an outage: later events flagged, earlier events accepted.
6. 5,000-event backlog uploads in batches without timeouts or duplicates.
7. App killed during upload: no duplicate and no loss.
