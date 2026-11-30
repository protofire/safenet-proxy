import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ZodError } from "zod";
import { SenderRejectedError, SenderUnavailableError } from "../sender/errors.js";

export class InsufficientBalanceError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "InsufficientBalanceError";
	}
}

export const handleError = (error: unknown) => {
	// 402 rather than 5xx: an underfunded payer won't recover within a client's retry
	// window, so callers should fail immediately instead of retrying.
	if (error instanceof InsufficientBalanceError) {
		return {
			response: {
				success: false,
				message: error.message,
			},
			code: 402 as ContentfulStatusCode,
		};
	}
	// 503 so webhooks retry later; nothing was necessarily sent.
	if (error instanceof SenderUnavailableError) {
		console.error(error.message);
		return {
			response: { success: false, message: "Transaction relayer is unavailable" },
			code: 503 as ContentfulStatusCode,
		};
	}
	if (error instanceof SenderRejectedError) {
		console.error(error.message);
		return {
			response: { success: false, message: "Transaction relayer refused the transaction" },
			code: 502 as ContentfulStatusCode,
		};
	}
	if (error instanceof ZodError) {
		return {
			response: {
				success: false,
				message: "Validation failed",
				issues: error.issues,
			},
			code: 400 as ContentfulStatusCode,
		};
	}
	if (error instanceof Error) {
		return {
			response: {
				success: false,
				message: error.message,
			},
			code: 500 as ContentfulStatusCode,
		};
	}
	return {
		response: {
			success: false,
			message: "Unknown error",
		},
		code: 500 as ContentfulStatusCode,
	};
};
