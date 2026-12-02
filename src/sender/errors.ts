// Errors never include the API key or request headers, so they are safe to log.

export class SenderError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SenderError";
	}
}

// No relayer is configured for the chain.
export class SenderConfigError extends SenderError {
	constructor(message: string) {
		super(message);
		this.name = "SenderConfigError";
	}
}

// The relayer could not be reached or answered with a transient error (timeout, 429, 5xx,
// unparseable body). Retrying later may succeed; the transaction may or may not have been accepted.
export class SenderUnavailableError extends SenderError {
	constructor(message: string) {
		super(message);
		this.name = "SenderUnavailableError";
	}
}

// The relayer refused the request (4xx). Retrying the same request will not help.
export class SenderRejectedError extends SenderError {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
		this.name = "SenderRejectedError";
	}
}
