import {
	type Address,
	decodeFunctionData,
	encodeAbiParameters,
	encodeEventTopics,
	type Hex,
	type Log,
	TransactionNotFoundError,
	TransactionReceiptNotFoundError,
} from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configSchema } from "../config/schemas.js";
import { SenderRejectedError, SenderUnavailableError } from "../sender/errors.js";
import type { RelayerTxState, Sender } from "../sender/types.js";
import { SAFE_EVENTS, USDC_FUNCTIONS } from "../utils/abis.js";
import { CHECK_FEE, CHECKS_CHAIN_ID, type ChecksConfig, USDC_ADDRESS } from "./config.js";
import { CheckStore, nowSeconds } from "./store.js";
import type { NewCheck } from "./types.js";
import { approveCommand, CheckWorker } from "./worker.js";

const { usdc, arbitrum, gnosis, service, assertProposalsAffordable } = vi.hoisted(() => {
	const chainClient = () => ({
		waitForTransactionReceipt: vi.fn(),
		getTransactionReceipt: vi.fn(),
		getTransaction: vi.fn(),
	});
	const arbitrum = chainClient();
	return {
		arbitrum,
		gnosis: chainClient(),
		usdc: {
			originClient: vi.fn(() => arbitrum),
			isAuthorizationUsed: vi.fn(),
			findAuthorizationTx: vi.fn(),
		},
		service: { multisigTransaction: vi.fn(), transactionDetails: vi.fn() },
		assertProposalsAffordable: vi.fn(),
	};
});

vi.mock("./usdc.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("./usdc.js")>()), ...usdc }));
vi.mock("../safe/service.js", () => service);
vi.mock("../config/clients.js", () => ({ proposalChainClient: () => gnosis }));
vi.mock("../proposals/proposer.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../proposals/proposer.js")>()),
	assertProposalsAffordable,
}));

// ---- fixtures ---------------------------------------------------------------

const OWNER: Address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const SAFE: Address = "0x1280C3d641ad0517918e0E4C41F4AD25f6b39144";
const FEE_COLLECTOR: Address = "0x00000000000000000000000000000000000FEE00";
const CONSENSUS: Address = "0xc855761D619f6002923507cE68B84d7689C2aa96";
const ORACLE: Address = "0x4F61B8832978e83b80D69551AEf07557DBE41d03";
const SAFE_TX_HASH: Hex = "0x20e178f2ce590c235d30a6e99a78e799053f36bafe2d2022a642be03cb89058c";
const PAYMENT_SAFE_TX_HASH: Hex = `0x${"11".repeat(32)}`;
const NONCE: Hex = `0x${"22".repeat(32)}`;
const PAYMENT_TX: Hex = `0x${"aa".repeat(32)}`;
const PROPOSAL_TX: Hex = `0x${"bb".repeat(32)}`;
// A valid secp256k1 signature shape (r, s, v = 27).
const SIGNATURE: Hex = `0x${"33".repeat(32)}${"44".repeat(32)}1b`;

const CHECKS_CONFIG: ChecksConfig = {
	feeCollector: FEE_COLLECTOR,
	dbPath: ":memory:",
	safeApiKey: undefined,
	rpcUrl: "https://arbitrum.example.com",
	txServiceUrl: "https://tx-arbitrum.example.com",
	gateway: { url: "https://gateway.example.com", auth: "gateway-token" },
};
const PROXY_CONFIG = configSchema.parse({
	OZ_URL: "https://oz.example.com/",
	OZ_API_KEY: "oz-api-key",
	OZ_RELAYER_IDS: JSON.stringify({ "100": "gnosis", "42161": "arbitrum" }),
	RPC_URLS: JSON.stringify({ "100": "https://gnosis.example.com" }),
	TX_SERVICE_URLS: JSON.stringify({}),
	CONSENSUS_CONFIGS: JSON.stringify({ "100": [{ address: CONSENSUS, oracle: ORACLE }] }),
	CHAIN_IDS: "100",
});

