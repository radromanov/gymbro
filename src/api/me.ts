import { SessionError } from "../errors.js";
import { IMeResponse } from "./interfaces.js";
import { describeError, hit, sleep } from "../utils.js";
import { logger } from "../logger.js";

export const me = async (accessToken: string) => {
    logger.info("Fetching profile...");
    try {
        const data = await hit<IMeResponse>("/users/me", "GET", {
            headers: [["Authorization", `Bearer ${accessToken}`]],
            requireOk: true,
        });
        if (typeof data?.id !== "number") {
            throw new Error("response has no user id");
        }
        logger.info("Profile fetched.");
        await sleep(3000);
        return data;
    } catch (e) {
        throw new SessionError(`profile request failed: ${describeError(e)}`);
    }
};
