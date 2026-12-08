import { describe, expect, it, vi } from "vitest";
import { DateTime } from "luxon";

vi.mock("../src/utils.js", () => ({ TIME_ZONE: "Europe/Sofia", NEXT_SLOT_DAYS: 14 }));
import { PREPARE_AHEAD_MS, retryBooking, runBookingCycle, waitUntil, type SchedulerDependencies } from "../src/core.js";

function fixture(iso: string) {
    let clock = DateTime.fromISO(iso, { setZone: true });
    const local = () => clock.setZone("Europe/Sofia").toFormat("HH:mm:ss");
    const prepared: string[] = [];
    const attempted: string[] = [];
    const deps: SchedulerDependencies = {
        now: () => clock,
        sleep: vi.fn(async (ms) => { clock = clock.plus({ milliseconds: ms }); }),
        isSkipped: vi.fn(async () => false),
        prepareBooking: vi.fn(async (slot: string) => {
            prepared.push(`${slot}@${local()}`);
            return async () => {
                attempted.push(`${slot}@${local()}`);
                return { success: true, title: "Booked", message: "ok" };
            };
        }),
        notify: vi.fn(async () => {}),
        log: vi.fn(),
    };
    return { deps, prepared, attempted };
}

describe("recurring booking cycle", () => {
    // Winter (EET, +02:00) and summer (EEST, +03:00) use the same local times.
    it.each([
        ["winter", "2026-11-18T08:00:00+02:00", "02-12-2026"],
        ["summer", "2026-07-07T08:00:00+03:00", "21-07-2026"],
    ])("attempts 18:00/18:30 slots at 19:00/19:30 Sofia time in %s", async (_season, iso, bookingDate) => {
        const f = fixture(iso);
        const result = await runBookingCycle(f.deps);

        expect(PREPARE_AHEAD_MS).toBe(5 * 60 * 1000);
        expect(f.prepared).toEqual(["18:00@18:55:00", "18:30@19:25:00"]);
        expect(f.attempted).toEqual(["18:00@19:00:00", "18:30@19:30:00"]);
        expect(f.deps.isSkipped).toHaveBeenCalledWith(bookingDate);
        expect(result).toEqual({ kind: "processed", bookingDate, attemptedSlots: ["18:00", "18:30"] });
    });

    it("skips a slot whose attempt time has passed", async () => {
        const f = fixture("2026-11-18T19:10:00+02:00");
        const result = await runBookingCycle(f.deps);
        expect(f.attempted).toEqual(["18:30@19:30:00"]);
        expect(result).toMatchObject({ kind: "processed", attemptedSlots: ["18:30"] });
    });

    it("checks skips at preparation time, not midnight, and skips without preparing", async () => {
        const f = fixture("2026-11-18T00:00:00+02:00");
        const checkedAt: string[] = [];
        let now = () => "";
        vi.mocked(f.deps.isSkipped).mockImplementation(async () => { checkedAt.push(now()); return true; });
        now = () => f.deps.now().setZone("Europe/Sofia").toFormat("HH:mm");
        const result = await runBookingCycle(f.deps);
        expect(checkedAt).toEqual(["18:55"]);
        expect(f.deps.prepareBooking).not.toHaveBeenCalled();
        expect(f.deps.notify).toHaveBeenCalledWith("Booking Skipped", "Booking for 02-12-2026 was skipped.", "default");
        expect(result).toEqual({ kind: "skipped", bookingDate: "02-12-2026", attemptedSlots: [] });
    });

    it("applies a skip added after the first slot was booked", async () => {
        const f = fixture("2026-11-18T08:00:00+02:00");
        // 18:00 preparation check passes; 18:30 preparation check skips.
        vi.mocked(f.deps.isSkipped).mockResolvedValueOnce(false).mockResolvedValue(true);
        const result = await runBookingCycle(f.deps);
        expect(f.attempted).toEqual(["18:00@19:00:00"]);
        expect(f.deps.prepareBooking).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ kind: "skipped", bookingDate: "02-12-2026", attemptedSlots: ["18:00"] });
    });

    it("reads skip-dates.txt only at preparation time, never right before booking", async () => {
        const f = fixture("2026-11-18T08:00:00+02:00");
        const checkedAt: string[] = [];
        vi.mocked(f.deps.isSkipped).mockImplementation(async () => {
            checkedAt.push(f.deps.now().setZone("Europe/Sofia").toFormat("HH:mm:ss"));
            return false;
        });
        const result = await runBookingCycle(f.deps);
        expect(checkedAt).toEqual(["18:55:00", "19:25:00"]);
        expect(f.attempted).toEqual(["18:00@19:00:00", "18:30@19:30:00"]);
        expect(result.kind).toBe("processed");
    });

    it("does not book a slot when skip-dates.txt cannot be read, then tries the next slot", async () => {
        const f = fixture("2026-11-18T08:00:00+02:00");
        vi.mocked(f.deps.isSkipped).mockRejectedValueOnce(new Error("ENOENT")).mockResolvedValue(false);
        const result = await runBookingCycle(f.deps);
        expect(f.deps.notify).toHaveBeenCalledWith("Booking Error", "02-12-2026 18:00: could not read skip-dates.txt (ENOENT); not booked.");
        expect(f.attempted).toEqual(["18:30@19:30:00"]);
        expect(result).toMatchObject({ kind: "processed", attemptedSlots: ["18:30"] });
    });

    it("sleeps through the weekend without checking skips", async () => {
        const f = fixture("2026-11-21T08:00:00+02:00"); // Saturday
        const result = await runBookingCycle(f.deps);
        expect(f.deps.isSkipped).not.toHaveBeenCalled();
        expect(result.kind).toBe("weekend");
        expect(f.deps.sleep).toHaveBeenCalledWith(40 * 60 * 60 * 1000); // until Monday 00:00
    });

    it("keeps going after a failed preparation and notifies", async () => {
        const f = fixture("2026-11-18T08:00:00+02:00");
        const original = f.deps.prepareBooking;
        vi.mocked(f.deps.prepareBooking).mockImplementationOnce(async () => { throw new Error("schedule returned 2026-12-02 17:30:00 instead of 2026-12-02 18:00"); });
        const result = await runBookingCycle(f.deps);
        expect(original).toHaveBeenCalledTimes(2);
        expect(f.deps.notify).toHaveBeenCalledWith("Booking Error", "02-12-2026 18:00: preparation failed: schedule returned 2026-12-02 17:30:00 instead of 2026-12-02 18:00");
        expect(f.attempted).toEqual(["18:30@19:30:00"]);
        expect(result).toMatchObject({ kind: "processed", attemptedSlots: ["18:30"] });
    });
});

