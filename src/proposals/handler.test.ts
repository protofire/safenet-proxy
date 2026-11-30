import { Hono } from "hono";
import { type Address, decodeFunctionData, getAddress, zeroAddress } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppBindings } from "../config/types.js";
import type { SafeTransactionWithDomain } from "../safe/types.js";
import { SenderRejectedError, SenderUnavailableError } from "../sender/errors.js";
import type { Sender, SenderTransaction } from "../sender/types.js";
import { BETA_CONSENSUS_FUNCTIONS, CONSENSUS_FUNCTIONS } from "../utils/abis.js";
import { InsufficientBalanceError } from "../utils/errors.js";
import { handleProposal, handleTx } from "./handler.js";

const { enabledSafes, transactionDetails, assertProposalsAffordable } = vi.hoisted(() => ({
	enabledSafes: [] as Address[],
	transactionDetails: vi.fn(),
	assertProposalsAffordable: vi.fn(),
}));

vi.mock("../config/safes.js", () => ({ enabledSafes }));
vi.mock("../safe/service.js", () => ({ transactionDetails }));
vi.mock("./proposer.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./proposer.js")>()),
	assertProposalsAffordable,
}));

// ---- fixtures ---------------------------------------------------------------

const SAFE_ADDRESS: Address = "0x1280C3d641ad0517918e0E4C41F4AD25f6b39144";
const OTHER_SAFE_ADDRESS: Address = "0x9999999999999999999999999999999999999999";
const SAFE_TX_HASH = "0x20e178f2ce590c235d30a6e99a78e799053f36bafe2d2022a642be03cb89058c";
const TX_SERVICE_URL = "https://tx-sepolia.example.com";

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
	safe: SAFE_ADDRESS,
	chainId: 11155111n,
};

const CONSENSUS: Address = getAddress("0x00000000000000000000000000000000000c0ffe");
const SAMPLED_OFF_CONSENSUS: Address = getAddress("0x0000000000000000000000000000000000000bad");
const ORACLE: Address = "0x4444444444444444444444444444444444444444";

const BASE_ENV = {
	OZ_URL: "https://oz.example.com",
	OZ_API_KEY: "oz-api-key",
	OZ_RELAYER_IDS: JSON.stringify({ "11155111": "sepolia" }),
	SAFE_API_KEY: "some_random_api_key",
	RPC_URLS: JSON.stringify({ "11155111": "https://sepolia.example.com" }),
	TX_SERVICE_URLS: JSON.stringify({ "11155111": TX_SERVICE_URL }),
	CONSENSUS_CONFIGS: JSON.stringify({ "11155111": [{ address: CONSENSUS }] }),
	CHAIN_IDS: "11155111",
};

// A proposal as handed to the relayer, with its calldata decoded.
type Sent = { chainId: number; to: Address; oracle: unknown; transaction: unknown };

const event = (type: string, address: Address = SAFE_ADDRESS, chainId = "11155111") => ({
	type,
	chainId,
	address,
	safeTxHash: SAFE_TX_HASH,
});

const serializeTx = (tx: SafeTransactionWithDomain) =>
	JSON.stringify(tx, (_, value) => (typeof value === "bigint" ? value.toString() : value));

// ---- helpers ----------------------------------------------------------------

const app = new Hono<{ Bindings: AppBindings }>();
app.post("/propose", (c) => handleProposal(c));
app.post("/sampled", (c) => handleProposal(c, true));
app.post("/tx", (c) => handleTx(c));
app.post("/tx-sampled", (c) => handleTx(c, true));

let sender: { send: ReturnType<typeof vi.fn>; status: ReturnType<typeof vi.fn>; address: ReturnType<typeof vi.fn> };

async function post(
	path: string,
	body: string,
	env: Record<string, string> = {},
	inheritBaseEnv = true,
): Promise<Sent[]> {
	const { response, sent } = await request(path, body, env, inheritBaseEnv);
	expect(response.status).toBe(202);
	return sent;
}

async function request(
	path: string,
	body: string,
	env: Record<string, string> = {},
	inheritBaseEnv = true,
): Promise<{ response: Response; sent: Sent[] }> {
	const bindings: AppBindings = {
		...(inheritBaseEnv ? BASE_ENV : {}),
		...env,
		SENDER: sender as unknown as Sender,
	};
	const response = await app.request(path, { method: "POST", body }, bindings);
	return { response, sent: sender.send.mock.calls.map(([chainId, tx]) => decodeSent(chainId, tx)) };
}

const CONSENSUS_ABI = [...BETA_CONSENSUS_FUNCTIONS, ...CONSENSUS_FUNCTIONS];

function decodeSent(chainId: number, tx: SenderTransaction): Sent {
	const { args } = decodeFunctionData({ abi: CONSENSUS_ABI, data: tx.data });
	return { chainId, to: tx.to, oracle: args.length === 3 ? args[0] : undefined, transaction: args[args.length - 1] };
}

