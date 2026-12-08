import { loadEnv } from "../config.js";
import { LoginError } from "../errors.js";
import { ILoginResponse } from "./interfaces.js";
import { describeError, hit, sleep } from "../utils.js";
import { logger } from "../logger.js";

const env = loadEnv();

export const login = async () => {
    logger.info("Logging in...");
    try {
        const data = await hit<ILoginResponse>("/login", "POST", {
            body: { username: env.MYGYM_EMAIL, password: env.MYGYM_PASS },
            headers: [["Content-Length", "83"]],
            requireOk: true,
        });
        if (typeof data?.accessToken !== "string") {
            throw new Error("response has no access token");
        }
        logger.info("Logged in.");
        await sleep(3000);
        return data;
    } catch (e) {
        throw new LoginError(`login failed: ${describeError(e)}`);
    }
};