describe("retryBooking", () => {
    function clock() {
        let t = 0;
        return { nowMs: () => t, sleep: vi.fn(async (ms: number) => { t += ms; }), log: vi.fn() };
    }

    it("retries rejections for 4 s at 250 ms and reports the last response", async () => {
        const c = clock();
        const book = vi.fn(async () => ({ success: false, title: "Session Not Booked", message: "You cannot book this far in advance" }));
        const result = await retryBooking(book, c);
        expect(book).toHaveBeenCalledTimes(16);
        expect(result).toEqual({ success: false, title: "Session Not Booked", message: "No success within 4 s (16 attempts). Last response: You cannot book this far in advance" });
    });

    it("logs success and stops", async () => {
        const c = clock();
        const book = vi.fn()
            .mockResolvedValueOnce({ success: false, title: "x", message: "not yet" })
            .mockResolvedValueOnce({ success: true, title: "Session Booked", message: "Booked." });
        const result = await retryBooking(book, c);
        expect(result.success).toBe(true);
        expect(book).toHaveBeenCalledTimes(2);
        expect(c.log).toHaveBeenCalledWith("Attempt #2 (+250 ms, 0 ms round trip) succeeded.");
    });

    it("never retries a non-retryable result such as the waiting list", async () => {
        const c = clock();
        const waiting = { success: false, retryable: false, title: "Waiting List", message: "placed on the waiting list" };
        const book = vi.fn(async () => waiting);
        expect(await retryBooking(book, c)).toBe(waiting);
        expect(book).toHaveBeenCalledTimes(1);
    });
});