beforeEach(() => {
	enabledSafes.length = 0;
	transactionDetails.mockReset();
	transactionDetails.mockResolvedValue(SAFE_TX);
	assertProposalsAffordable.mockReset();
	assertProposalsAffordable.mockResolvedValue(undefined);
	sender = { send: vi.fn().mockResolvedValue("oz-tx-1"), status: vi.fn(), address: vi.fn() };
	vi.spyOn(console, "info").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
});

// ---- tests ------------------------------------------------------------------

describe("handleProposal — webhook types", () => {
	it("proposes executed transactions by default", async () => {
		const sent = await post("/propose", JSON.stringify(event("EXECUTED_MULTISIG_TRANSACTION")));
		expect(sent).toEqual([expect.objectContaining({ transaction: SAFE_TX })]);
	});

	it("ignores pending transactions by default", async () => {
		const sent = await post("/propose", JSON.stringify(event("PENDING_MULTISIG_TRANSACTION")));
		expect(sent).toEqual([]);
	});

	it("proposes pending transactions when configured", async () => {
		const sent = await post("/propose", JSON.stringify(event("PENDING_MULTISIG_TRANSACTION")), {
			WEBHOOK_TYPE: "PENDING_MULTISIG_TRANSACTION",
		});
		expect(sent).toEqual([expect.objectContaining({ transaction: SAFE_TX })]);
	});

	it("ignores executed transactions when only pending transactions are configured", async () => {
		const sent = await post("/propose", JSON.stringify(event("EXECUTED_MULTISIG_TRANSACTION")), {
			WEBHOOK_TYPE: "PENDING_MULTISIG_TRANSACTION",
		});
		expect(sent).toEqual([]);
	});

	it("ignores unsupported webhook types", async () => {
		const sent = await post("/propose", JSON.stringify(event("INCOMING_ETHER")));
		expect(sent).toEqual([]);
	});
});

describe("handleProposal — Transaction Service lookup", () => {
	it("fetches the transaction from the Transaction Service configured for the event's chain", async () => {
		await post("/propose", JSON.stringify(event("EXECUTED_MULTISIG_TRANSACTION")));
		expect(transactionDetails).toHaveBeenCalledWith(TX_SERVICE_URL, BASE_ENV.SAFE_API_KEY, 11155111n, SAFE_TX_HASH);
	});

	it("passes an undefined API key when none is configured", async () => {
		const { SAFE_API_KEY, ...envWithoutApiKey } = BASE_ENV;
		await post("/propose", JSON.stringify(event("EXECUTED_MULTISIG_TRANSACTION")), envWithoutApiKey, false);
		expect(transactionDetails).toHaveBeenCalledWith(TX_SERVICE_URL, undefined, 11155111n, SAFE_TX_HASH);
	});

	it("responds 422 and sends nothing for chains without a configured Transaction Service", async () => {
		const { response, sent } = await request(
			"/propose",
			JSON.stringify(event("EXECUTED_MULTISIG_TRANSACTION", SAFE_ADDRESS, "1")),
		);
		expect(response.status).toBe(422);
		expect(transactionDetails).not.toHaveBeenCalled();
		expect(sent).toEqual([]);
	});

	it("responds 404 and sends nothing when the transaction cannot be fetched", async () => {
		transactionDetails.mockResolvedValue(null);
		const { response, sent } = await request("/propose", JSON.stringify(event("EXECUTED_MULTISIG_TRANSACTION")));
		expect(response.status).toBe(404);
		expect(sent).toEqual([]);
	});
});

describe("handleProposal — funding", () => {
	it("responds 402 and sends nothing when the transaction cannot be paid for", async () => {
		assertProposalsAffordable.mockRejectedValue(new InsufficientBalanceError("sponsor is broke"));

		const { response, sent } = await request("/propose", JSON.stringify(event("EXECUTED_MULTISIG_TRANSACTION")));

		expect(response.status).toBe(402);
		expect(await response.json()).toEqual({ success: false, message: "sponsor is broke" });
		expect(sent).toEqual([]);
	});
});

describe("handleProposal — enabled Safes", () => {
	// A sample rate of 100 ensures sampled requests are never dropped by sampling.
	const SAMPLED_ENV = { SAMPLE_RATE: "100" };

	it("proposes transactions of an enabled Safe when sampled", async () => {
		enabledSafes.push(SAFE_ADDRESS);
		const sent = await post(
			"/sampled",
			JSON.stringify(event("EXECUTED_MULTISIG_TRANSACTION", SAFE_ADDRESS)),
			SAMPLED_ENV,
		);
		expect(sent).toHaveLength(1);
	});

	it("matches enabled Safes regardless of address casing", async () => {
		enabledSafes.push(SAFE_ADDRESS.toLowerCase() as Address);
		const sent = await post(
			"/sampled",
			JSON.stringify(event("EXECUTED_MULTISIG_TRANSACTION", SAFE_ADDRESS)),
			SAMPLED_ENV,
		);
		expect(sent).toHaveLength(1);
	});

	it("ignores transactions of a Safe that is not enabled when sampled", async () => {
		enabledSafes.push(OTHER_SAFE_ADDRESS);
		const sent = await post(
			"/sampled",
			JSON.stringify(event("EXECUTED_MULTISIG_TRANSACTION", SAFE_ADDRESS)),
			SAMPLED_ENV,
		);
		expect(sent).toEqual([]);
	});

	it("proposes transactions of a Safe that is not enabled when not sampled", async () => {
		enabledSafes.push(OTHER_SAFE_ADDRESS);
		const sent = await post("/propose", JSON.stringify(event("EXECUTED_MULTISIG_TRANSACTION", SAFE_ADDRESS)));
		expect(sent).toHaveLength(1);
	});
});