const walletCheck = (validBefore = nowSeconds() + 3600): NewCheck => ({
	chain_id: CHECKS_CHAIN_ID,
	safe: SAFE,
	safe_tx_hash: SAFE_TX_HASH,
	payment_type: "eip3009",
	payer: OWNER,
	amount: CHECK_FEE.toString(),
	auth_json: JSON.stringify({
		from: OWNER,
		to: FEE_COLLECTOR,
		value: CHECK_FEE.toString(),
		validAfter: "0",
		validBefore: String(validBefore),
		nonce: NONCE,
	}),
	signature: SIGNATURE,
	auth_nonce: NONCE,
	payment_safe_tx_hash: null,
	expires_at: validBefore,
});

const safeCheck = (expiresAt = nowSeconds() + 3600): NewCheck => ({
	...walletCheck(),
	payment_type: "safeTx",
	payer: SAFE,
	auth_json: null,
	signature: null,
	auth_nonce: null,
	payment_safe_tx_hash: PAYMENT_SAFE_TX_HASH,
	expires_at: expiresAt,
});

const log = (address: Address, topics: Hex[], data: Hex) =>
	({ address, topics, data, blockNumber: 1n, logIndex: 0, transactionIndex: 0, removed: false }) as unknown as Log;

const transferLog = (from: Address) =>
	log(
		USDC_ADDRESS,
		encodeEventTopics({ abi: USDC_FUNCTIONS, eventName: "Transfer", args: { from, to: FEE_COLLECTOR } }) as Hex[],
		encodeAbiParameters([{ type: "uint256" }], [CHECK_FEE]),
	);

const executionSuccessLog = () =>
	log(
		SAFE,
		encodeEventTopics({ abi: SAFE_EVENTS, eventName: "ExecutionSuccess" }) as Hex[],
		encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [PAYMENT_SAFE_TX_HASH, 0n]),
	);

const receipt = (to: Address, logs: Log[] = [], status = "success") => ({ status, to, logs });

const executedPayment = (overrides = {}) => ({
	safe: SAFE,
	isExecuted: true,
	isSuccessful: true,
	transactionHash: PAYMENT_TX,
	...overrides,
});

// ---- fake relayer -----------------------------------------------------------

// Relayer transactions by id; tests set what the relayer reports for each.
let relayed: Map<string, { chainId: number; to: Address; data: Hex; state: RelayerTxState }>;
const sender = { send: vi.fn(), status: vi.fn(), address: vi.fn() };

const relayerReports = (
	id: string,
	status: RelayerTxState["status"],
	hash: Hex | null,
	reason: string | null = null,
) => {
	const tx = relayed.get(id);
	if (tx === undefined) {
		throw new Error(`no relayer transaction ${id}`);
	}
	tx.state = { status, hash, reason };
};

const notOnChain = (client: typeof arbitrum) => {
	client.getTransactionReceipt.mockRejectedValue(new TransactionReceiptNotFoundError({ hash: PROPOSAL_TX }));
	client.getTransaction.mockRejectedValue(new TransactionNotFoundError({ hash: PROPOSAL_TX }));
};

// ---- setup ------------------------------------------------------------------

let store: CheckStore;
let worker: CheckWorker;

const current = () => store.getCheckByTx(CHECKS_CHAIN_ID, SAFE_TX_HASH);

function paidCheck(): string {
	const { id } = store.insertCheck(walletCheck());
	store.updateCheck(id, { status: "PAID", payment_tx_hash: PAYMENT_TX });
	return id;
}

