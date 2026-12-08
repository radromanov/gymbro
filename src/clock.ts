// Server clock estimation from HTTP `Date` headers. Env-free so it can be
// unit-tested. offset = server clock - this PC's clock, in ms.

export interface ClockSample {
    sendMs: number;
    recvMs: number;
    /** Server `Date` header; 1 s resolution, floored. */
    serverMs: number;
}

export interface OffsetBounds {
    lo: number;
    hi: number;
    samples: number;
}

const MAX_SAMPLES = 100;
const samples: ClockSample[] = [];

/** Called by the HTTP helper for every response. */
export function recordServerDate(
    dateHeader: string | null,
    sendMs: number,
    recvMs: number,
): void {
    if (!dateHeader) return;
    const serverMs = Date.parse(dateHeader);
    if (Number.isNaN(serverMs)) return;
    samples.push({ sendMs, recvMs, serverMs });
    if (samples.length > MAX_SAMPLES) samples.shift();
}

export function samplesSince(ms: number): ClockSample[] {
    return samples.filter((s) => s.sendMs >= ms);
}

/**
 * The server stamped its response somewhere between our send and receive,
 * at a time in [serverMs, serverMs + 1000). Intersecting samples taken at
 * different sub-second phases narrows the bounds.
 */
export function offsetBounds(list: ClockSample[]): OffsetBounds | null {
    if (list.length === 0) return null;
    let lo = -Infinity;
    let hi = Infinity;
    for (const s of list) {
        lo = Math.max(lo, s.serverMs - s.recvMs);
        hi = Math.min(hi, s.serverMs + 1000 - s.sendMs);
    }
    return { lo, hi, samples: list.length };
}

export function describeBounds(b: OffsetBounds | null): string {
    if (!b) return "no server Date samples";
    if (b.lo > b.hi) return `inconsistent server Date samples (${b.lo}..${b.hi} ms, ${b.samples} samples)`;
    if (b.hi < 0) return `this PC is ${-b.hi}..${-b.lo} ms AHEAD of the server (${b.samples} samples)`;
    if (b.lo > 0) return `this PC is ${b.lo}..${b.hi} ms BEHIND the server (${b.samples} samples)`;
    return `this PC is in sync with the server (offset ${b.lo}..+${b.hi} ms, ${b.samples} samples)`;
}

export const MAX_UNCERTAINTY_MS = 1_500;
export const MAX_CORRECTION_MS = 60_000;

/**
 * How much later (positive) or earlier (negative) than the PC's own target
 * time to fire, so the request reaches the server no earlier than its
 * target. No change when the PC is already consistent with the server or
 * the estimate is unreliable.
 */
export function fireCorrection(b: OffsetBounds | null): {
    correctionMs: number;
    note: string;
} {
    const text = describeBounds(b);
    if (!b || b.lo > b.hi) return { correctionMs: 0, note: `${text}; no adjustment` };
    if (b.hi - b.lo > MAX_UNCERTAINTY_MS) {
        return { correctionMs: 0, note: `${text}; too uncertain, no adjustment` };
    }
    if (b.lo <= 0 && b.hi >= 0) return { correctionMs: 0, note: `${text}; no adjustment` };

    // Firing at local target - lo guarantees server time >= target.
    const correctionMs = -b.lo;
    if (Math.abs(correctionMs) > MAX_CORRECTION_MS) {
        return {
            correctionMs: 0,
            note: `${text}; more than 60 s off, not adjusting. Fix the Windows clock`,
        };
    }
    return {
        correctionMs,
        note: `${text}; firing ${correctionMs > 0 ? "+" : ""}${correctionMs} ms relative to this PC's clock`,
    };
}

/**
 * Sends `count` probes spaced 1 s + 1/count s apart, so their send times
 * cover every sub-second phase and the Date-header bounds tighten to
 * roughly max(1000/count, round trip). Probe failures are ignored.
 */
export async function probeClock(
    probe: () => Promise<unknown>,
    opts: {
        nowMs: () => number;
        sleep: (ms: number) => Promise<void>;
        count?: number;
    },
): Promise<void> {
    const count = opts.count ?? 6;
    const step = Math.floor(1000 / count);
    const start = Math.ceil(opts.nowMs() / 1000) * 1000;
    for (let i = 0; i < count; i++) {
        const wait = start + i * (1000 + step) - opts.nowMs();
        if (wait > 0) await opts.sleep(wait);
        try {
            await probe();
        } catch {
            // A failed probe only means one sample fewer.
        }
    }
}
