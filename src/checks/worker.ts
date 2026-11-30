import { type Address, BaseError, encodeFunctionData, type Hex, maxUint256, type PublicClient } from "viem";
import { proposalChainClient } from "../config/clients.js";
import type { Config } from "../config/types.js";
import { assertProposalsAffordable, buildProposalCalls } from "../proposals/proposer.js";
import { findOracleAllowanceShortfalls } from "../queue/funding.js";
import { multisigTransaction, transactionDetails } from "../safe/service.js";
import { SenderUnavailableError } from "../sender/errors.js";
import { resolveRelayedTx } from "../sender/outcome.js";
import type { Sender } from "../sender/types.js";
import { ERC20_FUNCTIONS } from "../utils/abis.js";
import { CHECKS_CHAIN_ID, type ChecksConfig, CONFIRMATIONS, MAX_PROPOSAL_ATTEMPTS, USDC_ADDRESS } from "./config.js";
import { hasExecutionSuccess, hasUsdcTransfer } from "./payments.js";
import { authorizationSchema } from "./schemas.js";
import { type CheckStore, nowSeconds } from "./store.js";
import type { Authorization, Check, CheckStatus, CheckUpdate, ProposalRelay } from "./types.js";
import { encodeTransferWithAuthorization, findAuthorizationTx, isAuthorizationUsed, originClient } from "./usdc.js";

export const WORKER_INTERVAL_MS = 5_000;

type ProposalChainId = Config["CHAIN_IDS"][number];

// Moves paid checks forward: settles/confirms payments on Arbitrum, then proposes on Gnosis.
// Every transaction is sent through the relayer; a tick sends or polls, it never blocks on mining.
// Jobs are processed one at a time; a tick is skipped while the previous one still runs.
export class CheckWorker {
	private timer: NodeJS.Timeout | undefined;
	private running: Promise<void> | undefined;
	private readonly client: PublicClient;

	constructor(
		private readonly store: CheckStore,
		private readonly checksConfig: ChecksConfig,
		private readonly proxyConfig: Config,
		private readonly sender: Sender,
	) {
		this.client = originClient(checksConfig.rpcUrl);
	}

	start(): void {
		this.timer = setInterval(() => this.tick(), WORKER_INTERVAL_MS);
	}

	async stop(): Promise<void> {
		clearInterval(this.timer);
		await this.running;
	}

	tick(): Promise<void> {
		this.running ??= this.processDueChecks().finally(() => {
			this.running = undefined;
		});
		return this.running;
	}

	private async processDueChecks(): Promise<void> {
		for (const status of ["PENDING_PAYMENT", "PAID"] as const) {
			for (const check of this.store.getDueChecks(status)) {
				try {
					await this.process(check);
				} catch (e: unknown) {
					console.error(`Check ${check.id} (${check.status}) failed this round: ${errorMessage(e)}`);
				}
			}
		}
	}

	private process(check: Check): Promise<void> {
		if (check.status === "PAID") {
			return this.propose(check);
		}
		return check.payment_type === "eip3009" ? this.settleAuthorization(check) : this.confirmSafePayment(check);
	}

	// ---- wallet path ----------------------------------------------------------

	private async settleAuthorization(check: Check): Promise<void> {
		const authorization = authorizationSchema.parse(JSON.parse(check.auth_json ?? "null"));
		if (check.payment_relay_id !== null) {
			return this.pollSettlement(check, check.payment_relay_id, authorization);
		}
		if (check.payment_tx_hash !== null) {
			return this.confirmSettlement(check, check.payment_tx_hash, authorization);
		}
		if (await isAuthorizationUsed(this.client, authorization.from, authorization.nonce)) {
			// Someone (or an earlier settlement the relayer reported as failed) settled it; use that transaction.
			const hash = await findAuthorizationTx(this.client, authorization, check.created_at);
			if (hash === undefined) {
				throw new Error("Authorization is used but its transaction was not found yet");
			}
			return this.confirmSettlement(check, hash, authorization);
		}
		if (BigInt(nowSeconds()) >= authorization.validBefore) {
			this.transition(check, "EXPIRED", { last_error: "Authorization expired before it was settled" });
			return;
		}
		const data = encodeTransferWithAuthorization(authorization, check.signature as Hex);
		const relayTxId = await this.sender.send(CHECKS_CHAIN_ID, { to: USDC_ADDRESS, data });
		// Saved right away, so a restart polls this transaction instead of settling twice.
		this.store.updateCheck(check.id, { payment_relay_id: relayTxId });
		console.info(JSON.stringify({ event: "check_settlement_sent", id: check.id, relayTxId }));
	}

