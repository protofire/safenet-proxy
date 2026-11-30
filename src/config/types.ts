import type z from "zod";
import type { CheckStore } from "../checks/store.js";
import type { Sender } from "../sender/types.js";
import type { configSchema, consensusConfigSchema } from "./schemas.js";

export type Config = z.infer<typeof configSchema>;
export type ConsensusConfig = z.infer<typeof consensusConfigSchema>;

export type AppBindings = {
	[key: string]: unknown;
	SENDER: Sender;
	// Only set when paid checks (Phase 2 POC) are enabled.
	CHECKS_STORE?: CheckStore;
};
