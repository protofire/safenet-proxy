import type { Context } from "hono";
import type { Address } from "viem";
import type { AppBindings } from "../config/types.js";
import { handleError } from "../utils/errors.js";
import { CHECK_FEE, CHECKS_CHAIN_ID, type ChecksConfig, checksConfigSchema, USDC_ADDRESS } from "./config.js";
import { checkParamsSchema, checkRequestSchema, quoteQuerySchema } from "./schemas.js";
import { ScreeningRefusedError, screenAddresses } from "./screening.js";
import type { CheckStore } from "./store.js";
import type { Check } from "./types.js";
import { originClient } from "./usdc.js";
import { CheckRequestError, isReopenable, validateCheckRequest } from "./validation.js";

type AppContext = Context<{ Bindings: AppBindings }>;

type Screened = { endpoint: string; chainId: number; safe: Address; payer: Address };

// With ?safe=&payer=, the payer and the Safe are screened before the UI builds any payment (the
// Safe path can create its payment before POST /v1/checks). Without them, only the fee is returned.
export const handleQuote = async (c: AppContext) => {
	try {
		const chainId = Number(c.req.param("chainId"));
		if (chainId !== CHECKS_CHAIN_ID) {
			return c.json({ success: false, message: `Paid checks are only supported on chain ${CHECKS_CHAIN_ID}` }, 400);
		}
		requireStore(c);
		const config = checksConfigSchema.parse(c.env);
		const query = quoteQuerySchema.parse(c.req.query());
		if (query.safe !== undefined && query.payer !== undefined) {
			await screen(config, { endpoint: "quote", chainId, safe: query.safe, payer: query.payer });
		}
		return c.json({ token: USDC_ADDRESS, fee: CHECK_FEE.toString(), feeCollector: config.feeCollector, chainId });
	} catch (e: unknown) {
		if (e instanceof ScreeningRefusedError) {
			return refusal(c, e);
		}
		const { response, code } = handleError(e);
		return c.json(response, code);
	}
};

export const handleCreateCheck = async (c: AppContext) => {
	try {
		const store = requireStore(c);
		const request = checkRequestSchema.parse(await c.req.json());
		if (request.chainId !== CHECKS_CHAIN_ID) {
			return c.json({ success: false, message: `Paid checks are only supported on chain ${CHECKS_CHAIN_ID}` }, 400);
		}
		const config = checksConfigSchema.parse(c.env);
		const newCheck = await validateCheckRequest({ config, client: originClient(config.rpcUrl), store }, request);
		// Before the check is stored: the worker takes the payment only for stored checks.
		await screen(config, { endpoint: "checks", chainId: request.chainId, safe: newCheck.safe, payer: newCheck.payer });

		// A previous expired or unpaid attempt holds the same unique nonce / payment hash; replace it.
		const previous = store.getCheckByTx(request.chainId, request.safeTxHash);
		if (previous !== undefined && isReopenable(previous)) {
			store.deleteCheck(previous.id);
		}
		const check = store.insertCheck(newCheck);
		console.info(
			JSON.stringify({ event: "check_created", id: check.id, status: check.status, type: check.payment_type }),
		);
		return c.json({ id: check.id, status: check.status }, 202);
	} catch (e: unknown) {
		if (e instanceof CheckRequestError) {
			const body = e.existing
				? { ...checkView(e.existing), message: e.message }
				: { success: false, message: e.message };
			return c.json(body, e.status);
		}
		if (e instanceof ScreeningRefusedError) {
			return refusal(c, e);
		}
		const { response, code } = handleError(e);
		return c.json(response, code);
	}
};

export const handleGetCheck = (c: AppContext) => {
	try {
		const store = requireStore(c);
		const params = checkParamsSchema.parse(c.req.param());
		const check = store.getCheckByTx(params.chainId, params.safeTxHash);
		if (check === undefined) {
			return c.json({ success: false, message: "Check not found" }, 404);
		}
		return c.json(checkView(check));
	} catch (e: unknown) {
		const { response, code } = handleError(e);
		return c.json(response, code);
	}
};

// Logs the refusal (fail closed: a hit and any screening error both refuse) and rethrows it.
async function screen(config: ChecksConfig, screened: Screened): Promise<void> {
	try {
		await screenAddresses(config.gateway, screened.chainId, [screened.payer, screened.safe]);
	} catch (e: unknown) {
		const error =
			e instanceof ScreeningRefusedError ? e : new ScreeningRefusedError("SCREENING_UNAVAILABLE", String(e));
		console.warn(JSON.stringify({ event: "check_refused", code: error.code, reason: error.reason, ...screened }));
		throw error;
	}
}

function refusal(c: AppContext, error: ScreeningRefusedError) {
	return c.json({ success: false, code: error.code, message: error.message }, error.status);
}

function requireStore(c: AppContext): CheckStore {
	if (c.env.CHECKS_STORE === undefined) {
		throw new Error("Paid checks are not enabled (FEE_COLLECTOR is not configured)");
	}
	return c.env.CHECKS_STORE;
}

export function checkView(check: Check) {
	return {
		id: check.id,
		status: check.status,
		paymentType: check.payment_type,
		paymentTxHash: check.payment_tx_hash,
		proposalTxHash: check.proposal_tx_hash,
		error: check.last_error,
	};
}
