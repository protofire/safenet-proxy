import type { Address } from "viem";
import z from "zod";

export type GatewayConfig = { url: string; auth: string; timeoutMs?: number; fetch?: typeof fetch };

export type ScreeningRefusalCode = "SANCTIONED" | "SCREENING_UNAVAILABLE";

const DEFAULT_TIMEOUT_MS = 5_000;
const SOURCE = "safenet-check";

// The gateway answers 200 { result: "clear" | "disabled" }, 403 { code: "SANCTIONED" } on a hit,
// and 503 { code: "SCREENING_UNAVAILABLE" } when its list is unavailable.
const clearResponseSchema = z.object({ result: z.enum(["clear", "disabled"]) });
const refusalResponseSchema = z.object({ code: z.string() });

// Refusal to accept a check. `reason` is for logs only and never contains secrets.
export class ScreeningRefusedError extends Error {
	constructor(
		readonly code: ScreeningRefusalCode,
		readonly reason: string,
	) {
		super(code === "SANCTIONED" ? "One or more addresses cannot be accepted" : "Sanctions screening is unavailable");
		this.name = "ScreeningRefusedError";
	}

	get status(): 403 | 503 {
		return this.code === "SANCTIONED" ? 403 : 503;
	}
}

// Screens addresses through the gateway's sanctions list. Fails closed: resolves only on an
// explicit clear/disabled answer and throws ScreeningRefusedError on a hit or any error.
export async function screenAddresses(gateway: GatewayConfig, chainId: number, addresses: Address[]): Promise<void> {
	const url = `${gateway.url.replace(/\/+$/, "")}/v1/chains/${chainId}/sanctions/screen`;
	let response: Response;
	try {
		response = await (gateway.fetch ?? fetch)(url, {
			method: "POST",
			headers: { Authorization: `Basic ${gateway.auth}`, "Content-Type": "application/json" },
			body: JSON.stringify({ addresses, source: SOURCE }),
			signal: AbortSignal.timeout(gateway.timeoutMs ?? DEFAULT_TIMEOUT_MS),
		});
	} catch (e: unknown) {
		throw unavailable(isTimeout(e) ? "gateway timed out" : `gateway unreachable: ${describe(e)}`);
	}

	const body: unknown = await response.json().catch(() => undefined);
	if (response.status === 200 && clearResponseSchema.safeParse(body).success) {
		return;
	}
	// A 403 without the SANCTIONED code is the gateway's auth guard: a misconfiguration, not a hit.
	if (response.status === 403 && refusalResponseSchema.safeParse(body).data?.code === "SANCTIONED") {
		throw new ScreeningRefusedError("SANCTIONED", "gateway reported a sanctions hit");
	}
	throw unavailable(`gateway answered ${response.status}${response.status === 403 ? " (check GATEWAY_AUTH)" : ""}`);
}

function unavailable(reason: string): ScreeningRefusedError {
	return new ScreeningRefusedError("SCREENING_UNAVAILABLE", reason);
}

function isTimeout(e: unknown): boolean {
	return e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
}

function describe(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}
