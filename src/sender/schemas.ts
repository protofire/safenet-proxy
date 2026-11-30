import z from "zod";
import { checkedAddressSchema, hexDataSchema } from "../utils/schemas.js";

// OZ Relayer 1.8.0 TransactionStatus (serde lowercase).
export const relayerTxStatusSchema = z.enum([
	"pending",
	"sent",
	"submitted",
	"mined",
	"confirmed",
	"failed",
	"canceled",
	"expired",
]);

// OZ Relayer 1.8.0 ApiResponse envelope: { success, data, error }.
const envelope = <T extends z.ZodTypeAny>(data: T) => z.object({ success: z.literal(true), data });

export const relayerResponseSchema = envelope(z.object({ address: checkedAddressSchema }));

export const sendResponseSchema = envelope(z.object({ id: z.string().min(1) }));

export const transactionResponseSchema = envelope(
	z.object({
		id: z.string(),
		status: relayerTxStatusSchema,
		hash: hexDataSchema.nullish(),
		status_reason: z.string().nullish(),
	}),
);

export const errorResponseSchema = z.object({ error: z.string().nullish() });
