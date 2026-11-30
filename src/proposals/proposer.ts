import { type Address, encodeFunctionData, extractChain, type Hex, size } from "viem";
import { supportedChains } from "../config/chains.js";
import { proposalChainClient } from "../config/clients.js";
import type { Config, ConsensusConfig } from "../config/types.js";
import { assertCanPayGas, assertCanPayOracleFees } from "../queue/funding.js";
import type { SafeTransactionWithDomain } from "../safe/types.js";
import type { Sender } from "../sender/types.js";
import { BETA_CONSENSUS_FUNCTIONS, CONSENSUS_FUNCTIONS } from "../utils/abis.js";

type ProposalChainId = Config["CHAIN_IDS"][number];

// One proposeTransaction call to one consensus contract, sent as its own transaction.
export type ProposalCall = {
	chainId: ProposalChainId;
	to: Address;
	data: Hex;
	gasLimit: bigint;
	oracle?: Address;
};

export type SentProposal = { chainId: ProposalChainId; to: Address; relayTxId: string };

// Base gas requirement for proposeTransaction's onchain execution.
const PROPOSE_TRANSACTION_GAS = 60_000n;
// The oracle variant of proposeTransaction performs an additional call to the oracle to prepare the request.
const ORACLE_GAS_OVERHEAD = 250_000n;

// One call per chain in CHAIN_IDS and consensus contract on that chain. Sampled transactions
// skip contracts that opted out of them.
export function buildProposalCalls(
	config: Config,
	details: SafeTransactionWithDomain,
	sampled: boolean,
): ProposalCall[] {
	return config.CHAIN_IDS.flatMap((chainId) =>
		config.CONSENSUS_CONFIGS[String(chainId)]
			.filter((consensus) => !sampled || !consensus.disableSampled)
			.map((consensus) => buildProposalCall(chainId, consensus, details)),
	);
}

// Lets a request be rejected upfront (402) instead of failing on chain. The relayer pays gas
// and, as the proposer, the oracle fees.
export async function assertProposalsAffordable(config: Config, sender: Sender, calls: ProposalCall[]): Promise<void> {
	await Promise.all(
		config.CHAIN_IDS.map(async (chainId) => {
			const chainCalls = calls.filter((call) => call.chainId === chainId);
			if (chainCalls.length === 0) {
				return;
			}
			const client = proposalChainClient(config, chainId);
			const chain = extractChain({ chains: supportedChains, id: chainId });
			const [relayer, { maxFeePerGas }] = await Promise.all([sender.address(chainId), client.estimateFeesPerGas()]);
			const oracles = chainCalls.flatMap((call) => (call.oracle === undefined ? [] : [call.oracle]));
			await Promise.all([
				assertCanPayGas(client, chain, relayer, chainCalls, bufferMaxFee(maxFeePerGas)),
				assertCanPayOracleFees(client, chain, relayer, oracles),
			]);
		}),
	);
}

// Hands each call to the relayer, one transaction per call, and returns without waiting for
// them to be mined. Stops at the first failure; calls sent before it stay sent.
export async function sendProposals(sender: Sender, calls: ProposalCall[]): Promise<SentProposal[]> {
	const sent: SentProposal[] = [];
	for (const call of calls) {
		const relayTxId = await sender.send(call.chainId, { to: call.to, data: call.data, gasLimit: call.gasLimit });
		sent.push({ chainId: call.chainId, to: call.to, relayTxId });
	}
	return sent;
}

// Doubles maxFeePerGas to guard against price movement before the relayer sends.
function bufferMaxFee(maxFeePerGas: bigint): bigint {
	return maxFeePerGas * 2n;
}

function buildProposalCall(
	chainId: ProposalChainId,
	consensus: ConsensusConfig,
	details: SafeTransactionWithDomain,
): ProposalCall {
	if (consensus.oracle) {
		const data = encodeFunctionData({
			abi: CONSENSUS_FUNCTIONS,
			functionName: "proposeTransaction",
			args: [consensus.oracle, "0x", details],
		});
		const gasLimit = withGasBuffer(PROPOSE_TRANSACTION_GAS + ORACLE_GAS_OVERHEAD + calldataGas(data));
		return { chainId, to: consensus.address, data, gasLimit, oracle: consensus.oracle };
	}
	const data = encodeFunctionData({
		abi: BETA_CONSENSUS_FUNCTIONS,
		functionName: "proposeTransaction",
		args: [details],
	});
	return { chainId, to: consensus.address, data, gasLimit: withGasBuffer(PROPOSE_TRANSACTION_GAS + calldataGas(data)) };
}

// 25 gas/byte = 16 (non-zero calldata, post-Berlin) + 8 (event data) + 1 (overhead)
function calldataGas(callData: Hex): bigint {
	return BigInt(size(callData)) * 25n;
}

// Adds a 20% safety margin on top of an estimated gas requirement.
function withGasBuffer(gas: bigint): bigint {
	return (gas * 120n) / 100n;
}
