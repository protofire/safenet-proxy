import {
	type Address,
	type Hex,
	type PublicClient,
	TransactionNotFoundError,
	type TransactionReceipt,
	TransactionReceiptNotFoundError,
} from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveRelayedTx } from "./outcome.js";
import type { RelayerTxState, Sender } from "./types.js";

const TARGET: Address = "0x1280C3d641ad0517918e0E4C41F4AD25f6b39144";
const RELAYER: Address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const HASH: Hex = `0x${"ab".repeat(32)}`;

const sender = { send: vi.fn(), status: vi.fn(), address: vi.fn() };
const client = { getTransactionReceipt: vi.fn(), getTransaction: vi.fn() };

const relayerSays = (status: RelayerTxState["status"], hash: Hex | null = HASH, reason: string | null = null) =>
	sender.status.mockResolvedValue({ status, hash, reason });
const receipt = (overrides: Partial<TransactionReceipt> = {}) =>
	({ status: "success", to: TARGET, logs: [], ...overrides }) as TransactionReceipt;
const noReceipt = () =>
	client.getTransactionReceipt.mockRejectedValue(new TransactionReceiptNotFoundError({ hash: HASH }));

const resolve = () =>
	resolveRelayedTx(sender as unknown as Sender, client as unknown as PublicClient, 100, "tx-1", TARGET);

beforeEach(() => {
	vi.resetAllMocks();
	client.getTransactionReceipt.mockResolvedValue(receipt());
	client.getTransaction.mockRejectedValue(new TransactionNotFoundError({ hash: HASH }));
});

describe("resolveRelayedTx", () => {
	it.each(["pending", "sent", "submitted"] as const)("is pending while the relayer reports %s", async (status) => {
		relayerSays(status);
		expect(await resolve()).toEqual({ kind: "pending", hash: HASH });
		expect(client.getTransactionReceipt).not.toHaveBeenCalled();
	});

	it.each(["mined", "confirmed"] as const)("lands when %s with a successful receipt", async (status) => {
		relayerSays(status);
		expect(await resolve()).toMatchObject({ kind: "landed", hash: HASH });
	});

	it("lands when the relayer reports failed but the transaction was mined (OZ #817)", async () => {
		relayerSays("failed", HASH, "Nonce 7 consumed externally");
		expect(await resolve()).toMatchObject({ kind: "landed", hash: HASH });
	});

	it("fails when the relayer reports failed and the chain does not know the transaction", async () => {
		relayerSays("failed", HASH, "dropped");
		noReceipt();
		expect(await resolve()).toEqual({ kind: "failed", hash: HASH, reason: "Relayer reported failed: dropped" });
	});

	it("stays pending when the relayer reports failed but the node still knows the transaction", async () => {
		relayerSays("failed");
		noReceipt();
		client.getTransaction.mockResolvedValue({ hash: HASH });
		expect(await resolve()).toEqual({ kind: "pending", hash: HASH });
	});

	it("stays pending when mined but the receipt is not available yet", async () => {
		relayerSays("mined");
		noReceipt();
		expect(await resolve()).toEqual({ kind: "pending", hash: HASH });
	});

	it("fails when the relayer gave up before signing", async () => {
		relayerSays("expired", null);
		expect(await resolve()).toMatchObject({ kind: "failed", hash: null });
	});

	it("fails when the transaction reverted", async () => {
		relayerSays("confirmed");
		client.getTransactionReceipt.mockResolvedValue(receipt({ status: "reverted" }));
		expect(await resolve()).toMatchObject({ kind: "failed", reason: `Transaction ${HASH} reverted` });
	});

	it("fails when the mined transaction is a cancellation no-op", async () => {
		relayerSays("canceled");
		client.getTransactionReceipt.mockResolvedValue(receipt({ to: RELAYER }));
		expect(await resolve()).toMatchObject({ kind: "failed" });
	});

	it("propagates RPC errors so the caller retries", async () => {
		relayerSays("failed");
		client.getTransactionReceipt.mockRejectedValue(new Error("rpc down"));
		await expect(resolve()).rejects.toThrow("rpc down");
	});
});
