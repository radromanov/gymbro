import fs from "fs";
import readline from "readline";
import { URLSearchParams } from "url";
import { loadEnv } from "./config.js";
import { AppError, HttpError, MethodError } from "./errors.js";
import { recordServerDate } from "./clock.js";
import { DateTime } from "luxon";
import { ISchedule } from "./api/interfaces.js";

const DEFAULT_HEADERS: readonly [string, string][] = [
    ["Accept", "application/json, text/plain, */*"],
    ["Accept-Encoding", "gzip, deflate, br, zstd"],
    ["Accept-Language", "en-US,en;q=0.9"],
    ["Bypass-Tunnel-Reminder", "*"],
    ["Content-Type", "application/json"],
    ["Origin", "https://app.octivfitness.com"],
    ["Referrer", "https://app.octivfitness.com"],
    ["Priority", "u=1, i"],
    [
        "Sec-Ch-Ua",
        '"Chromium";v="148", "Google Chrome";v="148", "Not/A)Brand";v="99"',
    ],
    ["Sec-Ch-Ua-Mobile", "?0"],
    ["Sec-Ch-Ua-Platform", '"Windows"'],
    ["Sec-Fetch-Dest", "empty"],
    ["Sec-Fetch-Mode", "cors"],
    ["Sec-Fetch-Site", "same-site"],
    [
        "User-Agent",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36",
    ],
    ["X-Camelcase", "true"],
    // ["Content-Length", "83"],
];

export const NEXT_SLOT_DAYS = 14;
export const TIME_ZONE = "Europe/Sofia";

const env = loadEnv();

/** Short, single-line, credential-free excerpt of a response body. */
const excerpt = (text: string): string => {
    let out = text.replace(/\s+/g, " ").trim();
    for (const secret of [env.MYGYM_EMAIL, env.MYGYM_PASS]) {
        if (secret) out = out.split(secret).join("[redacted]");
    }
    return out.length > 200 ? `${out.slice(0, 200)}...` : out || "(empty body)";
};

/** Error text including the low-level cause code (ENOTFOUND, ECONNRESET, ...). */
export const describeError = (e: unknown): string => {
    if (!(e instanceof Error)) return String(e);
    const code = (e.cause as { code?: unknown } | undefined)?.code;
    return typeof code === "string" ? `${e.message} (${code})` : e.message;
};

export const hit = async <T>(
    endpoint: string,
    method: string,
    opts?: {
        body?: Record<string, any>;
        headers?: [string, string][];
        queryparams?: Record<string, string>;
        /** Throw HttpError on a non-2xx status instead of returning the body. */
        requireOk?: boolean;
    },
): Promise<T> => {
    if (method !== "GET" && method !== "POST" && method !== "PUT") {
        throw new MethodError("unknown method. Allowed: GET, POST, PUT");
    }

    const query =
        method === "GET" && opts?.queryparams
            ? "?" + new URLSearchParams(opts.queryparams)
            : "";

    const sendMs = Date.now();
    const resp = await fetch(env.API_URL + endpoint + query, {
        method,
        headers: [...DEFAULT_HEADERS, ...(opts?.headers || [])],
        body: method === "GET" ? undefined : JSON.stringify(opts?.body),
    });
    recordServerDate(resp.headers.get("date"), sendMs, Date.now());

    const text = await resp.text();
    if (opts?.requireOk && !resp.ok) {
        throw new HttpError(resp.status, excerpt(text));
    }
    try {
        return JSON.parse(text) as T;
    } catch {
        throw new HttpError(resp.status, `non-JSON response: ${excerpt(text)}`);
    }
};

export const sleep = (ms: number): Promise<void> => {
    return new Promise((resolve) => setTimeout(resolve, ms));
};

export const getNextBookingDate = () => {
    return DateTime.now()
        .setZone(TIME_ZONE)
        .startOf("day")
        .plus({ days: NEXT_SLOT_DAYS })
        .toFormat("dd-MM-yyyy");
};

/**
 * @param time HH:MM format.
 * @returns `time` in milliseconds (today).
 */
export const getTimeInMs = (time: string) => {
    const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
    if (!match) {
        throw new AppError(`invalid time format in getTimeInMs: ${time}. Must be in HH:MM format.`)
    }
    const [, hour, minute] = match;
    const target = DateTime.now()
        .setZone(TIME_ZONE)
        .set({
            hour: Number(hour),
            minute: Number(minute),
            second: 0,
            millisecond: 0,
        });
    return target.toMillis();
}

/**
 * 
 * @param filepath Path relative to project root.
 * @param callback Filtering function. If result is `true`, this function returns `true`.
 * @returns Boolean. `true` is `callback(s)` is satisfied; `false` otherwise.
 */
export const processFileLineByLine = async (filepath: string, callback: (s: string) => boolean) => {
    const fileStream = fs.createReadStream(filepath);
    const rl = readline.createInterface({
        input: fileStream,
        crlfDelay: Infinity,
    });


    for await (const line of rl) {
        if (line.includes("#") || line === "") {
            continue;
        }
        const cleaned = line.trim();

        if (callback(cleaned)) {
            return true;
        }
    }
    return false;
}

export const getSession = (schedule: ISchedule, timeSlot: string) => {
    // Calculate the session index instead of searching for the session
    const [hour, minute] = timeSlot.split(":").map(Number);

    let idx = hour * 2;
    if (minute !== 0) {
        idx += 1; // move the idx by 1 to get the `*:30` session
    }
    
    return schedule.data[idx];
}