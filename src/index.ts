import { serve } from "@hono/node-server";
import { z } from "zod";
import { app } from "./app.js";
import { checksConfigSchema, checksEnabled } from "./checks/config.js";
import { CheckStore } from "./checks/store.js";
import { CheckWorker, warnIfOracleAllowanceLow } from "./checks/worker.js";
import { configSchema } from "./config/schemas.js";
import type { AppBindings } from "./config/types.js";
import { OzRelayerSender } from "./sender/oz.js";

const portSchema = z.coerce.number().int().positive().default(8787);
const SHUTDOWN_TIMEOUT_MS = 30_000;

// Fail fast on misconfiguration instead of serving errors.
const config = configSchema.parse(process.env);
const port = portSchema.parse(process.env.PORT);

// Every transaction is signed and sent by the OpenZeppelin Relayer; the proxy holds no key.
const sender = new OzRelayerSender({
	url: config.OZ_URL,
	apiKey: config.OZ_API_KEY,
	relayerIds: config.OZ_RELAYER_IDS,
});
const bindings: AppBindings = { ...process.env, SENDER: sender };

// Phase 2 POC: paid checks run only when FEE_COLLECTOR is configured.
let checkWorker: CheckWorker | undefined;
if (checksEnabled(process.env)) {
	const checksConfig = checksConfigSchema.parse(process.env);
	const store = new CheckStore(checksConfig.dbPath);
	bindings.CHECKS_STORE = store;
	checkWorker = new CheckWorker(store, checksConfig, config, sender);
	checkWorker.start();
	warnIfOracleAllowanceLow(config, sender).catch((e: unknown) =>
		console.error(`Could not check oracle allowance: ${String(e)}`),
	);
	console.info(`Paid checks enabled (store: ${checksConfig.dbPath}, fee collector: ${checksConfig.feeCollector})`);
} else {
	console.info("Paid checks disabled: set FEE_COLLECTOR to enable /v1 endpoints");
}

const server = serve(
	{
		fetch: (request) => app.fetch(request, bindings),
		port,
	},
	(info) => console.info(`Safenet proxy listening on http://${info.address}:${info.port}`),
);

// Let the check worker finish its current round before exiting, so no relayer id is lost.
function shutdown(signal: NodeJS.Signals): void {
	console.info(`Received ${signal}, shutting down`);
	setTimeout(() => {
		console.error("Shutdown timed out, exiting");
		process.exit(1);
	}, SHUTDOWN_TIMEOUT_MS).unref();

	server.close();
	Promise.resolve(checkWorker?.stop())
		.then(() => process.exit(0))
		.catch((e: unknown) => {
			console.error(`Error while stopping the check worker: ${String(e)}`);
			process.exit(1);
		});
}

process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
