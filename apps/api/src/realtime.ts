import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { verifyAccessToken } from './auth/tokens.js';
import { config } from './config.js';
import { one, pool } from './db.js';
import { bus, type RealtimeEvent } from './services/notify.js';
import { listenChanges, routeChange } from './services/live.js';
import { driverView, maskBalance } from './services/driver-view.js';

/**
 * Socket.io gateway. Each user joins `user:<id>`; staff also join `admins`, or `scanners` and their station
 * (`gate` / `kitchen`). Two kinds of messages:
 *  - named events with data (wallet.updated, order.paid, …), emitted by services after COMMIT via the bus;
 *  - `live` `{ topic, id }`: "this changed, reload it", from database triggers (also covers the worker).
 */
export function attachRealtime(server: HttpServer, opts: { databaseUrl?: string } = {}): Server {
  const io = new Server(server, { cors: { origin: config.corsOrigins }, path: '/v1/realtime' });
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token as string | undefined;
      if (!token) throw new Error('no token');
      const claims = await verifyAccessToken(token);
      if (claims.scope !== 'full') throw new Error('scope');
      const u = await one(pool, `SELECT role, station, status FROM users WHERE id = $1`, [claims.sub]);
      if (!u || u.status === 'suspended') throw new Error('inactive');
      socket.data.userId = claims.sub;
      socket.data.rooms = [`user:${claims.sub}`,
        ...(u.role === 'owner' || u.role === 'admin' ? ['admins'] : u.role === 'driver' ? ['drivers'] : u.role === 'scanner' ? ['scanners', u.station ?? 'gate', ...(u.station === 'food' || u.station === 'drinks' ? ['kitchen'] : [])] : [])];
      next();
    } catch {
      next(new Error('UNAUTHENTICATED'));
    }
  });
  io.on('connection', (socket) => { void socket.join(socket.data.rooms); });

  const onEvent = (e: RealtimeEvent) => {
    if (e.event !== 'wallet.updated') { io.to(`user:${e.userId}`).emit(e.event, e.data); return; }
    // The new balance goes only as far as the administration lets the driver see it.
    const d = e.data as { balance: { points: number; cash_minor: number } };
    void driverView(pool).then((v) => ({ ...d, balance: maskBalance(v, d.balance) }), () => ({ ...d, balance: { points: null, cash_minor: null } }))
      .then((data) => io.to(`user:${e.userId}`).emit(e.event, data));
  };
  bus.on('realtime', onEvent);
  const stop = listenChanges((c) => {
    for (const s of routeChange(c)) io.to(s.room).emit('live', { topic: s.topic, ...(s.id ? { id: s.id } : {}), ...(s.op ? { op: s.op } : {}) });
  }, opts.databaseUrl);
  const close = io.close.bind(io);
  io.close = (fn) => { bus.off('realtime', onEvent); stop(); return close(fn); };
  return io;
}
