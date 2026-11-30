import z from "zod";
import { transactionEventTypeSchema } from "../safe/schemas.js";
import { checkedAddressSchema } from "../utils/schemas.js";
import { supportedChains } from "./chains.js";

export const supportedChainsSchema = z.coerce
	.number()
	.pipe(z.union(supportedChains.map((chain) => z.literal(chain.id))));

const jsonStringToRecord = <V extends z.ZodTypeAny>(valueSchema: V) =>
	z.preprocess((val) => (typeof val === "string" ? JSON.parse(val) : val), z.record(z.string(), valueSchema));

export const consensusConfigSchema = z.object({
	address: checkedAddressSchema,
	oracle: checkedAddressSchema.optional(),
	// If set, transactions received via the sampled endpoint are not proposed to this consensus contract.
	disableSampled: z.boolean().default(false),
});

export const configSchema = z
	.object({
		// OpenZeppelin Relayer that signs and sends every transaction (the proxy holds no key).
		OZ_URL: z.url(),
		OZ_API_KEY: z.string().min(1),
		// Chain ID → OZ relayer id, e.g. {"100":"gnosis","42161":"arbitrum"}.
		OZ_RELAYER_IDS: jsonStringToRecord(z.string().min(1)),
		SAFE_API_KEY: z.string().optional(),
		RPC_URLS: jsonStringToRecord(z.url()),
		TX_SERVICE_URLS: jsonStringToRecord(z.url()),
		CONSENSUS_CONFIGS: jsonStringToRecord(z.array(consensusConfigSchema).nonempty()),
		CHAIN_IDS: z.preprocess((val) => {
			const str = typeof val === "string" ? val : "11155111";
			return str.split(",").map((s) => s.trim());
		}, z.array(supportedChainsSchema)),
		SAMPLE_RATE: z.coerce.number().default(10),
		// Safe transaction service webhook type that should be processed.
		WEBHOOK_TYPE: transactionEventTypeSchema.default("EXECUTED_MULTISIG_TRANSACTION"),
	})
	.superRefine((config, ctx) => {
		for (const id of config.CHAIN_IDS) {
			if (config.RPC_URLS[String(id)] === undefined) {
				ctx.addIssue({ code: "custom", message: `RPC_URLS missing entry for chain ${id}` });
			}
			if (config.CONSENSUS_CONFIGS[String(id)] === undefined) {
				ctx.addIssue({
					code: "custom",
					message: `CONSENSUS_CONFIGS missing entry for chain ${id}`,
				});
			}
			if (config.OZ_RELAYER_IDS[String(id)] === undefined) {
				ctx.addIssue({ code: "custom", message: `OZ_RELAYER_IDS missing entry for chain ${id}` });
			}
		}
	});
