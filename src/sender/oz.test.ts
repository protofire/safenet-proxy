import type { Address } from "viem";
import { describe, expect, it, vi } from "vitest";
import { SenderConfigError, SenderRejectedError, SenderUnavailableError } from "./errors.js";
import { OzRelayerSender } from "./oz.js";

const OZ_URL = "https://oz.example.com/";
const API_KEY = "super-secret-api-key";
const RELAYER: Address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const TARGET: Address = "0x1280C3d641ad0517918e0E4C41F4AD25f6b39144";
const HASH = `0x${"ab".repeat(32)}`;

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const ok = (data: unknown) => json({ success: true, data, error: null });

function senderWith(fetchImpl: (url: string, init: RequestInit) => Promise<Response>, timeoutMs?: number) {
	const fetchMock = vi.fn(fetchImpl);
	const sender = new OzRelayerSender({
		url: OZ_URL,
		apiKey: API_KEY,
		relayerIds: { "100": "gnosis", "42161": "arbitrum" },
		timeoutMs,
		fetch: fetchMock as unknown as typeof fetch,
	});
	return { sender, fetchMock };
}

async function rejection(promise: Promise<unknown>): Promise<Error> {
	try {
		await promise;
	} catch (e: unknown) {
		return e as Error;
	}
	throw new Error("expected a rejection");
}

describe("OzRelayerSender.send", () => {
	it("posts the transaction to the chain's relayer and returns the OZ id", async () => {
		const { sender, fetchMock } = senderWith(async () => ok({ id: "tx-1", status: "pending", hash: null }));

		const id = await sender.send(100, { to: TARGET, data: "0x1234", gasLimit: 420_000n });

		expect(id).toBe("tx-1");
		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toBe("https://oz.example.com/api/v1/relayers/gnosis/transactions");
		expect(init.method).toBe("POST");
		expect(init.headers).toMatchObject({ Authorization: `Bearer ${API_KEY}` });
		expect(JSON.parse(init.body as string)).toEqual({
			to: TARGET,
			value: 0,
			data: "0x1234",
			speed: "fast",
			gas_limit: 420_000,
		});
	});

	it("omits gas_limit so the relayer estimates it", async () => {
		const { sender, fetchMock } = senderWith(async () => ok({ id: "tx-1" }));

		await sender.send(42161, { to: TARGET, data: "0x" });

		const [url, init] = fetchMock.mock.calls[0];
		expect(url).toContain("/relayers/arbitrum/");
		expect(JSON.parse(init.body as string)).not.toHaveProperty("gas_limit");
	});

	it("fails without calling OZ for a chain without a relayer", async () => {
		const { sender, fetchMock } = senderWith(async () => ok({ id: "tx-1" }));

		expect(await rejection(sender.send(1, { to: TARGET, data: "0x" }))).toBeInstanceOf(SenderConfigError);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each([
		["a 400", () => json({ success: false, data: null, error: "Cannot mix transaction types" }, 400)],
		["a 200 with success: false", () => json({ success: false, data: null, error: "bad request" })],
	])("throws a rejection on %s", async (_, respond) => {
		const { sender } = senderWith(async () => respond());

		const error = await rejection(sender.send(100, { to: TARGET, data: "0x" }));

		expect(error).toBeInstanceOf(SenderRejectedError);
	});

	it.each([
		["a 500", async () => json({ success: false, data: null, error: "boom" }, 500)],
		["a 429", async () => json({}, 429)],
		["an unexpected body", async () => ok({ nope: true })],
		[
			"a network error",
			async (): Promise<Response> => {
				throw new TypeError("fetch failed");
			},
		],
	])("throws an unavailability error on %s", async (_, respond) => {
		const { sender } = senderWith(respond);

		expect(await rejection(sender.send(100, { to: TARGET, data: "0x" }))).toBeInstanceOf(SenderUnavailableError);
	});

	it("times out when OZ does not answer", async () => {
		const { sender } = senderWith(
			(_url, init) =>
				new Promise((_resolve, reject) => {
					init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
				}),
			20,
		);

		const error = await rejection(sender.send(100, { to: TARGET, data: "0x" }));

		expect(error).toBeInstanceOf(SenderUnavailableError);
		expect(error.message).toContain("timed out");
	});

	it("never puts the API key or base URL in error messages", async () => {
		const { sender } = senderWith(async () => json({ success: false, data: null, error: "nope" }, 401));

		const error = await rejection(sender.send(100, { to: TARGET, data: "0x" }));

		expect(error.message).not.toContain(API_KEY);
		expect(error.message).not.toContain("oz.example.com");
	});
});

describe("OzRelayerSender.status", () => {
	it("returns status, hash and reason", async () => {
		const { sender, fetchMock } = senderWith(async () =>
			ok({ id: "tx-1", status: "failed", hash: HASH, status_reason: "nonce consumed" }),
		);

		expect(await sender.status(100, "tx-1")).toEqual({ status: "failed", hash: HASH, reason: "nonce consumed" });
		expect(fetchMock.mock.calls[0][0]).toBe("https://oz.example.com/api/v1/relayers/gnosis/transactions/tx-1");
	});

	it("returns a null hash before the transaction is signed", async () => {
		const { sender } = senderWith(async () => ok({ id: "tx-1", status: "pending", hash: null, status_reason: null }));

		expect(await sender.status(100, "tx-1")).toEqual({ status: "pending", hash: null, reason: null });
	});

	it("treats an unknown status as an unexpected body", async () => {
		const { sender } = senderWith(async () => ok({ id: "tx-1", status: "teleported", hash: null }));

		expect(await rejection(sender.status(100, "tx-1"))).toBeInstanceOf(SenderUnavailableError);
	});
});

describe("OzRelayerSender.address", () => {
	it("returns the relayer's checksummed address and caches it", async () => {
		const { sender, fetchMock } = senderWith(async () => ok({ id: "gnosis", address: RELAYER.toLowerCase() }));

		expect(await sender.address(100)).toBe(RELAYER);
		expect(await sender.address(100)).toBe(RELAYER);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(fetchMock.mock.calls[0][0]).toBe("https://oz.example.com/api/v1/relayers/gnosis");
	});

	it("retries after a failed lookup", async () => {
		const { sender, fetchMock } = senderWith(async () => ok({ id: "gnosis", address: RELAYER }));
		fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));

		await rejection(sender.address(100));

		expect(await sender.address(100)).toBe(RELAYER);
	});
});
