import type { Address } from "viem";
import type z from "zod";
import { SenderConfigError, SenderRejectedError, SenderUnavailableError } from "./errors.js";
import {
	errorResponseSchema,
	relayerResponseSchema,
	sendResponseSchema,
	transactionResponseSchema,
} from "./schemas.js";
import type { OzSenderOptions, RelayerTxState, Sender, SenderTransaction } from "./types.js";

const DEFAULT_TIMEOUT_MS = 10_000;

// Speed-based pricing: the relayer derives EIP-1559 fees from the network.
const SPEED = "fast";

// Client for the OpenZeppelin Relayer 1.8.0 REST API (one relayer per chain).
export class OzRelayerSender implements Sender {
	private readonly baseUrl: string;
	private readonly timeoutMs: number;
	private readonly fetch: typeof fetch;
	private readonly addresses = new Map<number, Promise<Address>>();

	constructor(private readonly options: OzSenderOptions) {
		this.baseUrl = options.url.replace(/\/+$/, "");
		this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.fetch = options.fetch ?? fetch;
	}

	async send(chainId: number, tx: SenderTransaction): Promise<string> {
		const body = {
			to: tx.to,
			value: toJsonNumber(tx.value ?? 0n),
			data: tx.data,
			speed: SPEED,
			...(tx.gasLimit === undefined ? {} : { gas_limit: toJsonNumber(tx.gasLimit) }),
		};
		const response = await this.request(chainId, "POST", "/transactions", sendResponseSchema, body);
		return response.data.id;
	}

	async status(chainId: number, id: string): Promise<RelayerTxState> {
		const path = `/transactions/${encodeURIComponent(id)}`;
		const { data } = await this.request(chainId, "GET", path, transactionResponseSchema);
		return { status: data.status, hash: data.hash ?? null, reason: data.status_reason ?? null };
	}

	// Cached per chain; a failed lookup is retried on the next call.
	address(chainId: number): Promise<Address> {
		let address = this.addresses.get(chainId);
		if (address === undefined) {
			address = this.request(chainId, "GET", "", relayerResponseSchema).then((response) => response.data.address);
			address.catch(() => this.addresses.delete(chainId));
			this.addresses.set(chainId, address);
		}
		return address;
	}

	private relayerId(chainId: number): string {
		const id = this.options.relayerIds[String(chainId)];
		if (id === undefined) {
			throw new SenderConfigError(`No OZ relayer configured for chain ${chainId} (OZ_RELAYER_IDS)`);
		}
		return id;
	}

	private async request<T extends z.ZodTypeAny>(
		chainId: number,
		method: "GET" | "POST",
		path: string,
		schema: T,
		body?: unknown,
	): Promise<z.output<T>> {
		const relayerPath = `/api/v1/relayers/${encodeURIComponent(this.relayerId(chainId))}${path}`;
		// Used in error messages: never the base URL (could carry credentials) nor the headers.
		const label = `OZ Relayer ${method} ${relayerPath}`;

		let response: Response;
		try {
			response = await this.fetch(`${this.baseUrl}${relayerPath}`, {
				method,
				headers: {
					Authorization: `Bearer ${this.options.apiKey}`,
					Accept: "application/json",
					...(body === undefined ? {} : { "Content-Type": "application/json" }),
				},
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: AbortSignal.timeout(this.timeoutMs),
			});
		} catch (e: unknown) {
			throw new SenderUnavailableError(`${label} failed: ${describeFetchError(e)}`);
		}

		const json: unknown = await response.json().catch(() => undefined);
		if (!response.ok) {
			const message = `${label} returned ${response.status}: ${errorMessage(json)}`;
			if (response.status === 429 || response.status >= 500) {
				throw new SenderUnavailableError(message);
			}
			throw new SenderRejectedError(message, response.status);
		}
		const parsed = schema.safeParse(json);
		if (!parsed.success) {
			// OZ answers some invalid requests with 200 and success: false.
			if (isFailureEnvelope(json)) {
				throw new SenderRejectedError(`${label} was refused: ${errorMessage(json)}`, response.status);
			}
			throw new SenderUnavailableError(`${label} returned an unexpected body`);
		}
		return parsed.data;
	}
}

// OZ deserializes value (U256) and gas_limit (u64) from JSON; numbers are used while they are
// exactly representable, decimal strings beyond that.
function toJsonNumber(value: bigint): number | string {
	return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
}

function errorMessage(json: unknown): string {
	const parsed = errorResponseSchema.safeParse(json);
	return (parsed.success ? parsed.data.error : undefined) ?? "no error message";
}

function isFailureEnvelope(json: unknown): boolean {
	return typeof json === "object" && json !== null && (json as { success?: unknown }).success === false;
}

function describeFetchError(e: unknown): string {
	if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
		return "timed out";
	}
	return e instanceof Error ? e.message : String(e);
}
