import type { Address } from "viem";
import { describe, expect, it, vi } from "vitest";
import { type GatewayConfig, ScreeningRefusedError, screenAddresses } from "./screening.js";

const PAYER: Address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const SAFE: Address = "0x1280C3d641ad0517918e0E4C41F4AD25f6b39144";
const TOKEN = "gateway-token";

const json = (body: unknown, status: number) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function gateway(respond: (init: RequestInit) => Promise<Response>, timeoutMs?: number) {
	const fetchMock = vi.fn((_url: string, init: RequestInit) => respond(init));
	const config: GatewayConfig = {
		url: "https://gateway.example.com/",
		auth: TOKEN,
		timeoutMs,
		fetch: fetchMock as unknown as typeof fetch,
	};
	return { config, fetchMock };
}

async function refusal(config: GatewayConfig): Promise<ScreeningRefusedError> {
	try {
		await screenAddresses(config, 42161, [PAYER, SAFE]);
	} catch (e: unknown) {
		expect(e).toBeInstanceOf(ScreeningRefusedError);
		return e as ScreeningRefusedError;
	}
	throw new Error("expected a refusal");
}

describe("screenAddresses", () => {
	it("posts the addresses to the gateway with its service auth", async () => {
		const { config, fetchMock } = gateway(async () => json({ result: "clear", list: null }, 200));

		await screenAddresses(config, 42161, [PAYER, SAFE]);

		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe("https://gateway.example.com/v1/chains/42161/sanctions/screen");
		expect(init.method).toBe("POST");
		expect(init.headers).toMatchObject({ Authorization: `Basic ${TOKEN}` });
		expect(JSON.parse(init.body as string)).toEqual({ addresses: [PAYER, SAFE], source: "safenet-check" });
	});

	it.each(["clear", "disabled"])("accepts a %s result", async (result) => {
		const { config } = gateway(async () => json({ result }, 200));
		await expect(screenAddresses(config, 42161, [PAYER, SAFE])).resolves.toBeUndefined();
	});

	it("refuses with SANCTIONED on a hit", async () => {
		const { config } = gateway(async () => json({ code: "SANCTIONED", message: "nope" }, 403));
		const error = await refusal(config);
		expect(error.code).toBe("SANCTIONED");
		expect(error.status).toBe(403);
	});

	it.each([
		["the list is unavailable", async () => json({ code: "SCREENING_UNAVAILABLE" }, 503)],
		["the gateway rejects our auth", async () => json({ statusCode: 403, message: "Forbidden resource" }, 403)],
		["the gateway errors", async () => json({}, 500)],
		["a 200 without a result", async () => json({ ok: true }, 200)],
		["a 200 that is not JSON", async () => new Response("<html>", { status: 200 })],
		[
			"the gateway is unreachable",
			async (): Promise<Response> => {
				throw new TypeError("fetch failed");
			},
		],
	])("fails closed with SCREENING_UNAVAILABLE when %s", async (_, respond) => {
		const { config } = gateway(respond);
		const error = await refusal(config);
		expect(error.code).toBe("SCREENING_UNAVAILABLE");
		expect(error.status).toBe(503);
	});

	it("fails closed with SCREENING_UNAVAILABLE on a timeout", async () => {
		const { config } = gateway(
			(init) =>
				new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason))),
			20,
		);
		const error = await refusal(config);
		expect(error).toMatchObject({ code: "SCREENING_UNAVAILABLE", reason: "gateway timed out" });
	});

	it("never puts the gateway token in the refusal", async () => {
		const { config } = gateway(async () => json({}, 401));
		const error = await refusal(config);
		expect(`${error.message} ${error.reason}`).not.toContain(TOKEN);
	});
});
