import type { Address, Hex } from "viem";
import type z from "zod";
import type { checkRequestSchema, eip3009PaymentSchema, safeTxPaymentSchema } from "./schemas.js";

export type CheckStatus = "PENDING_PAYMENT" | "PAID" | "PROPOSED" | "EXPIRED" | "FAILED";
export type PaymentType = "eip3009" | "safeTx";

// One row of the `checks` table. Timestamps are unix seconds; amounts are decimal strings.
export type Check = {
	id: string;
	chain_id: number;
	safe: Address;
	safe_tx_hash: Hex;
	payment_type: PaymentType;
	payer: Address;
	amount: string;
	auth_json: string | null;
	signature: Hex | null;
	auth_nonce: Hex | null;
	payment_safe_tx_hash: Hex | null;
	payment_tx_hash: Hex | null;
	// OZ Relayer id of our settlement transaction (wallet path), while it is in flight.
	payment_relay_id: string | null;
	proposal_tx_hash: string | null;
	// JSON ProposalRelay[]: one entry per proposal transaction handed to the relayer.
	proposal_relays: string | null;
	status: CheckStatus;
	attempts: number;
	last_error: string | null;
	expires_at: number;
	created_at: number;
	updated_at: number;
};

export type NewCheck = Pick<
	Check,
	| "chain_id"
	| "safe"
	| "safe_tx_hash"
	| "payment_type"
	| "payer"
	| "amount"
	| "auth_json"
	| "signature"
	| "auth_nonce"
	| "payment_safe_tx_hash"
	| "expires_at"
>;

export type CheckUpdate = Partial<
	Pick<
		Check,
		| "status"
		| "payment_tx_hash"
		| "payment_relay_id"
		| "proposal_tx_hash"
		| "proposal_relays"
		| "attempts"
		| "last_error"
	>
>;

// A proposal transaction of a check. relayTxId is null until it is (re)sent; landed once mined successfully.
export type ProposalRelay = {
	chainId: number;
	to: Address;
	data: Hex;
	gasLimit: string;
	relayTxId: string | null;
	hash: Hex | null;
	landed: boolean;
};

export type CheckRequest = z.output<typeof checkRequestSchema>;
export type Eip3009Payment = z.output<typeof eip3009PaymentSchema>;
export type SafeTxPayment = z.output<typeof safeTxPaymentSchema>;
export type Authorization = Eip3009Payment["authorization"];
