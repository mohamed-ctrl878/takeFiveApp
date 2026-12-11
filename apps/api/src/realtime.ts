import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { verifyAccessToken } from './auth/tokens.js';
import { config } from './config.js';
import { bus, type RealtimeEvent } from './services/notify.js';

/** Socket.io gateway: each user joins room user:<id>; services emit after COMMIT via the bus. */
export function attachRealtime(server: HttpServer): Server {
  const io = new Server(server, { cors: { origin: config.corsOrigins }, path: '/v1/realtime' });
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token as string | undefined;
      if (!token) throw new Error('no token');
      const claims = await verifyAccessToken(token);
      if (claims.scope !== 'full') throw new Error('scope');
      socket.data.userId = claims.sub;
      next();
    } catch {
      next(new Error('UNAUTHENTICATED'));
    }
  });
  io.on('connection', (socket) => { socket.join(`user:${socket.data.userId}`); });
  const onEvent = (e: RealtimeEvent) => { io.to(`user:${e.userId}`).emit(e.event, e.data); };
  bus.on('realtime', onEvent);
  io.on('close', () => bus.off('realtime', onEvent));
  return io;
}
