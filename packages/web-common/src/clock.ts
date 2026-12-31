/**
 * The phone's clock against the server's (doc 05 §4.4; test campaign phase 2b).
 * The driver's QR carries the time it was made, and the server accepts it only within its life (and at most 2 minutes
 * ahead). A phone whose clock is wrong would make codes the server refuses, so the app works in server time:
 * server time = phone time + offset. The offset is measured when the app starts, comes back to the screen, gets its
 * connection back, every 10 minutes, and at once when the server refuses a code for its time.
 * Time zones and summer time do not matter here: these are all instants (milliseconds since 1970), not local hours.
 */

export const RESYNC_EVERY_MS = 10 * 60_000;
/** A measured offset that moved more than this means the shown code may carry a wrong time: make a new one. */
export const OFFSET_JUMP_MS = 30_000;
/** A shown code dated more than this ahead of server time is not usable (the server takes at most 120 s ahead). */
export const QR_AHEAD_OK_SEC = 60;

/** Offset from one round trip: the server time is taken as the middle of the request. */
export function offsetFrom(sentAtMs: number, receivedAtMs: number, serverTimeIso: string): number {
  const server = Date.parse(serverTimeIso);
  if (Number.isNaN(server)) throw new Error('bad server time');
  return server - (sentAtMs + receivedAtMs) / 2;
}

/** Seconds a code made at `tsSec` still has at server time `nowSec`; 0 when over or dated ahead (a wrong clock). */
export function qrSecondsLeft(tsSec: number, nowSec: number, windowSec: number): number {
  const age = nowSec - tsSec;
  return age < -QR_AHEAD_OK_SEC ? 0 : Math.max(0, Math.min(windowSec, windowSec - age));
}

export interface ClockStore { get(): string | null; set(v: string): void }

export class PhoneClock {
  private offset: number;
  private measured: boolean;
  constructor(
    private readonly store: ClockStore,
    private readonly fetchServerTime: () => Promise<string>,
    private readonly phoneNow: () => number = () => Date.now(),
  ) {
    const saved = store.get();
    this.measured = saved !== null && Number.isFinite(Number(saved));
    this.offset = this.measured ? Number(saved) : 0;
  }

  /** Server time in seconds, as best known. */
  nowSec(): number { return (this.phoneNow() + this.offset) / 1000; }
  /** False until the server time was read once on this phone: a code made before may be refused if the clock is wrong. */
  known(): boolean { return this.measured; }
  offsetMs(): number { return this.offset; }

  private apply(offset: number): number {
    const moved = this.measured ? offset - this.offset : (Math.abs(offset) > OFFSET_JUMP_MS ? offset : 0);
    this.offset = offset;
    this.measured = true;
    this.store.set(String(offset));
    return moved;
  }

  /** Reads the server time. Returns how far the offset moved (ms); 0 when offline (the last known offset is kept). */
  async sync(): Promise<number> {
    try {
      const t0 = this.phoneNow();
      const server = await this.fetchServerTime();
      const t1 = this.phoneNow();
      return this.apply(offsetFrom(t0, t1, server));
    } catch {
      return 0;
    }
  }

  /** The server told us its time (with a refused code): use it at once, no round trip needed. */
  setFromServer(serverTimeIso: string): number {
    const now = this.phoneNow();
    return this.apply(offsetFrom(now, now, serverTimeIso));
  }
}
