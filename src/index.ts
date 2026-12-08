import { DateTime } from "luxon";
import { AppError, SessionError } from "./errors.js";
import {
    processFileLineByLine,
    describeError,
    hit,
    sleep,
    TIME_ZONE,
    getSession,
} from "./utils.js";
import { NtfyVendor } from "./notifications/vendors/ntfy.js";
import { API } from "./api/index.js";
import {
    retryBooking,
    runBookingCycle,
    sleepUntilTomorrow,
    RETRY_DURATION_MS,
    RETRY_INTERVAL_MS,
    waitUntil,
    type BookingResult,
    type PreparedBooking,
} from "./core.js";
import { skipEntryMatches } from "./skip-dates.js";
import { logger } from "./logger.js";
import {
    describeBounds,
    fireCorrection,
    offsetBounds,
    probeClock,
    samplesSince,
} from "./clock.js";

const notif = new NtfyVendor();

const LOGIN_ATTEMPTS = 3;
const LOGIN_RETRY_MS = 20_000;

async function loginWithRetry() {
    for (let attempt = 1; ; attempt++) {
        try {
            return await API.Login();
        } catch (error) {
            if (attempt >= LOGIN_ATTEMPTS) throw error;
            logger.warn(
                `Login attempt ${attempt}/${LOGIN_ATTEMPTS} failed: ${describeError(error)}. ` +
                    `Retrying in ${LOGIN_RETRY_MS / 1000} s.`,
            );
            await sleep(LOGIN_RETRY_MS);
        }
    }
}

// Login/profile from the first slot, reused by later slots of the same
// booking date while the token stays valid well past the booking attempt.
const TOKEN_MARGIN_MS = 15 * 60 * 1000;
let auth:
    | { bookingDate: string; accessToken: string; userId: number; expiresAt: number }
    | undefined;

async function authenticate(bookingDate: string) {
    if (
        auth &&
        auth.bookingDate === bookingDate &&
        auth.expiresAt - Date.now() > TOKEN_MARGIN_MS
    ) {
        logger.info("Reusing login from earlier slot.");
        return auth;
    }

    auth = undefined;
    const user = await loginWithRetry();
    const me = await API.GetMe(user.accessToken);
    // Unknown lifetime: use once, never cache.
    const expiresAt =
        typeof user.expiresIn === "number" && user.expiresIn > 0
            ? Date.now() + user.expiresIn * 1000
            : 0;
    const fresh = { bookingDate, accessToken: user.accessToken, userId: me.id, expiresAt };
    if (expiresAt) auth = fresh;
    return fresh;
}

async function prepareBooking(
    slotTime: string,
    bookingDate: string,
): Promise<PreparedBooking> {
    const label = `${bookingDate} ${slotTime}`;
    const preparedFrom = Date.now();
    const expectedDate = DateTime.fromFormat(bookingDate, "dd-MM-yyyy").toISODate()!;
    const { accessToken, userId } = await authenticate(bookingDate);
    const schedule = await API.GetSchedule(accessToken, expectedDate);
    const session = getSession(schedule, slotTime);

    // getSession() picks by position; confirm it is really the requested class.
    if (
        !session ||
        session.date !== expectedDate ||
        session.startTime?.slice(0, 5) !== slotTime
    ) {
        throw new SessionError(
            `schedule returned ${session ? `${session.date} ${session.startTime}` : "no session"} ` +
                `instead of ${expectedDate} ${slotTime}`,
        );
    }

    // This closure is not invoked until the scheduler reaches the
    // calculated attempt time.
    const attempt = async () => {
        const bookingFrom = Date.now();
        const result = await retryBooking(
            async (): Promise<BookingResult> => {
                const bookData = await API.Book(accessToken, session, userId);

                if ("message" in bookData) {
                    // Rejection (e.g. booking window not open yet): retry.
                    return {
                        success: false,
                        title: "Session Not Booked",
                        message: bookData.message,
                    };
                }

                const status = bookData.status?.name;
                if (status === "BOOKED") {
                    return {
                        success: true,
                        title: "Session Booked",
                        message: `Booked ${label}.`,
                    };
                }

                // Never re-POST once the API has accepted the request in some
                // other state; a retry could create duplicate entries.
                if (status === "WAITING") {
                    return {
                        success: false,
                        retryable: false,
                        title: "Waiting List",
                        message: `${label} is taken; placed on the waiting list.`,
                    };
                }

                return {
                    success: false,
                    retryable: false,
                    title: "Booking Unconfirmed",
                    message: `${label}: unexpected booking status "${String(status)}"; check the app.`,
                };
            },
            {
                nowMs: Date.now,
                sleep,
                intervalMs: RETRY_INTERVAL_MS,
                maxDurationMs: RETRY_DURATION_MS,
                log: (message) => logger.info(`Slot ${slotTime}: ${message}`),
            },
        );

        // Shows whether rejections happened while the server was still
        // before the opening time.
        logger.info(
            `Slot ${slotTime}: clock during booking: ${describeBounds(offsetBounds(samplesSince(bookingFrom)))}.`,
        );

        // A retry deadline result carries no date/slot; add it for the push.
        return result.success || result.retryable === false
            ? result
            : { ...result, message: `${label}: ${result.message}` };
    };

    // Harmless authenticated read to the same host, so the booking POST
    // reuses an open keep-alive connection.
    const warmUp = async () => {
        await hit("/users/me", "GET", {
            headers: [["Authorization", `Bearer ${accessToken}`]],
        });
    };

    // Measure the server clock (Date headers) so the booking fires by the
    // server's time, not this PC's. Uses the same harmless read as warm-up.
    await probeClock(warmUp, { nowMs: Date.now, sleep });
    const { correctionMs, note } = fireCorrection(
        offsetBounds(samplesSince(preparedFrom)),
    );
    logger.info(`Slot ${slotTime}: clock: ${note}.`);

    return Object.assign(attempt, { warmUp, fireOffsetMs: correctionMs });
}

async function scheduler(): Promise<never> {
    logger.info(`Scheduler started. Time zone ${TIME_ZONE}.`);

    while (true) {
        const result = await runBookingCycle({
            now: () => DateTime.now().setZone(TIME_ZONE),
            sleep,
            isSkipped: (bookingDate) =>
                processFileLineByLine("./skip-dates.txt", (line) =>
                    skipEntryMatches(line, bookingDate, logger.warn),
                ),
            prepareBooking,
            waitUntil: (targetMs) => waitUntil(targetMs, Date.now, sleep),
            notify: (title, message, priority) =>
                notif.send(title, message, priority),
            log: logger.info,
        });

        // The weekend branch already slept until Monday.
        if (result.kind === "weekend") {
            continue;
        }

        const slots = result.attemptedSlots.length
            ? result.attemptedSlots.join(", ")
            : "none";
        logger.info(
            `Cycle done for ${result.bookingDate}` +
                `${result.kind === "skipped" ? " (skipped)" : ""}; slots attempted: ${slots}.`,
        );

        // Processed and skipped cycles both resume tomorrow.
        await sleepUntilTomorrow(
            DateTime.now().setZone(TIME_ZONE),
            sleep,
            logger.info,
        );
    }
}

scheduler().catch((e) => {
    if (e instanceof AppError) {
        logger.error(e.name, e.toJSON());
    } else {
        logger.error("Unhandled error", e);
    }

    process.exit(1);
});