beforeEach(() => {
	store = new CheckStore(":memory:");
	worker = new CheckWorker(store, CHECKS_CONFIG, PROXY_CONFIG, sender as unknown as Sender);
	relayed = new Map();
	sender.send.mockImplementation(async (chainId: number, tx: { to: Address; data: Hex }) => {
		const id = `oz-${relayed.size + 1}`;
		relayed.set(id, { chainId, ...tx, state: { status: "pending", hash: null, reason: null } });
		return id;
	});
	sender.status.mockImplementation(async (_chainId: number, id: string) => relayed.get(id)?.state);
	usdc.isAuthorizationUsed.mockResolvedValue(false);
	service.transactionDetails.mockResolvedValue({
		safe: SAFE,
		to: SAFE,
		value: 0n,
		data: "0x",
		operation: 0,
		safeTxGas: 0n,
		baseGas: 0n,
		gasPrice: 0n,
		gasToken: SAFE,
		refundReceiver: SAFE,
		nonce: 0n,
		chainId: BigInt(CHECKS_CHAIN_ID),
	});
	assertProposalsAffordable.mockResolvedValue(undefined);
	arbitrum.getTransactionReceipt.mockResolvedValue(receipt(USDC_ADDRESS, [transferLog(OWNER)]));
	gnosis.getTransactionReceipt.mockResolvedValue(receipt(CONSENSUS));
	vi.spyOn(console, "info").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
	store.close();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

// ---- tests ------------------------------------------------------------------

describe("wallet payments", () => {
	it("sends transferWithAuthorization through the Arbitrum relayer and waits for it", async () => {
		store.insertCheck(walletCheck());

		await worker.tick();

		expect(sender.send).toHaveBeenCalledWith(CHECKS_CHAIN_ID, expect.objectContaining({ to: USDC_ADDRESS }));
		const { functionName, args } = decodeFunctionData({ abi: USDC_FUNCTIONS, data: relayed.get("oz-1")?.data ?? "0x" });
		expect(functionName).toBe("transferWithAuthorization");
		expect(args.slice(0, 3)).toEqual([OWNER, FEE_COLLECTOR, CHECK_FEE]);
		expect(current()).toMatchObject({ status: "PENDING_PAYMENT", payment_relay_id: "oz-1" });
	});

	it("settles, then proposes on Gnosis, then marks the check proposed", async () => {
		store.insertCheck(walletCheck());

		await worker.tick();
		relayerReports("oz-1", "confirmed", PAYMENT_TX);
		await worker.tick();

		expect(current()).toMatchObject({ status: "PAID", payment_tx_hash: PAYMENT_TX, payment_relay_id: null });
		expect(sender.send).toHaveBeenLastCalledWith(100, expect.objectContaining({ to: CONSENSUS }));

		relayerReports("oz-2", "mined", PROPOSAL_TX);
		await worker.tick();

		expect(current()).toMatchObject({ status: "PROPOSED", proposal_tx_hash: PROPOSAL_TX });
	});

	it("does not send twice while the settlement is in flight", async () => {
		store.insertCheck(walletCheck());

		await worker.tick();
		await worker.tick();

		expect(sender.send).toHaveBeenCalledTimes(1);
		expect(current()?.status).toBe("PENDING_PAYMENT");
	});

	it("marks the payment when the relayer reports failed but the settlement was mined (OZ #817)", async () => {
		store.insertCheck(walletCheck());

		await worker.tick();
		relayerReports("oz-1", "failed", PAYMENT_TX, "Nonce consumed externally");
		await worker.tick();

		expect(current()).toMatchObject({ status: "PAID", payment_tx_hash: PAYMENT_TX });
	});

	it("settles again when the relayer's settlement failed and never reached the chain", async () => {
		notOnChain(arbitrum);
		store.insertCheck(walletCheck());

		await worker.tick();
		relayerReports("oz-1", "failed", PAYMENT_TX, "dropped");
		await worker.tick();
		expect(current()).toMatchObject({ status: "PENDING_PAYMENT", payment_relay_id: null });

		await worker.tick();
		expect(sender.send).toHaveBeenCalledTimes(2);
		expect(current()?.payment_relay_id).toBe("oz-2");
	});

	it("waits when the relayer is unreachable", async () => {
		sender.send.mockRejectedValue(new SenderUnavailableError("OZ Relayer POST /transactions failed: timed out"));
		store.insertCheck(walletCheck());

		await worker.tick();

		expect(current()).toMatchObject({ status: "PENDING_PAYMENT", payment_relay_id: null });
	});

	it("uses the front-runner's transaction when the authorization is already used", async () => {
		usdc.isAuthorizationUsed.mockResolvedValue(true);
		usdc.findAuthorizationTx.mockResolvedValue(PAYMENT_TX);
		arbitrum.waitForTransactionReceipt.mockResolvedValue(receipt(USDC_ADDRESS, [transferLog(OWNER)]));
		store.insertCheck(walletCheck());

		await worker.tick();

		expect(sender.send).not.toHaveBeenCalledWith(CHECKS_CHAIN_ID, expect.anything());
		expect(current()).toMatchObject({ status: "PAID", payment_tx_hash: PAYMENT_TX });
	});

	it("expires authorizations that were never settled", async () => {
		store.insertCheck(walletCheck(nowSeconds() - 1));

		await worker.tick();

		expect(current()?.status).toBe("EXPIRED");
		expect(sender.send).not.toHaveBeenCalled();
	});

	it("fails when the settlement has no fee transfer", async () => {
		arbitrum.getTransactionReceipt.mockResolvedValue(receipt(USDC_ADDRESS, []));
		store.insertCheck(walletCheck());

		await worker.tick();
		relayerReports("oz-1", "confirmed", PAYMENT_TX);
		await worker.tick();

		expect(current()).toMatchObject({ status: "FAILED", payment_tx_hash: PAYMENT_TX });
	});
});

describe("Safe payments", () => {
	it("proposes once the payment is executed with the expected logs", async () => {
		service.multisigTransaction.mockResolvedValue(executedPayment());
		arbitrum.waitForTransactionReceipt.mockResolvedValue(receipt(SAFE, [executionSuccessLog(), transferLog(SAFE)]));
		store.insertCheck(safeCheck());

		await worker.tick();

		expect(current()).toMatchObject({ status: "PAID", payment_tx_hash: PAYMENT_TX });
		expect(sender.send).toHaveBeenCalledWith(100, expect.objectContaining({ to: CONSENSUS }));
	});

	it("waits while the payment is not executed", async () => {
		service.multisigTransaction.mockResolvedValue(executedPayment({ isExecuted: false, transactionHash: null }));
		store.insertCheck(safeCheck());

		await worker.tick();

		expect(current()?.status).toBe("PENDING_PAYMENT");
	});

	it("expires when the payment is not executed in time", async () => {
		service.multisigTransaction.mockResolvedValue(executedPayment({ isExecuted: false, transactionHash: null }));
		store.insertCheck(safeCheck(nowSeconds() - 1));

		await worker.tick();

		expect(current()?.status).toBe("EXPIRED");
	});

	it.each([
		["the Safe's ExecutionSuccess", [transferLog(SAFE)]],
		["the fee transfer", [executionSuccessLog()]],
	])("fails when the receipt lacks %s", async (_, logs) => {
		service.multisigTransaction.mockResolvedValue(executedPayment());
		arbitrum.waitForTransactionReceipt.mockResolvedValue(receipt(SAFE, logs));
		store.insertCheck(safeCheck());

		await worker.tick();

		expect(current()?.status).toBe("FAILED");
	});
});

describe("proposals", () => {
	it("sends the proposal through the Gnosis relayer and stores its id", async () => {
		paidCheck();

		await worker.tick();

		expect(sender.send).toHaveBeenCalledWith(100, expect.objectContaining({ to: CONSENSUS }));
		expect(JSON.parse(current()?.proposal_relays ?? "[]")).toEqual([
			expect.objectContaining({ chainId: 100, to: CONSENSUS, relayTxId: "oz-1", landed: false }),
		]);
		expect(current()?.status).toBe("PAID");
	});

	it("marks the check proposed when the relayer reports failed but the proposal was mined (OZ #817)", async () => {
		paidCheck();

		await worker.tick();
		relayerReports("oz-1", "failed", PROPOSAL_TX, "Nonce 7 consumed externally");
		await worker.tick();

		expect(current()).toMatchObject({ status: "PROPOSED", proposal_tx_hash: PROPOSAL_TX, attempts: 0 });
	});

	it("resends a proposal that failed and never reached the chain, then fails after three attempts", async () => {
		notOnChain(gnosis);
		paidCheck();

		for (const id of ["oz-1", "oz-2"]) {
			await worker.tick();
			relayerReports(id, "failed", PROPOSAL_TX, "dropped");
		}
		await worker.tick();
		expect(current()).toMatchObject({ status: "PAID", attempts: 2 });
		relayerReports("oz-3", "failed", PROPOSAL_TX, "dropped");

		await worker.tick();

		expect(sender.send).toHaveBeenCalledTimes(3);
		expect(current()).toMatchObject({ status: "FAILED", attempts: 3, last_error: "Relayer reported failed: dropped" });
	});

	it("counts a reverted proposal as a failed attempt", async () => {
		gnosis.getTransactionReceipt.mockResolvedValue(receipt(CONSENSUS, [], "reverted"));
		paidCheck();

		await worker.tick();
		relayerReports("oz-1", "confirmed", PROPOSAL_TX);
		await worker.tick();

		expect(current()).toMatchObject({ status: "PAID", attempts: 1, last_error: `Transaction ${PROPOSAL_TX} reverted` });
	});

	it("waits without spending an attempt while the relayer is unreachable", async () => {
		sender.send.mockRejectedValue(new SenderUnavailableError("OZ Relayer POST /transactions failed: timed out"));
		paidCheck();

		await worker.tick();
		await worker.tick();
		await worker.tick();

		expect(current()).toMatchObject({ status: "PAID", attempts: 0, proposal_relays: expect.any(String) });
		expect(current()?.last_error).toContain("timed out");
	});

	it("waits while the relayer cannot report the status", async () => {
		paidCheck();
		await worker.tick();
		sender.status.mockRejectedValue(new SenderUnavailableError("OZ Relayer GET failed: timed out"));

		await worker.tick();

		expect(current()).toMatchObject({ status: "PAID", attempts: 0 });
	});

	it("fails after the relayer refuses the proposal three times", async () => {
		sender.send.mockRejectedValue(new SenderRejectedError("OZ Relayer POST returned 400: bad", 400));
		paidCheck();

		await worker.tick();
		await worker.tick();
		await worker.tick();

		expect(current()).toMatchObject({ status: "FAILED", attempts: 3 });
	});

	it("fails after three attempts when the Transaction Service has no target", async () => {
		service.transactionDetails.mockResolvedValue(null);
		paidCheck();

		await worker.tick();
		await worker.tick();
		await worker.tick();

		expect(current()).toMatchObject({ status: "FAILED", attempts: 3 });
		expect(sender.send).not.toHaveBeenCalled();
	});
});

describe("approveCommand", () => {
	it("prints a curl call to the OZ Relayer without the API key", () => {
		const command = approveCommand(PROXY_CONFIG, 100, USDC_ADDRESS, ORACLE);

		expect(command).toContain('curl -X POST "https://oz.example.com/api/v1/relayers/gnosis/transactions"');
		expect(command).toContain("Authorization: Bearer $OZ_API_KEY");
		expect(command).not.toContain(PROXY_CONFIG.OZ_API_KEY);
		const body = JSON.parse(command.slice(command.indexOf("'") + 1, command.lastIndexOf("'")));
		expect(body).toMatchObject({ to: USDC_ADDRESS, value: 0, speed: "fast" });
	});
});