	private async pollSettlement(check: Check, relayTxId: string, authorization: Authorization): Promise<void> {
		const outcome = await resolveRelayedTx(this.sender, this.client, CHECKS_CHAIN_ID, relayTxId, USDC_ADDRESS);
		if (outcome.kind === "pending") {
			return;
		}
		if (outcome.kind === "failed") {
			// Next round settles again, or finds whoever consumed the authorization.
			this.store.updateCheck(check.id, { payment_relay_id: null, payment_tx_hash: null, last_error: outcome.reason });
			console.error(`Check ${check.id} settlement ${relayTxId} failed: ${outcome.reason}`);
			return;
		}
		this.store.updateCheck(check.id, { payment_relay_id: null, payment_tx_hash: outcome.hash });
		this.recordSettlement(check, outcome.hash, outcome.receipt.logs, authorization);
	}

	private async confirmSettlement(check: Check, hash: Hex, authorization: Authorization): Promise<void> {
		const receipt = await this.client.waitForTransactionReceipt({ hash, confirmations: CONFIRMATIONS });
		if (receipt.status !== "success") {
			this.store.updateCheck(check.id, { payment_tx_hash: null, last_error: `Settlement ${hash} reverted` });
			return;
		}
		this.recordSettlement(check, hash, receipt.logs, authorization);
	}

	private recordSettlement(
		check: Check,
		hash: Hex,
		logs: Parameters<typeof hasUsdcTransfer>[0],
		authorization: Authorization,
	): void {
		const paid = hasUsdcTransfer(logs, {
			from: authorization.from,
			to: this.checksConfig.feeCollector,
			minValue: authorization.value,
		});
		if (!paid) {
			this.transition(check, "FAILED", { payment_tx_hash: hash, last_error: `No fee transfer found in ${hash}` });
			return;
		}
		this.transition(check, "PAID", { payment_tx_hash: hash, last_error: null });
	}

	// ---- Safe path ------------------------------------------------------------

	private async confirmSafePayment(check: Check): Promise<void> {
		const paymentSafeTxHash = check.payment_safe_tx_hash as Hex;
		const { txServiceUrl, safeApiKey, feeCollector } = this.checksConfig;
		const payment = await multisigTransaction(txServiceUrl, safeApiKey, paymentSafeTxHash);

		if (payment?.isExecuted !== true || payment.transactionHash === null) {
			if (nowSeconds() >= check.expires_at) {
				this.transition(check, "EXPIRED", { last_error: "Payment transaction was not executed in time" });
			}
			return;
		}
		if (payment.isSuccessful === false) {
			this.transition(check, "FAILED", {
				payment_tx_hash: payment.transactionHash,
				last_error: "Payment transaction failed",
			});
			return;
		}

		const hash = payment.transactionHash;
		const receipt = await this.client.waitForTransactionReceipt({ hash, confirmations: CONFIRMATIONS });
		const paid =
			hasExecutionSuccess(receipt.logs, check.safe, paymentSafeTxHash) &&
			hasUsdcTransfer(receipt.logs, { from: check.safe, to: feeCollector, minValue: BigInt(check.amount) });
		if (!paid) {
			this.transition(check, "FAILED", { payment_tx_hash: hash, last_error: `No fee payment found in ${hash}` });
			return;
		}
		this.transition(check, "PAID", { payment_tx_hash: hash });
	}

	// ---- proposal -------------------------------------------------------------

	// Polls the proposal transactions in flight, then sends those that have none (first send or
	// resend). An attempt fails when the relayer refuses a transaction or one fails on chain;
	// after MAX_PROPOSAL_ATTEMPTS the check fails. An unreachable relayer is not an attempt.
	private async propose(check: Check): Promise<void> {
		try {
			const relays = check.proposal_relays === null ? await this.planProposals(check) : parseRelays(check);
			const failure = await this.pollProposals(check, relays);
			if (failure !== undefined) {
				if (this.recordProposalFailure(check, relays, failure) === "FAILED") {
					return;
				}
			} else if (relays.every((relay) => relay.landed)) {
				const hashes = relays.map((relay) => relay.hash).join(",");
				this.transition(check, "PROPOSED", { proposal_tx_hash: hashes, last_error: null });
				return;
			}
			await this.sendUnsent(check, relays);
		} catch (e: unknown) {
			if (e instanceof SenderUnavailableError) {
				this.store.updateCheck(check.id, { last_error: e.message });
				console.error(`Check ${check.id} proposal waits for the relayer: ${e.message}`);
				return;
			}
			this.recordProposalFailure(check, parseRelays(this.store.getCheck(check.id) ?? check), errorMessage(e));
		}
	}

	private async planProposals(check: Check): Promise<ProposalRelay[]> {
		const { txServiceUrl, safeApiKey } = this.checksConfig;
		const details = await transactionDetails(txServiceUrl, safeApiKey, BigInt(check.chain_id), check.safe_tx_hash);
		if (details === null) {
			throw new Error("Target transaction could not be loaded from the Transaction Service");
		}
		const calls = buildProposalCalls(this.proxyConfig, details, false);
		await assertProposalsAffordable(this.proxyConfig, this.sender, calls);
		const relays = calls.map(({ chainId, to, data, gasLimit }) => ({
			chainId,
			to,
			data,
			gasLimit: gasLimit.toString(),
			relayTxId: null,
			hash: null,
			landed: false,
		}));
		this.saveRelays(check, relays);
		return relays;
	}

