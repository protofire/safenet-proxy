import type { Address, Hex } from "viem";
import type z from "zod";
import type { relayerTxStatusSchema } from "./schemas.js";

// A transaction for the relayer to sign and send. The relayer picks nonce and gas price.
export type SenderTransaction = {
	to: Address;
	data: Hex;
	value?: bigint;
	// Optional: without it the relayer estimates the gas limit itself.
	gasLimit?: bigint;
};

export type RelayerTxStatus = z.output<typeof relayerTxStatusSchema>;

export type RelayerTxState = {
	status: RelayerTxStatus;
	// Hash of the latest broadcast attempt, null until the relayer has signed the transaction.
	hash: Hex | null;
	reason: string | null;
};

// Sends transactions through a relayer that holds the signing key, so the proxy never does.
export interface Sender {
	// Returns the relayer's id for the transaction.
	send(chainId: number, tx: SenderTransaction): Promise<string>;
	status(chainId: number, id: string): Promise<RelayerTxState>;
	// The address that signs, pays gas and is msg.sender for the chain's transactions.
	address(chainId: number): Promise<Address>;
}

export type OzSenderOptions = {
	url: string;
	apiKey: string;
	// chainId → OZ relayer id, e.g. { "100": "gnosis" }.
	relayerIds: Record<string, string>;
	timeoutMs?: number;
	fetch?: typeof fetch;
};
