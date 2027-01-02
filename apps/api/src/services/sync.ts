import { assertPlausibleOccurredAt, DomainError, QR_FINISH_SEC, type ErrorCode, type OrderLineInput, type RewardOutcome } from '@tf/domain';
import { verifyQr } from '@tf/qr-protocol';
import { many, one, savepoint, type Db } from '../db.js';
import type { AuditActor } from './audit.js';
import { audit } from './audit.js';
import { consumeNonce, directoryEntryAsOf, markScanned, qrUsed } from './drivers.js';
import { notifyUser, type RealtimeEvent } from './notify.js';
import { postOfflinePurchase } from './orders.js';
import { grantReward } from './rewards.js';
import { rewardOptions, tripRate } from './reward-table.js';
import { getRest, restFor } from './settings.js';

export interface SyncEvent {
  client_event_id: string;
  type: 'REWARD' | 'PURCHASE';
  device_id: string;
  scanner_member_id: string;
  occurred_at: string;
  rules_version?: number;
  driver_proof: { qr: string };
  payload: {
    outcome?: RewardOutcome;
    vehicle_class_id?: string;
    nationality_id?: string;
    items?: { item_id: string; qty: number }[];
    pay_asset?: 'POINTS' | 'EGP';
    evidence_key?: string;
  };
}

export type EventResult =
  | { client_event_id: string; status: 'accepted'; replayed: boolean; visit_id?: string; order_id?: string; granted?: unknown; total?: number }
  | { client_event_id: string; status: 'flagged'; reason_code: string; detail?: string; flagged_event_id: string }
  | { client_event_id: string; status: 'retry'; detail: string };

