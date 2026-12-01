# CLAUDE.md - Safenet Proxy Development Guide

## Project Overview

Safenet Proxy is a Node.js service that handles blockchain transaction proposals and multisig interactions. It provides endpoints for proposing and managing Safe multisig transactions across multiple blockchain networks, and is deployed as a container image to Kubernetes. It holds no private key: every transaction is signed and sent by the shared OpenZeppelin Relayer (1.8.0) through its REST API.

**Tech Stack:**
- Node.js 22+ (served via `@hono/node-server`)
- Hono (lightweight web framework)
- TypeScript
- Viem (Ethereum library)
- Biome (linting and formatting)

## Repository Structure

```
src/
├── index.ts                 # Process entry point: config validation, sender, HTTP server, shutdown
├── app.ts                   # Hono app and route definitions
├── config/                  # Configuration and chain definitions
│   ├── chains.ts           # Supported blockchain networks
│   ├── clients.ts          # Read-only clients for the proposal chains
│   ├── schemas.ts          # Zod validation schemas
│   └── types.ts            # TypeScript type definitions
├── sender/                 # OZ Relayer client: the only way the proxy sends transactions
│   ├── oz.ts               # send / status / address over the OZ REST API
│   └── outcome.ts          # Relayer status + on-chain receipt (OZ #817)
├── proposals/              # Transaction proposal handling
│   ├── handler.ts          # Proposal endpoints
│   └── proposer.ts         # Builds, funds-checks and sends proposals through the Sender
├── checks/                 # Phase 2 POC: user-paid checks (worker, store, gateway screening)
├── queue/
│   └── funding.ts          # Relayer balance/allowance checks
├── safe/                   # Safe multisig interactions
│   ├── service.ts          # Safe contract interactions
│   ├── schemas.ts          # Safe-specific schemas
│   └── types.ts            # Safe types
└── utils/                  # Utility functions
    ├── abis.ts             # Smart contract ABIs
    ├── errors.ts           # Error handling
    └── schemas.ts          # Shared schemas
```

## Development Setup

1. **Install dependencies:**
   ```sh
   npm install
   ```

2. **Environment variables:**
   Copy `.env.example` to `.env` and fill it in. All variables are documented in the README;
   the required secrets are:
   - `OZ_API_KEY`: OpenZeppelin Relayer API key (with `OZ_URL` and `OZ_RELAYER_IDS`)
   - `RPC_URLS`: JSON mapping of chain ID to RPC URL
   - `GATEWAY_AUTH`: gateway service token, only when paid checks are on (with `GATEWAY_URL`)

## Development Workflow

### Local Development
```sh
npm run dev
```
Starts a local development server on `http://localhost:8787` with live reload, loading `.env` if present.

### Code Quality

**Linting and Type Checking:**
```sh
npm run check
```
Runs Biome linting and TypeScript type checking

**Auto-fix Issues:**
```sh
npm run fix
```
Automatically fixes Biome linting issues (formatting, imports, etc.)

### Build and Run

```sh
npm run build   # compiles src/ to dist/ (tests excluded)
npm start       # runs dist/index.js
```

### Deployment

The service ships as a container image built from the `Dockerfile` and is deployed to Kubernetes by DevOps. Deployment-relevant behaviour (port, `/health` probe, single replica, 30s shutdown drain) is described in the README.

Before deploying, ensure:
- All checks pass: `npm run check`
- Tests pass: `npm test`
- Required secrets are provided as environment variables (OZ_API_KEY, RPC_URLS, and GATEWAY_AUTH with paid checks)

## Testing the Service

Test the `/propose` endpoint:
```sh
curl http://localhost:8787/propose \
    -H "Accept: application/json" \
    -H "content-type: application/json" \
    -d '{"type":"EXECUTED_MULTISIG_TRANSACTION","chainId":"1","address":"0x1280C3d641ad0517918e0E4C41F4Ad25f6b39144","safeTxHash":"0x20e178f2ce590c235d30a6e99a78e799053f36bafe2d2022a642be03cb89058c"}'
```

## Key Guidelines for Development

### Planning
- All tasks should always be planned first
- Add planning information to the `features` folder and follow the [README](./features/README.md) in that folder

### Code Quality
- Run `npm run check` before committing
- Use `npm run fix` to auto-correct formatting issues
- Readable code has priority. In doubt rather create a new method so that it is easier to understand.
- All code must pass TypeScript strict mode checks
- Use Zod for runtime validation of external inputs

### Testing
- All added code should be covered by automated tests
- Use mocks to isolate the test to the relevant code
- Don't oververify mocks, verify observable outcomes (i.e. return values and side effects).

### Type Safety
- Leverage TypeScript's type system - avoid `any` types
- Define types in dedicated `types.ts` files
- Use Zod schemas for API request/response validation

### Git Workflow
- Develop on assigned feature branches (e.g., `claude/create-claude-md-ZF0Wv`)
- Write clear, descriptive commit messages
- Push changes to the designated branch
- Include relevant context in commit messages

### Security Considerations
- The proxy holds no signing key; never add one. Transactions go through the Sender (`src/sender/`)
- Never log the OZ API key or the gateway token
- Private keys should never be committed to the repository
- All secrets are provided as environment variables by the deployment; never hardcode them
- Validate all external inputs with Zod schemas
- Review smart contract interactions in `src/safe/service.ts`

## Important Files for Claude

- **src/index.ts** - Process entry point (config validation, sender wiring, HTTP server, graceful shutdown)
- **src/app.ts** - Route definitions
- **src/sender/oz.ts** - OZ Relayer client
- **Dockerfile** - Container image definition
- **package.json** - Dependencies and npm scripts
- **tsconfig.json** - TypeScript configuration
- **biome.json** - Linting and formatting configuration

## Common Tasks

### Adding a New Endpoint
1. Create a handler in the appropriate directory (e.g., `src/proposals/`)
2. Define request/response schemas using Zod
3. Register the route in `src/app.ts`
4. Add TypeScript types
5. Test locally with `npm run dev`

### Updating Chain Configuration
- Modify `src/config/chains.ts` to add/update networks
- Update corresponding types in `src/config/types.ts`
- Add validation schemas in `src/config/schemas.ts`

### Working with Safe Contracts
- Smart contract interactions are in `src/safe/service.ts`
- Contract ABIs are defined in `src/utils/abis.ts`
- Use Viem for reading chain state and encoding calldata; send transactions through the Sender

## Git Branch Naming Convention

Branch names must follow the pattern `<prefix>/<description>` where:

- `<prefix>` is one of: `feat`, `fix`, `docs`, `refactor`, `chore`, `test`, `claude`
- `<description>` is kebab-case and meaningfully describes the specific change being made

### Good examples

```
feat/add-frost-key-rotation
fix/staking-withdrawal-overflow
docs/update-validator-setup-guide
refactor/simplify-consensus-state-machine
chore/bump-viem-to-v3
claude/add-claude-md-branch-rules
```

### Bad examples

```
dev
wip
my-branch
feat/wip
fix/stuff
```

Always use a name that makes the purpose of the branch immediately clear to anyone reading it.

## Troubleshooting

**Build Fails:**
- Run `npm run check` to see type errors
- Run `npm run fix` to auto-correct formatting

**Startup Fails with a ZodError:**
- The environment is validated on startup; the error lists the missing or malformed variable
- Note that Node's `--env-file` parser mishandles indented comment lines in `.env`

## References

- [Hono Documentation](https://hono.dev/)
- [Hono Node.js adapter](https://github.com/honojs/node-server)
- [Viem Documentation](https://viem.sh/)
- [Zod Documentation](https://zod.dev/)