describe("handleTx — enabled Safes", () => {
	// A sample rate of 0 ensures sampled requests are never dropped by sampling.
	const SAMPLED_ENV = { SAMPLE_RATE: "0" };

	it("proposes transactions of any Safe when no Safes are enabled", async () => {
		const sent = await post("/tx-sampled", serializeTx(SAFE_TX), SAMPLED_ENV);
		expect(sent).toEqual([expect.objectContaining({ transaction: SAFE_TX })]);
	});

	it("proposes transactions of an enabled Safe when sampled", async () => {
		enabledSafes.push(SAFE_ADDRESS);
		const sent = await post("/tx-sampled", serializeTx(SAFE_TX), SAMPLED_ENV);
		expect(sent).toHaveLength(1);
	});

	it("ignores transactions of a Safe that is not enabled when sampled", async () => {
		enabledSafes.push(OTHER_SAFE_ADDRESS);
		const sent = await post("/tx-sampled", serializeTx(SAFE_TX), SAMPLED_ENV);
		expect(sent).toEqual([]);
	});

	it("proposes transactions of a Safe that is not enabled when not sampled", async () => {
		enabledSafes.push(OTHER_SAFE_ADDRESS);
		const sent = await post("/tx", serializeTx(SAFE_TX));
		expect(sent).toHaveLength(1);
	});
});

describe("handleTx — funding", () => {
	it("responds 402 and sends nothing when the transaction cannot be paid for", async () => {
		assertProposalsAffordable.mockRejectedValue(new InsufficientBalanceError("sponsor is broke"));

		const { response, sent } = await request("/tx", serializeTx(SAFE_TX));

		expect(response.status).toBe(402);
		expect(await response.json()).toEqual({ success: false, message: "sponsor is broke" });
		expect(sent).toEqual([]);
	});
});

describe("consensus contracts", () => {
	const TWO_CONSENSUS_ENV = {
		SAMPLE_RATE: "100",
		CONSENSUS_CONFIGS: JSON.stringify({
			"11155111": [
				{ address: CONSENSUS, oracle: ORACLE },
				{ address: SAMPLED_OFF_CONSENSUS, disableSampled: true },
			],
		}),
	};

	it("sends one relayer transaction per consensus contract, via the oracle when configured", async () => {
		const sent = await post("/propose", JSON.stringify(event("EXECUTED_MULTISIG_TRANSACTION")), TWO_CONSENSUS_ENV);
		expect(sent).toEqual([
			{ chainId: 11155111, to: CONSENSUS, oracle: ORACLE, transaction: SAFE_TX },
			{ chainId: 11155111, to: SAMPLED_OFF_CONSENSUS, oracle: undefined, transaction: SAFE_TX },
		]);
	});

	it("gives oracle proposals a higher gas limit", async () => {
		await post("/propose", JSON.stringify(event("EXECUTED_MULTISIG_TRANSACTION")), TWO_CONSENSUS_ENV);
		const [[, oracleTx], [, directTx]] = sender.send.mock.calls as [number, SenderTransaction][];
		expect(oracleTx.gasLimit).toBeGreaterThan(directTx.gasLimit ?? 0n);
	});

	it("skips contracts that disabled sampled transactions for /sampled", async () => {
		const sent = await post("/sampled", JSON.stringify(event("EXECUTED_MULTISIG_TRANSACTION")), TWO_CONSENSUS_ENV);
		expect(sent.map((s) => s.to)).toEqual([CONSENSUS]);
	});

	it("skips contracts that disabled sampled transactions for sampled /tx", async () => {
		const sent = await post("/tx-sampled", serializeTx(SAFE_TX), { ...TWO_CONSENSUS_ENV, SAMPLE_RATE: "0" });
		expect(sent.map((s) => s.to)).toEqual([CONSENSUS]);
	});
});

describe("relayer errors", () => {
	it("responds 503 when the relayer is unreachable, so the webhook is retried", async () => {
		sender.send.mockRejectedValue(new SenderUnavailableError("OZ Relayer POST /x failed: timed out"));
		const { response } = await request("/propose", JSON.stringify(event("EXECUTED_MULTISIG_TRANSACTION")));
		expect(response.status).toBe(503);
	});

	it("responds 502 when the relayer refuses the transaction", async () => {
		sender.send.mockRejectedValue(new SenderRejectedError("OZ Relayer POST /x returned 400", 400));
		const { response } = await request("/tx", serializeTx(SAFE_TX));
		expect(response.status).toBe(502);
	});

	it("returns once the relayer accepted the transaction, without polling its status", async () => {
		await post("/propose", JSON.stringify(event("EXECUTED_MULTISIG_TRANSACTION")));
		expect(sender.status).not.toHaveBeenCalled();
	});
});
