## Safenet Proxy

A Node.js service that receives Safe Transaction Service webhooks and proposes the
corresponding Safe transactions to Safenet consensus contracts. It is built with Hono and
viem and ships as a container image.

The proxy holds no private key: every transaction it sends is signed and sent by the shared
[OpenZeppelin Relayer](https://github.com/OpenZeppelin/openzeppelin-relayer) (1.8.0) through
its REST API (`src/sender/`).

### Development setup

- Install dependencies
```sh
npm install
```

- Create a local environment file and fill in the values (see [Configuration](#configuration))
```sh
cp .env.example .env
```

- Start the server with live reload on `http://localhost:8787`
```sh
npm run dev
```

- Run tests, linting and type checks
```sh
npm test
npm run check
```

### Configuration

All configuration is read from environment variables. They are validated on startup; the
process exits immediately with the validation error if anything is missing or malformed.

Secrets:

```sh
# OZ Relayer admin API key (Authorization: Bearer). It can send any transaction from the
# relayer wallet, so it stays server-side.
OZ_API_KEY=

# JSON object mapping chain ID → RPC URL
RPC_URLS={"100":"https://rpc.gnosischain.com"}

# Optional API key for the Safe Transaction Services
SAFE_API_KEY=

# Optional bearer token for /tx, /propose, /sampled. Without it, they close when FEE_COLLECTOR is set.
PROPOSAL_AUTH_TOKEN=
```

Non-secret settings:

```sh
# Base URL of the OZ Relayer
OZ_URL=https://relayer.example.com

# JSON object mapping chain ID → OZ relayer id. Needs every chain in CHAIN_IDS (plus 42161
# when paid checks are on). The relayer's address is read from GET /api/v1/relayers/{id}.
OZ_RELAYER_IDS={"100":"gnosis","42161":"arbitrum"}

# JSON object mapping chain ID → base URL of the Safe Transaction Service
TX_SERVICE_URLS={"1":"https://transaction-ethereum.safe.protofire.io","42161":"https://transaction-arbitrum.safe.protofire.io"}

# JSON object mapping chain ID → list of consensus configs (address + optional oracle +
# optional disableSampled). Each safe transaction is proposed individually to every address
# in the list, unless a config entry sets an oracle, in which case it is submitted via the
# oracle instead. Entries with disableSampled skip transactions received via /sampled.
CONSENSUS_CONFIGS={"11155111":[{"address":"0xAbc..."}],"100":[{"address":"0xDef..."},{"address":"0x123...","oracle":"0x456...","disableSampled":true}]}

# Comma-separated list of chain IDs to submit attestations to
CHAIN_IDS=100

# Percentage of /sampled requests to process (defaults to 10)
SAMPLE_RATE=100

# Safe webhook type to react to: EXECUTED_MULTISIG_TRANSACTION (default) or PENDING_MULTISIG_TRANSACTION
WEBHOOK_TYPE=PENDING_MULTISIG_TRANSACTION

# HTTP port (defaults to 8787)
PORT=8787
```

### Endpoints

- `POST /propose` — Safe Transaction Service webhook; looks up the transaction and proposes it.
- `POST /sampled` — same as `/propose`, but only for enabled Safes and subject to `SAMPLE_RATE`.
- `POST /tx` — proposes a fully specified Safe transaction directly.
- `GET /health` — liveness/readiness probe, returns `{"status":"ok"}`.

`/tx`, `/propose`, `/sampled` need `Authorization: Bearer $PROPOSAL_AUTH_TOKEN` when a token is set
or paid checks are on (else `401`). Webhooks must send the token.

Each proposal (one per consensus contract) is handed to the OZ relayer of its chain as its
own transaction; there is no batching and no queue in the proxy. The endpoints answer `202`
once OZ accepted the transactions, without waiting for them to be mined (OZ handles nonces,
gas pricing and resubmission). They answer `402` when the relayer cannot pay gas or oracle
fees, `503` when OZ is unreachable (the webhook should retry) and `502` when OZ refuses the
transaction. If OZ fails after some proposals of a request were accepted, a retry proposes
those again.

### Container image

```sh
docker build -t safenet-proxy .
docker run --rm -p 8787:8787 --env-file .env safenet-proxy
```

The image runs `node dist/index.js` as the unprivileged `node` user and listens on `PORT`
(default `8787`).

### Deployment notes

- Run a **single replica**: the paid-checks worker and its SQLite store are local to the
  process. (Nonces are no longer a reason: OZ assigns them.)
- Point liveness and readiness probes at `GET /health`.
- On `SIGTERM` the server stops accepting connections and lets the check worker finish its
  current round (up to 30 seconds), so the termination grace period should be at least 40 seconds.
- Secrets: `OZ_API_KEY`, `GATEWAY_AUTH`, `SAFE_API_KEY`, `PROPOSAL_AUTH_TOKEN`, `RPC_URLS`.

### Migration from `PRIVATE_KEY`

- `PRIVATE_KEY`, `RELAYING_SAFES` and `MAX_BATCH_GAS` are gone; remove them from the deployment.
  `PRIVATE_KEY` is no longer read, so leaving it set has no effect, but it should be deleted
  from the secrets store.
- Set `OZ_URL`, `OZ_API_KEY`, `OZ_RELAYER_IDS` (and, with paid checks, `GATEWAY_URL`,
  `GATEWAY_AUTH`).
- Fund the OZ relayer address instead of the old key's address (see [Funding](#funding)),
  and approve the oracle from it once.

You can test the service by triggering a request against it:

```sh
curl http://localhost:8787/propose \
    -H "Accept: application/json" \
    -H "content-type: application/json" \
    -d '{"type":"EXECUTED_MULTISIG_TRANSACTION","chainId":"1","address":"0x1280C3d641ad0517918e0E4C41F4AD25f6b39144","safeTxHash":"0x20e178f2ce590c235d30a6e99a78e799053f36bafe2d2022a642be03cb89058c"}'
```

## Phase 2 POC: user-paid checks

Owners pay 0.5 USDC on the Safe's chain; only after that payment is confirmed does the proxy
propose the transaction on Gnosis (the OZ relayer pays the Safenet fee). The payer and the Safe
are screened against the sanctions list through the gateway before any payment is taken. POC scope: **Arbitrum One
(42161) only**, fee hardcoded in `src/checks/config.ts`. Code lives in `src/checks/`.

### Configuration

Enabled only when `FEE_COLLECTOR` is set (otherwise `/v1/*` returns 500 and no worker runs).

```sh
FEE_COLLECTOR=0x...                     # Arbitrum address receiving the fee (EOA or Safe)
CHECKS_DB_PATH=data/checks.sqlite       # SQLite job store (default shown; data/ is gitignored)
GATEWAY_URL=https://gateway.example.com # safe-client-gateway with the sanctions screening endpoint
GATEWAY_AUTH=...                        # secret: the gateway's AUTH_TOKEN ("Authorization: Basic <token>")
OZ_RELAYER_IDS={"100":"gnosis","42161":"arbitrum"}   # needs 42161 for the settlement
RPC_URLS={"100":"https://rpc.gnosischain.com","42161":"https://arb1.arbitrum.io/rpc"}
TX_SERVICE_URLS={"42161":"https://transaction-arbitrum.safe.protofire.io"}
CONSENSUS_CONFIGS={"100":[{"address":"0xc855761D619f6002923507cE68B84d7689C2aa96","oracle":"0x4F61B8832978e83b80D69551AEf07557DBE41d03"}]}
CHAIN_IDS=100
# scripts only
OWNER_PRIVATE_KEY=0x...                 # Safe owner signing the USDC authorization
PROXY_URL=http://localhost:8787
```

### Funding

| Account | Chain | Needs |
| --- | --- | --- |
| OZ relayer `arbitrum` (settler) | Arbitrum | ETH for `transferWithAuthorization` gas |
| OZ relayer `gnosis` (proposer) | Gnosis | xDAI for gas, the oracle fee token (USDC.e, `oracle.FEE_TOKEN()`) ≥ `oracle.fee()` per check |
| OZ relayer `gnosis` | Gnosis | one-off `approve(oracle, max)` on the fee token, sent through the OZ API. On startup the proxy logs the exact `curl` call (with `$OZ_API_KEY` left as a shell variable) if the allowance is too low; it never approves by itself |
| Owner wallet (wallet path) | Arbitrum | ≥ 0.5 USDC |
| Safe (Safe path) | Arbitrum | ≥ 0.5 USDC, plus a pending tx to check |

### Endpoints

- `GET /v1/quote/42161?safe=<safe>&payer=<payer>` → `{ token, fee, feeCollector, chainId }`
  - With `safe` and `payer` (both or neither, else `400`), both are screened first. **The UI must
    send them** and call the quote before building any payment: on the Safe path the payment tx
    can exist (even be executed) before `POST /v1/checks`, so screening there alone is too late.
    `payer` is the signing wallet (wallet path) or the Safe itself (Safe path).
  - Without them (older UIs) the fee is returned without screening.
- `POST /v1/checks` `{ chainId, safe, safeTxHash, payment }` → `202 { id, status }`
  - `400` invalid, `402` payer lacks USDC, `409` a check exists (body is that check), `422` target tx missing/executed
  - Screens `{payer, safe}` after validation and before the check is stored (so before any
    settlement or payment confirmation).
- `GET /v1/checks/42161/:safeTxHash` → `{ id, status, paymentType, paymentTxHash, proposalTxHash, error }`

Screening refusals (quote and checks), always fail closed:

| Gateway answer | Proxy answer |
| --- | --- |
| `200` `clear` / `disabled` | continue |
| `403` `SANCTIONED` | `403 { success: false, code: "SANCTIONED", message }` |
| `503`, timeout (5s), auth failure, anything else | `503 { success: false, code: "SCREENING_UNAVAILABLE", message }` |

The gateway call is `POST {GATEWAY_URL}/v1/chains/{chainId}/sanctions/screen`
`{ addresses: [payer, safe], source: "safenet-check" }`. Each refusal is logged as
`{"event":"check_refused","endpoint":...,"code":...,"reason":...,"chainId":...,"safe":...,"payer":...}`.

Statuses: `PENDING_PAYMENT → PAID → PROPOSED`, or `EXPIRED` / `FAILED` (with `error`). An
`EXPIRED` check, or a `FAILED` one that never took payment, can be requested again.

A worker runs every 5s, one job at a time, and logs each transition as JSON
(`{"event":"check_status","id":...,"from":...,"to":...,"txHash":...}`). It never waits for
mining: each round either sends a transaction through OZ (storing its OZ id) or polls the
OZ status of the one in flight. Before treating an OZ failure as final it checks the chain
(receipt by hash, or whether the node still knows the tx), because OZ 1.8.0 can report
`failed` for a mined tx ([#817](https://github.com/OpenZeppelin/openzeppelin-relayer/issues/817)).
A failed proposal is resent up to 3 attempts, then the check is `FAILED`; an unreachable OZ
does not use up attempts.

### Wallet path (EIP-3009)

1. The owner signs USDC `TransferWithAuthorization` to `FEE_COLLECTOR` with
   `nonce = keccak256(abi.encode(chainId, safe, safeTxHash))`, valid for ≥ 10 minutes.
2. `POST /v1/checks` with `payment = { type: "eip3009", authorization, signature }`.
3. The worker sends `transferWithAuthorization` through the OZ `arbitrum` relayer (or picks up the
   tx of whoever settled it first), checks the `Transfer` log → `PAID`, then proposes on Gnosis → `PROPOSED`. Unsettled
   past `validBefore` → `EXPIRED`.

Backend-only demo with the signing script (proxy must be running):

```sh
npm run dev
# in another shell; prints the request body, --send also posts it
OWNER_PRIVATE_KEY=0x... npm run sign-3009 -- <safe> <safeTxHash> --send
curl http://localhost:8787/v1/checks/42161/<safeTxHash>
```

### Safe path

1. The Safe proposes (and later executes) a separate tx `USDC.transfer(FEE_COLLECTOR, 0.5 USDC)`.
   Without UI support, build it with:
   ```sh
   npm run build-safe-payment            # or: npm run build-safe-payment -- <feeCollector>
   ```
   and enter it in the Safe app's Transaction Builder (contract = USDC, method `transfer`).
2. Register it once it has a `safeTxHash` (it does not need to be executed yet):
   ```sh
   curl http://localhost:8787/v1/checks -H 'content-type: application/json' \
     -d '{"chainId":42161,"safe":"<safe>","safeTxHash":"<target safeTxHash>","payment":{"type":"safeTx","paymentSafeTxHash":"<payment safeTxHash>"}}'
   ```
3. The worker polls the Transaction Service. Once the payment is executed it requires, in the
   Arbitrum receipt, the Safe's `ExecutionSuccess(paymentSafeTxHash)` and a USDC
   `Transfer(safe → FEE_COLLECTOR, ≥ fee)` → `PAID` → `PROPOSED`. Not executed within 24h → `EXPIRED`.

### POC limitations

- One chain, hardcoded fee, no refunds (`FAILED` just records the error).
- OZ ids are stored before polling, so a restart resumes polling instead of sending again. A
  send that times out after OZ accepted it is not recorded and is sent again.
- When OZ replaces a tx (gas bump), only its latest hash is checked on chain; if an earlier
  hash mined and OZ reports `failed`, a settlement is still found via `authorizationState`,
  but a proposal may be resent.
- The SQLite file is local; in the container it needs a writable volume.

## Planning Epics

When developing larger epics spanning over multiple PRs with an agent (for example a complex feature or big refactor), generate a plan to help guide the agent by outlining the separate phases in the development. It is recommended to use the `/plan-epic` feature from <https://github.com/safe-research/agents> for this.