describe("precise timing", () => {
    it("sleeps until the spin window, then busy-waits and never fires early", async () => {
        let t = 0;
        const nowMs = () => t++; // clock advances 1 ms per read while spinning
        const sleep = vi.fn(async (ms: number) => { t += ms + 7; }); // timer wakes 7 ms late
        await waitUntil(10_000, nowMs, sleep, 30);
        expect(sleep).toHaveBeenCalledWith(9_970);
        expect(t - 1).toBeGreaterThanOrEqual(10_000);
        expect(t - 1).toBeLessThanOrEqual(10_001);
    });

    it("starts warm-up 2 s before booking and fires exactly at the target", async () => {
        let clock = DateTime.fromISO("2026-11-18T08:00:00+02:00", { setZone: true });
        const at = () => clock.setZone("Europe/Sofia").toFormat("HH:mm:ss.SSS");
        const events: string[] = [];
        const deps: SchedulerDependencies = {
            now: () => clock,
            sleep: vi.fn(async (ms) => { clock = clock.plus({ milliseconds: ms }); }),
            isSkipped: vi.fn(async () => false),
            prepareBooking: vi.fn(async (slot: string) =>
                Object.assign(
                    async () => { events.push(`book ${slot} ${at()}`); return { success: true, title: "Booked", message: "ok" }; },
                    { warmUp: async () => { events.push(`warm ${slot} ${at()}`); } },
                ),
            ),
            notify: vi.fn(async () => {}),
            log: vi.fn(),
        };
        await runBookingCycle(deps);
        expect(events).toEqual([
            "warm 18:00 18:59:58.000", "book 18:00 19:00:00.000",
            "warm 18:30 19:29:58.000", "book 18:30 19:30:00.000",
        ]);
        // Warm-up duration depends on the fake sleep advancing the clock eagerly; only the format matters here.
        expect(deps.log).toHaveBeenCalledWith(expect.stringMatching(/^Slot 18:00: fired at 19:00:00\.000 \(\+0 ms after fire time; clock correction \+0 ms; warm-up done in \d+ ms\)\.$/));
    });

    it("shifts warm-up and fire time by the measured clock correction", async () => {
        let clock = DateTime.fromISO("2026-12-07T08:00:00+02:00", { setZone: true });
        const at = () => clock.setZone("Europe/Sofia").toFormat("HH:mm:ss.SSS");
        const events: string[] = [];
        const deps: SchedulerDependencies = {
            now: () => clock,
            sleep: vi.fn(async (ms) => { clock = clock.plus({ milliseconds: ms }); }),
            isSkipped: vi.fn(async () => false),
            prepareBooking: vi.fn(async (slot: string) =>
                Object.assign(
                    async () => { events.push(`book ${slot} ${at()}`); return { success: true, title: "Booked", message: "ok" }; },
                    { warmUp: async () => { events.push(`warm ${slot} ${at()}`); }, fireOffsetMs: slot === "18:00" ? 4180 : -120 },
                ),
            ),
            notify: vi.fn(async () => {}),
            log: vi.fn(),
        };
        await runBookingCycle(deps);
        expect(events).toEqual([
            "warm 18:00 19:00:02.180", "book 18:00 19:00:04.180", // PC 4.18 s ahead: fire later
            "warm 18:30 19:29:57.880", "book 18:30 19:29:59.880", // PC 0.12 s behind: fire earlier
        ]);
        expect(deps.log).toHaveBeenCalledWith(expect.stringContaining("clock correction +4180 ms"));
    });
});