/** Delta bundle for the offline scanner (doc 06 §3). */
export async function bootstrap(c: Db, deviceId: string, since: Date | null) {
  // The tablet's branch: shown on the cashier's screen and receipts; its own settings go on top of the shared ones.
  const branch = await one(c, `SELECT b.id, b.name_ar AS name FROM scanner_devices d JOIN branches b ON b.id = d.branch_id WHERE d.id = $1`, [deviceId]);
  const { name, timezone, settings } = await getRest(c, branch?.id ?? null);
  const now = new Date();
  const offlineValidUntil = new Date(now.getTime() + settings.offline.maxOfflineHours * 3600_000);
  await c.query(`UPDATE scanner_devices SET last_sync_at = $2, offline_valid_until = $3 WHERE id = $1`, [deviceId, now, offlineValidUntil]);
  await c.query(`INSERT INTO scanner_device_syncs (device_id, at) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [deviceId, now]);

  const drivers = await many(c,
    `SELECT u.id, u.name, u.status AS user_status, p.member_type, p.plate, p.vehicle_class_id, p.verification_status
     FROM users u JOIN driver_profiles p ON p.user_id = u.id
     WHERE u.role = 'driver' AND p.verification_status IN ('approved','suspended')
       AND ($1::timestamptz IS NULL OR GREATEST(u.updated_at, p.updated_at,
            COALESCE((SELECT max(updated_at) FROM driver_devices d WHERE d.user_id = u.id), u.updated_at)) > $1)`,
    [since]);
  const keys = drivers.length
    ? await many(c, `SELECT user_id, kid, public_jwk, status FROM driver_devices WHERE user_id = ANY($1::uuid[]) AND status <> 'pending'`,
        [drivers.map((d) => d.id)])
    : [];
  // Reward amounts of this tablet's branch (its own where it set them).
  const vcs = await many(c, `SELECT vc.id, vc.code, vc.name_ar, vc.name_en, vc.active, vc.member_type,
      COALESCE((SELECT o.reward_points FROM branch_vehicle_rewards o WHERE o.branch_id = $1::uuid AND o.vehicle_class_id = vc.id), vc.reward_points) AS reward_points
    FROM vehicle_classes vc ORDER BY vc.code`, [branch?.id ?? null]);
  const options = await rewardOptions(c, branch?.id ?? null);
  const rv = await one(c, `SELECT max(version) AS v FROM rules_versions`);
  // Meal options are not sold; an item not sold in this tablet's branch goes as stopped, so the tablet drops it.
  const catalog = await many(c, `SELECT id, name_ar, name_en, category, price_points, price_cash_minor,
      active AND (branch_ids = '{}' OR $1::uuid = ANY(branch_ids)) AS active FROM catalog_items
    WHERE price_points IS NOT NULL OR price_cash_minor IS NOT NULL ORDER BY category, name_ar`, [branch?.id ?? null]);
  const recent = await many(c,
    `SELECT driver_id, max(occurred_at) AS last_reward_at FROM visits
     WHERE txn_id IS NOT NULL AND occurred_at > now() - make_interval(mins => $1) AND branch_id = $2 GROUP BY driver_id`, [settings.cooldownMinutes, branch?.id ?? null]);
  // Per branch: the wait and the balances are this tablet's branch's (what can be used here).
  const bal = await many(c,
    `SELECT user_id, sum(balance) FILTER (WHERE code='POINTS') AS points, sum(balance) FILTER (WHERE code='EGP') AS cash_minor
     FROM wallets WHERE kind = 'driver' AND (branches = '{}' OR $1::uuid = ANY(branches)) GROUP BY user_id`, [branch?.id ?? null]);

  return {
    server_time: now.toISOString(),
    cursor: now.toISOString(),
    full: since === null,
    rest: { name, timezone, branch: branch ?? null },
    settings,
    offline_valid_until: offlineValidUntil.toISOString(),
    rules_version: rv?.v ?? 0,
    vehicle_classes: vcs,
    nationalities: options.nationalities,
    vehicle_rates: options.rates,
    catalog,
    drivers: drivers.map((d) => ({
      driver_id: d.id, name: d.name, member_type: d.member_type, plate: d.plate, vehicle_class_id: d.vehicle_class_id,
      status: d.verification_status === 'approved' && d.user_status === 'active' ? 'approved' : 'suspended',
      keys: keys.filter((k) => k.user_id === d.id).map((k) => ({ kid: k.kid, public_jwk: k.public_jwk, revoked: k.status === 'revoked' })),
    })),
    recent_rewards: recent.map((r) => ({ driver_id: r.driver_id, last_reward_at: r.last_reward_at })),
    balances: bal.map((b) => ({ driver_id: b.user_id, points: b.points ?? 0, cash_minor: b.cash_minor ?? 0 })),
  };
}

const remap: Partial<Record<ErrorCode, string>> = {
  COOLDOWN_ACTIVE: 'COOLDOWN_CONFLICT',
  LIMIT_EXCEEDED: 'CAP_EXCEEDED',
  QR_EXPIRED: 'QR_PROOF_INVALID',
  QR_SIGNATURE_INVALID: 'QR_PROOF_INVALID',
  QR_MALFORMED: 'QR_PROOF_INVALID',
};

/**
 * Batch upload (doc 06 §6). Events are processed in occurred_at order, each in its own savepoint;
 * every event ends accepted or flagged. Duplicate client_event_ids return the original result.
 */
export async function processEvents(
  c: Db, ctx: { userId: string; deviceId: string; deviceRevokedAt?: Date | null; station?: 'gate' | 'food' | 'drinks'; actor: AuditActor }, events: SyncEvent[],
): Promise<{ results: EventResult[]; realtime: RealtimeEvent[] }> {
  const { settings } = await restFor(c, ctx.userId);
  const now = new Date();
  const results: EventResult[] = [];
  let newlyFlagged = 0;
  const realtime: RealtimeEvent[] = [];

  const ordered = [...events].sort((a, b) => Date.parse(a.occurred_at) - Date.parse(b.occurred_at));
  for (const [i, ev] of ordered.entries()) {
    const id = ev.client_event_id;
    // Idempotency: original outcome wins.
    const prevFlag = await one(c, `SELECT id, reason_code FROM flagged_events WHERE client_event_id = $1`, [id]);
    if (prevFlag) { results.push({ client_event_id: id, status: 'flagged', reason_code: prevFlag.reason_code, flagged_event_id: prevFlag.id }); continue; }
    const prevVisit = await one(c, `SELECT id FROM visits WHERE client_event_id = $1`, [id]);
    if (prevVisit) { results.push({ client_event_id: id, status: 'accepted', replayed: true, visit_id: prevVisit.id }); continue; }
    const prevOrder = await one(c, `SELECT id, total FROM orders WHERE client_event_id = $1`, [id]);
    if (prevOrder) { results.push({ client_event_id: id, status: 'accepted', replayed: true, order_id: prevOrder.id, total: prevOrder.total }); continue; }

    const occurredAt = new Date(ev.occurred_at);
    // The offline stretch this event belongs to: from the tablet's last time online before it to the next one.
    // A time online after the event (a refresh just before uploading) does not start a new count.
    const stretch = isNaN(occurredAt.getTime()) ? null : await one(c,
      `SELECT COALESCE((SELECT max(at) FROM scanner_device_syncs WHERE device_id = $1 AND at <= $2), '-infinity') AS from_at,
              COALESCE((SELECT min(at) FROM scanner_device_syncs WHERE device_id = $1 AND at > $2), 'infinity') AS to_at`,
      [ctx.deviceId, occurredAt]);
    let driverId: string | null = null;
    try {
      const r = await savepoint(c, `ev${i}`, async () => {
        if (ev.device_id !== ctx.deviceId || ev.scanner_member_id !== ctx.userId) {
          throw new DomainError('VALIDATION_FAILED', 'Event device or scanner does not match the session');
        }
        if (ctx.deviceRevokedAt && occurredAt >= new Date(ctx.deviceRevokedAt)) throw new DomainError('DEVICE_REVOKED', 'Device was revoked');
        assertPlausibleOccurredAt(occurredAt, now, { maxOfflineHours: settings.offline.maxOfflineHours, maxClockSkewSec: settings.maxClockSkewSec });

        let payload;
        try {
          payload = await verifyQr(ev.driver_proof.qr, {
            nowSec: occurredAt.getTime() / 1000, windowSec: settings.qrWindowSec + QR_FINISH_SEC,
            lookupDriver: (mid) => directoryEntryAsOf(c, mid, occurredAt),
          });
        } catch (e) {
          if (e instanceof DomainError && e.code === 'DEVICE_REVOKED') throw new DomainError('QR_PROOF_INVALID', 'Driver key was revoked');
          throw e;
        }
        driverId = payload.mid;
        await consumeNonce(c, payload, ev.type, id);
        // The driver's phone could not know about an offline scan, so a scan elsewhere is not a reason to flag.
        if (await markScanned(c, payload, ctx.userId)) realtime.push(qrUsed(payload));

        if ((ctx.station === 'food' || ctx.station === 'drinks') && (ev.type === 'REWARD' || ev.payload.pay_asset === 'EGP')) {
          throw new DomainError('FORBIDDEN', 'Kitchen cashiers can only sell for points');
        }
        if (ev.type === 'REWARD') {
          const outcome = ev.payload.outcome ?? 'POINTS';
          if (outcome !== 'NONE') {
            const caps = await one(c,
              `SELECT count(*)::int AS n, COALESCE(SUM(cash_minor),0)::bigint AS cash FROM visits
               WHERE device_id = $1 AND source = 'offline' AND txn_id IS NOT NULL AND occurred_at >= $2 AND occurred_at < $3`,
              [ctx.deviceId, stretch!.from_at, stretch!.to_at]);
            const { vehicle_class_id: vehicle, nationality_id: nationality } = ev.payload;
            const cash = outcome === 'POINTS_AND_CASH' && vehicle && nationality ? (await tripRate(c, vehicle, nationality, (await one(c, `SELECT branch_id FROM users WHERE id = $1`, [ctx.userId]))?.branch_id ?? null))?.cash_minor ?? 0 : 0;
            if (caps.n + 1 > settings.offline.maxGrantsPerDevice) throw new DomainError('CAP_EXCEEDED', 'Offline grants per device exceeded');
            if (caps.cash + cash > settings.offline.maxCashPerDeviceMinor) throw new DomainError('CAP_EXCEEDED', 'Offline cash per device exceeded');
          }
          const g = await grantReward(c, {
            driverId: payload.mid, scannerId: ctx.userId, deviceId: ctx.deviceId, outcome,
            vehicleClassId: ev.payload.vehicle_class_id, nationalityId: ev.payload.nationality_id, occurredAt, clientEventId: id, source: 'offline',
            rulesVersion: ev.rules_version, evidenceKey: ev.payload.evidence_key, actor: ctx.actor,
            extraMeta: { proof_qr: ev.driver_proof.qr },
          });
          realtime.push(...g.realtime);
          return { client_event_id: id, status: 'accepted' as const, replayed: g.replayed, visit_id: g.visit_id, granted: g.granted };
        }
        if (ev.type === 'PURCHASE') {
          const items: OrderLineInput[] = (ev.payload.items ?? []).map((x) => ({ itemId: x.item_id, qty: x.qty }));
          const p = await postOfflinePurchase(c, {
            driverId: payload.mid, scannerId: ctx.userId, deviceId: ctx.deviceId, items, payAsset: ev.payload.pay_asset ?? 'POINTS',
            clientEventId: id, occurredAt, offlineWindow: { from: stretch!.from_at, to: stretch!.to_at }, actor: ctx.actor, extraMeta: { proof_qr: ev.driver_proof.qr },
          });
          realtime.push(...p.realtime);
          return { client_event_id: id, status: 'accepted' as const, replayed: p.replayed, order_id: p.order.order_id, total: p.order.total };
        }
        throw new DomainError('VALIDATION_FAILED', 'Unknown event type');
      });
      results.push(r);
    } catch (e) {
      if (!(e instanceof DomainError)) {
        results.push({ client_event_id: id, status: 'retry', detail: 'Server error, will retry' });
        continue;
      }
      const reason = remap[e.code] ?? e.code;
      const f = await one(c,
        `INSERT INTO flagged_events (client_event_id, type, reason_code, reason_detail, payload, device_id, scanner_id, driver_id, occurred_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [id, ev.type === 'PURCHASE' ? 'PURCHASE' : 'REWARD', reason, e.message, JSON.stringify(ev), ctx.deviceId, ctx.userId,
         driverId, isNaN(occurredAt.getTime()) ? now : occurredAt]);
      await audit(c, ctx.actor, 'sync.flagged', 'flagged_event', f.id, { reason, client_event_id: id });
      newlyFlagged++;
      results.push({ client_event_id: id, status: 'flagged', reason_code: reason, detail: e.message, flagged_event_id: f.id });
    }
  }
  if (newlyFlagged) {
    const who = await one(c, `SELECT name FROM users WHERE id = $1`, [ctx.userId]);
    const { rows: admins } = await c.query(`SELECT id FROM users WHERE role IN ('owner','admin') AND status = 'active'`);
    for (const ad of admins) {
      await notifyUser(c, ad.id, 'flagged.new', 'عمليات بدون إنترنت تحتاج مراجعتك', `${newlyFlagged} عملية من ${who?.name ?? 'الكاشير'} رفضها النظام عند المزامنة`);
    }
  }
  return { results, realtime };
}

