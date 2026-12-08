import { describe, expect, it, vi } from "vitest";
import { fireCorrection, offsetBounds, probeClock, type ClockSample } from "../src/clock.js";

// Simulate a server whose clock = local + offset, Date header floored to 1 s,
// stamped halfway through each request.
function sample(sendMs: number, rttMs: number, offsetMs: number): ClockSample {
    const serverAt = sendMs + rttMs / 2 + offsetMs;
    return { sendMs, recvMs: sendMs + rttMs, serverMs: Math.floor(serverAt / 1000) * 1000 };
}
const phased = (offsetMs: number, rtt = 100, n = 6) =>
    Array.from({ length: n }, (_, i) => sample(1_000_000 + i * (1000 + Math.floor(1000 / n)), rtt, offsetMs));

describe("server clock offset", () => {
    it.each([-4100, -250, 0, 37, 900, 4321])("bounds contain the true offset %i ms and are tight", (offset) => {
        const b = offsetBounds(phased(offset))!;
        expect(b.lo).toBeLessThanOrEqual(offset);
        expect(b.hi).toBeGreaterThanOrEqual(offset);
        expect(b.hi - b.lo).toBeLessThanOrEqual(300);
    });

    it("PC 4.1 s ahead: fires later, never before the server's opening", () => {
        const b = offsetBounds(phased(-4100))!;
        const { correctionMs, note } = fireCorrection(b);
        expect(correctionMs).toBeGreaterThanOrEqual(4100);
        expect(correctionMs).toBeLessThanOrEqual(4400);
        expect(note).toMatch(/AHEAD/);
    });

    it("PC behind the server: fires earlier, still not before the opening", () => {
        const b = offsetBounds(phased(900))!;
        const { correctionMs } = fireCorrection(b);
        expect(correctionMs).toBeLessThan(0);
        expect(-correctionMs).toBeLessThanOrEqual(900);
    });

    it("no adjustment when in sync, unmeasured, too uncertain, or inconsistent", () => {
        expect(fireCorrection(offsetBounds(phased(0))).correctionMs).toBe(0);
        expect(fireCorrection(null).correctionMs).toBe(0);
        expect(fireCorrection({ lo: -3000, hi: 500, samples: 1 }).correctionMs).toBe(0);
        expect(fireCorrection({ lo: 200, hi: -200, samples: 3 }).correctionMs).toBe(0);
        expect(fireCorrection({ lo: -90_000, hi: -89_800, samples: 6 }).correctionMs).toBe(0);
    });

    it("probes are spread across sub-second phases and survive failures", async () => {
        let t = 5_400;
        const sent: number[] = [];
        const probe = vi.fn(async () => { sent.push(t); if (sent.length === 2) throw new Error("boom"); });
        await probeClock(probe, { nowMs: () => t, sleep: async (ms) => { t += ms; }, count: 6 });
        expect(probe).toHaveBeenCalledTimes(6);
        expect(sent.map((s) => s % 1000)).toEqual([0, 166, 332, 498, 664, 830]);
    });
});
