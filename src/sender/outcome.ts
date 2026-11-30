import {
	type Address,
	type Hex,
	isAddressEqual,
	type PublicClient,
	TransactionNotFoundError,
	type TransactionReceipt,
	TransactionReceiptNotFoundError,
} from "viem";
import type { RelayerTxStatus, Sender } from "./types.js";

export type RelayedTxOutcome =
	| { kind: "pending"; hash: Hex | null }
	| { kind: "landed"; hash: Hex; receipt: TransactionReceipt }
	| { kind: "failed"; hash: Hex | null; reason: string };

// Statuses after which the relayer no longer touches the transaction.
const FINAL_STATUSES: ReadonlySet<RelayerTxStatus> = new Set(["confirmed", "failed", "canceled", "expired"]);
// Statuses for which a receipt may exist.
const SETTLING_STATUSES: ReadonlySet<RelayerTxStatus> = new Set(["mined", ...FINAL_STATUSES]);

// Combines the relayer's view with the chain's. The chain wins: OZ Relayer 1.8.0 can report
// "failed" for a transaction that was mined (OZ #817), so a failure is only accepted when the
// broadcast transaction is unknown to the chain or did not do what we sent.
export async function resolveRelayedTx(
	sender: Sender,
	client: PublicClient,
	chainId: number,
	id: string,
	expectedTo: Address,
): Promise<RelayedTxOutcome> {
	const state = await sender.status(chainId, id);
	if (!SETTLING_STATUSES.has(state.status)) {
		return { kind: "pending", hash: state.hash };
	}
	if (state.hash === null) {
		return FINAL_STATUSES.has(state.status)
			? { kind: "failed", hash: null, reason: relayerFailure(state.status, state.reason) }
			: { kind: "pending", hash: null };
	}

	const receipt = await findReceipt(client, state.hash);
	if (receipt === null) {
		const relayerGaveUp = FINAL_STATUSES.has(state.status) && state.status !== "confirmed";
		if (relayerGaveUp && !(await isKnownToChain(client, state.hash))) {
			return { kind: "failed", hash: state.hash, reason: relayerFailure(state.status, state.reason) };
		}
		// Mined per the relayer, or still known to the node: the receipt is lagging.
		return { kind: "pending", hash: state.hash };
	}
	// A canceled transaction is replaced by a no-op to the relayer itself.
	if (receipt.to === null || !isAddressEqual(receipt.to, expectedTo)) {
		return { kind: "failed", hash: state.hash, reason: `Transaction ${state.hash} did not call ${expectedTo}` };
	}
	if (receipt.status !== "success") {
		return { kind: "failed", hash: state.hash, reason: `Transaction ${state.hash} reverted` };
	}
	return { kind: "landed", hash: state.hash, receipt };
}

export async function findReceipt(client: PublicClient, hash: Hex): Promise<TransactionReceipt | null> {
	try {
		return await client.getTransactionReceipt({ hash });
	} catch (e: unknown) {
		if (e instanceof TransactionReceiptNotFoundError) {
			return null;
		}
		throw e;
	}
}

async function isKnownToChain(client: PublicClient, hash: Hex): Promise<boolean> {
	try {
		await client.getTransaction({ hash });
		return true;
	} catch (e: unknown) {
		if (e instanceof TransactionNotFoundError) {
			return false;
		}
		throw e;
	}
}

function relayerFailure(status: RelayerTxStatus, reason: string | null): string {
	return `Relayer reported ${status}${reason === null ? "" : `: ${reason}`}`;
}
