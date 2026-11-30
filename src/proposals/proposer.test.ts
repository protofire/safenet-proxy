import { type Address, zeroAddress } from "viem";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { configSchema } from "../config/schemas.js";
import type { SafeTransactionWithDomain } from "../safe/types.js";
import { SenderUnavailableError } from "../sender/errors.js";
import type { Sender } from "../sender/types.js";
import { InsufficientBalanceError } from "../utils/errors.js";
import { assertProposalsAffordable, buildProposalCalls, sendProposals } from "./proposer.js";

// Keep viem's encoders, fake the network client.
vi.mock("viem", async (importOriginal) => ({
	...(await importOriginal<typeof import("viem")>()),
	createPublicClient: vi.fn(),
}));

const RELAYER: Address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const CONSENSUS: Address = "0x1111111111111111111111111111111111111111";
const ORACLE: Address = "0x4444444444444444444444444444444444444444";
const FEE_TOKEN: Address = "0x5555555555555555555555555555555555555555";
const ORACLE_FEE = 400_000n;

const CONFIG = configSchema.parse({
	OZ_URL: "https://oz.example.com",
	OZ_API_KEY: "oz-api-key",
	OZ_RELAYER_IDS: JSON.stringify({ "100": "gnosis" }),
	RPC_URLS: JSON.stringify({ "100": "https://gnosis.example.com" }),
	TX_SERVICE_URLS: JSON.stringify({}),
	CONSENSUS_CONFIGS: JSON.stringify({ "100": [{ address: CONSENSUS, oracle: ORACLE }] }),
	CHAIN_IDS: "100",
});

const SAFE_TX: SafeTransactionWithDomain = {
	to: zeroAddress,
	value: 0n,
	data: "0x",
	operation: 0,
	safeTxGas: 0n,
	baseGas: 0n,
	gasPrice: 0n,
	gasToken: zeroAddress,
	refundReceiver: zeroAddress,
	nonce: 0n,
	safe: zeroAddress,
	chainId: 42161n,
};

const sender = { send: vi.fn(), status: vi.fn(), address: vi.fn() };
const client = { estimateFeesPerGas: vi.fn(), getBalance: vi.fn(), readContract: vi.fn() };
let balances: { native: bigint; token: bigint; allowance: bigint };

beforeEach(async () => {
	vi.resetAllMocks();
	const viem = await import("viem");
	(viem.createPublicClient as Mock).mockReturnValue(client);
	balances = { native: 10n ** 21n, token: 10n ** 9n, allowance: 10n ** 9n };
	sender.address.mockResolvedValue(RELAYER);
	client.estimateFeesPerGas.mockResolvedValue({ maxFeePerGas: 1_000_000_000n });
	client.getBalance.mockImplementation(async () => balances.native);
	client.readContract.mockImplementation(async ({ functionName }: { functionName: string }) => {
		switch (functionName) {
			case "FEE_TOKEN":
				return FEE_TOKEN;
			case "fee":
				return ORACLE_FEE;
			case "balanceOf":
				return balances.token;
			case "allowance":
				return balances.allowance;
			default:
				throw new Error(`Unexpected readContract call: ${functionName}`);
		}
	});
});

const calls = () => buildProposalCalls(CONFIG, SAFE_TX, false);
const assertAffordable = () => assertProposalsAffordable(CONFIG, sender as unknown as Sender, calls());

describe("assertProposalsAffordable", () => {
	it("accepts when the relayer can pay gas and the oracle fee", async () => {
		await expect(assertAffordable()).resolves.toBeUndefined();
	});

	it("checks the relayer's balances, not a local key", async () => {
		await assertAffordable();
		expect(client.getBalance).toHaveBeenCalledWith({ address: RELAYER });
		expect(client.readContract).toHaveBeenCalledWith(expect.objectContaining({ args: [RELAYER, ORACLE] }));
	});

	it.each([
		["gas", { native: 0n }],
		["the oracle fee", { token: ORACLE_FEE - 1n }],
		["an approval to the oracle", { allowance: 0n }],
	])("rejects when the relayer cannot cover %s", async (_, shortfall) => {
		balances = { ...balances, ...shortfall };
		await expect(assertAffordable()).rejects.toBeInstanceOf(InsufficientBalanceError);
	});

	it("does nothing when there is nothing to propose", async () => {
		await assertProposalsAffordable(CONFIG, sender as unknown as Sender, []);
		expect(sender.address).not.toHaveBeenCalled();
	});
});

describe("sendProposals", () => {
	it("sends each call as its own relayer transaction", async () => {
		sender.send.mockResolvedValueOnce("oz-1").mockResolvedValueOnce("oz-2");
		const [call] = calls();

		const sent = await sendProposals(sender as unknown as Sender, [call, call]);

		expect(sent).toEqual([
			{ chainId: 100, to: CONSENSUS, relayTxId: "oz-1" },
			{ chainId: 100, to: CONSENSUS, relayTxId: "oz-2" },
		]);
		expect(sender.send).toHaveBeenCalledWith(100, { to: CONSENSUS, data: call.data, gasLimit: call.gasLimit });
	});

	it("stops at the first relayer failure", async () => {
		sender.send.mockRejectedValue(new SenderUnavailableError("down"));
		const [call] = calls();

		await expect(sendProposals(sender as unknown as Sender, [call, call])).rejects.toBeInstanceOf(
			SenderUnavailableError,
		);
		expect(sender.send).toHaveBeenCalledTimes(1);
	});
});