export type FlagResolution = 'approve' | 'reject' | 'write_off';

/** Doc 06 §7 resolution by the rest admin. */
export async function resolveFlagged(c: Db, a: { id: string; action: FlagResolution; note?: string; actor: AuditActor }) {
  const f = await one(c, `SELECT * FROM flagged_events WHERE id = $1 FOR UPDATE`, [a.id]);
  if (!f) throw new DomainError('NOT_FOUND', 'Flagged event not found');
  if (f.status !== 'open') throw new DomainError('INVALID_STATE', `Already ${f.status}`);
  if (a.action === 'write_off' && f.type !== 'PURCHASE') throw new DomainError('VALIDATION_FAILED', 'Only purchases can be written off');
  const ev = f.payload as SyncEvent;
  let txnId: string | null = null;
  const realtime: RealtimeEvent[] = [];
  if (a.action === 'approve') {
    if (!f.driver_id) throw new DomainError('VALIDATION_FAILED', 'Event has no verifiable driver; cannot approve');
    const meta = { approved_flag_id: f.id, original_occurred_at: f.occurred_at, original_reason: f.reason_code };
    // A new client_event_id namespace keeps the original id reserved by the flag.
    const approvedEventId = f.id;
    if (f.type === 'REWARD') {
      const g = await grantReward(c, {
        driverId: f.driver_id, scannerId: f.scanner_id, deviceId: f.device_id, outcome: ev.payload.outcome ?? 'POINTS',
        vehicleClassId: ev.payload.vehicle_class_id, nationalityId: ev.payload.nationality_id, evidenceKey: ev.payload.evidence_key,
        occurredAt: new Date(f.occurred_at), clientEventId: approvedEventId, source: 'admin', skipChecks: true,
        actor: a.actor, extraMeta: meta,
      });
      txnId = g.txn_id; realtime.push(...g.realtime);
    } else {
      const p = await postOfflinePurchase(c, {
        driverId: f.driver_id, scannerId: f.scanner_id, deviceId: f.device_id,
        items: (ev.payload.items ?? []).map((x) => ({ itemId: x.item_id, qty: x.qty })), payAsset: ev.payload.pay_asset ?? 'POINTS',
        clientEventId: approvedEventId, occurredAt: new Date(f.occurred_at), offlineWindow: { from: '-infinity', to: 'infinity' }, actor: a.actor,
        skipChecks: true, extraMeta: meta,
      });
      txnId = p.order.txn_id; realtime.push(...p.realtime);
    }
  }
  const status = { approve: 'approved', reject: 'rejected', write_off: 'written_off' }[a.action];
  await c.query(`UPDATE flagged_events SET status=$2, resolution_note=$3, resolved_by=$4, resolved_at=now(), txn_id=$5 WHERE id=$1`,
    [f.id, status, a.note ?? null, a.actor.userId, txnId]);
  await audit(c, a.actor, `flagged.${a.action}`, 'flagged_event', f.id, { note: a.note, txn_id: txnId });
  return { id: f.id, status, txn_id: txnId, realtime };
}