	private async sendUnsent(check: Check, relays: ProposalRelay[]): Promise<void> {
		for (const relay of relays.filter((r) => r.relayTxId === null && !r.landed)) {
			relay.relayTxId = await this.sender.send(relay.chainId, {
				to: relay.to,
				data: relay.data,
				gasLimit: BigInt(relay.gasLimit),
			});
			// Saved after each send, so a restart never sends the same proposal twice.
			this.saveRelays(check, relays);
			console.info(JSON.stringify({ event: "check_proposal_sent", id: check.id, relayTxId: relay.relayTxId }));
		}
	}

	// Returns why a proposal transaction failed, if one did.
	private async pollProposals(check: Check, relays: ProposalRelay[]): Promise<string | undefined> {
		let failure: string | undefined;
		for (const relay of relays.filter((r) => r.relayTxId !== null && !r.landed)) {
			const client = proposalChainClient(this.proxyConfig, relay.chainId as ProposalChainId);
			const outcome = await resolveRelayedTx(this.sender, client, relay.chainId, relay.relayTxId as string, relay.to);
			relay.hash = outcome.hash ?? relay.hash;
			if (outcome.kind === "landed") {
				relay.landed = true;
			} else if (outcome.kind === "failed") {
				relay.relayTxId = null;
				failure ??= outcome.reason;
			}
		}
		this.saveRelays(check, relays);
		return failure;
	}

	// Counts at most one attempt per round: check.attempts is the value at the start of the round.
	private recordProposalFailure(check: Check, relays: ProposalRelay[], reason: string): CheckStatus {
		const attempts = check.attempts + 1;
		const update: CheckUpdate = { attempts, last_error: reason, proposal_relays: serializeRelays(relays) };
		if (attempts >= MAX_PROPOSAL_ATTEMPTS) {
			this.transition(check, "FAILED", update);
			return "FAILED";
		}
		this.store.updateCheck(check.id, update);
		console.error(`Check ${check.id} proposal attempt ${attempts} failed: ${reason}`);
		return check.status;
	}

	private saveRelays(check: Check, relays: ProposalRelay[]): void {
		this.store.updateCheck(check.id, { proposal_relays: serializeRelays(relays) });
	}

	private transition(check: Check, status: CheckStatus, update: CheckUpdate = {}): void {
		this.store.updateCheck(check.id, { ...update, status });
		console.info(
			JSON.stringify({
				event: "check_status",
				id: check.id,
				from: check.status,
				to: status,
				txHash: update.proposal_tx_hash ?? update.payment_tx_hash ?? null,
				error: update.last_error ?? null,
			}),
		);
	}
}

function parseRelays(check: Check): ProposalRelay[] {
	return check.proposal_relays === null ? [] : (JSON.parse(check.proposal_relays) as ProposalRelay[]);
}

function serializeRelays(relays: ProposalRelay[]): string | null {
	return relays.length === 0 ? null : JSON.stringify(relays);
}

// The oracle pulls its fee from the proposer (the relayer), which needs a standing approval.
// We only warn: approving is a deliberate, one-off operator action.
export async function warnIfOracleAllowanceLow(config: Config, sender: Sender): Promise<void> {
	for (const chainId of config.CHAIN_IDS) {
		const proposer = await sender.address(chainId);
		const client = proposalChainClient(config, chainId);
		const oracles = config.CONSENSUS_CONFIGS[String(chainId)].flatMap((c) => (c.oracle ? [c.oracle] : []));
		for (const shortfall of await findOracleAllowanceShortfalls(client, proposer, oracles)) {
			console.warn(
				`WARNING: relayer ${proposer} has approved ${shortfall.allowance} of fee token ${shortfall.token} to oracle ${shortfall.oracle} on chain ${chainId}, below the fee of ${shortfall.fee}. Proposals will fail until you send the approval through the OZ Relayer:\n` +
					approveCommand(config, chainId, shortfall.token, shortfall.oracle),
			);
		}
	}
}

// The API key is left as a shell variable so it never ends up in logs.
export function approveCommand(config: Config, chainId: number, token: Address, spender: Address): string {
	const relayerId = config.OZ_RELAYER_IDS[String(chainId)];
	const data = encodeFunctionData({ abi: ERC20_FUNCTIONS, functionName: "approve", args: [spender, maxUint256] });
	const body = JSON.stringify({ to: token, value: 0, data, speed: "fast" });
	return [
		`  curl -X POST "${config.OZ_URL.replace(/\/+$/, "")}/api/v1/relayers/${relayerId}/transactions" \\`,
		`    -H "Authorization: Bearer $OZ_API_KEY" -H "Content-Type: application/json" \\`,
		`    -d '${body}'`,
	].join("\n");
}

function errorMessage(e: unknown): string {
	return e instanceof BaseError ? e.shortMessage : e instanceof Error ? e.message : String(e);
}
