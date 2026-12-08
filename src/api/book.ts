import { BookError } from "../errors.js";
import { IBookResponse, IBookResponseTaken, ISlot } from "./interfaces.js";
import { describeError, hit } from "../utils.js";

export const book = async (
    accessToken: string,
    session: ISlot,
    userId: number,
) => {
    try {
        const data = await hit<IBookResponse | IBookResponseTaken>(
            "/class-bookings",
            "POST",
            {
                headers: [["Authorization", `Bearer ${accessToken}`]],
                body: {
                    classDateId: session.id,
                    userId,
                },
            },
        );

        return data;
    } catch (e) {
        // Rejections come back as JSON with `message` (any status) and are
        // returned above; only network/non-JSON failures reach this point.
        throw new BookError(`booking request failed: ${describeError(e)}`);
    }
};
