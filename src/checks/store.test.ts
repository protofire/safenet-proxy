import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { CheckStore } from "./store.js";

let dir: string | undefined;

afterEach(() => {
	if (dir !== undefined) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("CheckStore", () => {
	it("adds the relayer columns to a store created before them", () => {
		dir = mkdtempSync(join(tmpdir(), "checks-"));
		const path = join(dir, "checks.sqlite");
		const old = new Database(path);
		// The schema as released, before the relayer columns.
		old.exec(`CREATE TABLE checks (
			id TEXT PRIMARY KEY, chain_id INTEGER NOT NULL, safe TEXT NOT NULL, safe_tx_hash TEXT NOT NULL,
			payment_type TEXT NOT NULL, payer TEXT NOT NULL, amount TEXT NOT NULL, auth_json TEXT, signature TEXT,
			auth_nonce TEXT UNIQUE, payment_safe_tx_hash TEXT UNIQUE, payment_tx_hash TEXT, proposal_tx_hash TEXT,
			status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, expires_at INTEGER NOT NULL,
			created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
		old.close();

		new CheckStore(path).close();

		const columns = (new Database(path).prepare("PRAGMA table_info(checks)").all() as { name: string }[]).map(
			(column) => column.name,
		);
		expect(columns).toEqual(expect.arrayContaining(["payment_relay_id", "proposal_relays"]));
	});
});
