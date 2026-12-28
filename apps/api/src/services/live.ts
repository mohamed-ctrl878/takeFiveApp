import pg from 'pg';
import { config } from '../config.js';

/**
 * "Something changed" messages for open screens. Postgres sends one per changed row on commit
 * (migration 010); here each becomes a `live` socket event `{ topic, id }` for the rooms that show it.
 * Screens then reload what they display, so the message carries no data of its own.
 *
 * Rooms: `user:<id>`, `admins` (owner and admins), `drivers` (every driver's app), `scanners` (all cashiers), `gate`, `food` and `drinks` (by station),
 * and `kitchen` (food and drinks together).
 */
export interface Change { t: string; op?: string | null; id?: string | null; u?: string | null; s?: string | null; st?: string | null; r?: string | null }
export interface LiveSend { room: string; topic: string; id?: string; op?: 'new' }

const CONFIG = new Set(['catalog_items', 'vehicle_classes', 'nationalities', 'vehicle_nationality_rates', 'rest_settings', 'food_kinds', 'vehicle_food_allowances', 'stock_materials', 'reason_options', 'recipe_lines', 'branch_vehicle_rewards', 'branch_trip_rates', 'branch_meals']);

export function routeChange(c: Change): LiveSend[] {
  const out: LiveSend[] = [];
  const id = c.id ?? undefined;
  const op = c.op === 'INSERT' ? 'new' as const : undefined; // lets screens sound only for new items
  const to = (room: string | null | undefined, topic: string) => { if (room) out.push({ room, topic, id, ...(op ? { op } : {}) }); };
  const user = (u: string | null | undefined, topic: string) => to(u && `user:${u}`, topic);
  switch (c.t) {
    case 'driver_profiles': to('admins', 'drivers'); user(c.u, 'account'); break;
    case 'driver_devices': to('admins', 'devices'); to('admins', 'drivers'); user(c.u, 'account'); break;
    case 'withdrawals': to('admins', 'withdrawals'); to('gate', 'withdrawals'); user(c.u, 'withdrawals'); break;
    case 'grant_requests': to('admins', 'grant_requests'); user(c.s, 'grant_requests'); break;
    case 'flagged_events': to('admins', 'flagged'); break;
    case 'anomaly_alerts': to('admins', 'alerts'); break;
    case 'visits': to('admins', 'visits'); user(c.s, 'activity'); user(c.u, 'history'); break;
    case 'orders': to('admins', 'orders'); user(c.s, 'activity'); user(c.u, 'history'); break;
    case 'cards': to('admins', 'cards'); user(c.u, 'card'); break;
    case 'wallets': to('admins', 'wallets'); user(c.u, 'wallet'); user(c.u, 'history'); break;
    case 'notifications': user(c.u, 'notifications'); break;
    case 'food_lots': to('admins', 'food'); user(c.u, 'food'); break;
    case 'manual_identifications': to('admins', 'identify_requests'); user(c.s, 'identify'); break;
    case 'food_extra_requests': to('admins', 'food_requests'); user(c.s, 'food_requests'); break;
    case 'staff_reports': to('admins', 'staff_reports'); user(c.s, 'my_reports'); to('kitchen', 'handover'); break;
    case 'users':
      if (c.r === 'driver') { to('admins', 'drivers'); user(c.u, 'account'); } else { to('admins', 'staff'); user(c.u, 'session'); }
      break;
    case 'scanner_devices': to('admins', 'staff'); to('scanners', 'session'); break;
    case 'staff_device_bindings': to('admins', 'staff'); user(c.u, 'session'); break;
    case 'bonuses': case 'bonus_runs': to('admins', 'bonuses'); break;
    case 'branches': to('admins', 'branches'); to('admins', 'staff'); to('scanners', 'config'); break;
    case 'rest_settings': to('admins', 'config'); to('scanners', 'config'); to('drivers', 'view'); break; // `view`: what the driver app may show
    default:
      if (CONFIG.has(c.t)) { to('admins', 'config'); to('scanners', 'config'); }
  }
  return out;
}

/**
 * Listens on its own connection (LISTEN cannot share the pool) and reconnects after a drop. Screens
 * catch up by reloading when their socket reconnects, so a message lost while down is not a problem.
 */
export function listenChanges(onChange: (c: Change) => void, url = config.databaseUrl): () => void {
  let client: pg.Client | null = null;
  let stopped = false;
  let retry: NodeJS.Timeout | undefined;
  const start = async () => {
    const c = new pg.Client({ connectionString: url });
    client = c;
    const again = () => {
      if (stopped || client !== c) return;
      client = null;
      c.end().catch(() => undefined);
      retry = setTimeout(() => void start(), 2000);
    };
    c.on('error', again);
    c.on('end', again);
    c.on('notification', (n) => {
      if (n.channel !== 'tf_change' || !n.payload) return;
      try { onChange(JSON.parse(n.payload) as Change); } catch { /* ignore a malformed message */ }
    });
    try {
      await c.connect();
      await c.query('LISTEN tf_change');
    } catch { again(); }
  };
  void start();
  return () => { stopped = true; clearTimeout(retry); void client?.end().catch(() => undefined); client = null; };
}
