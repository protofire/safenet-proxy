import { createPublicClient, extractChain, http, type PublicClient } from "viem";
import { supportedChains } from "./chains.js";
import type { Config } from "./types.js";

// Read-only client for one of the proposal chains (CHAIN_IDS).
export function proposalChainClient(config: Config, chainId: Config["CHAIN_IDS"][number]): PublicClient {
	return createPublicClient({
		chain: extractChain({ chains: supportedChains, id: chainId }),
		transport: http(config.RPC_URLS[String(chainId)]),
	});
}
