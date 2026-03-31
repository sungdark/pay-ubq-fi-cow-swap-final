import type { Address } from "viem";
import { getTokenInfo } from "../constants/supported-reward-tokens.ts";
import { COWSWAP_PARTNER_FEE_BPS, COWSWAP_PARTNER_FEE_RECIPIENT } from "../constants/config.ts";

// CoW Swap API endpoints by chain
const COW_API_BASE: Record<number, string> = {
  1: "https://api.cow.fi/mainnet/api/v1",
  100: "https://api.cow.fi/xdai/api/v1",
  5: "https://api.cow.fi/goerli/api/v1",
  8453: "https://api.cow.fi/base/api/v1",
  42161: "https://api.cow.fi/arbitrum-one/api/v1",
};

// CoW Swap Settlement contract addresses by chain
const COW_SETTLEMENT_ADDRESS: Record<number, Address> = {
  1: "0x9008D19f58AAbD9eD0D709a71d6fE4F2a0EEf5ad",
  100: "0x9008D19f58AAbD9eD0D709a71d6fE4F2a0EEf5ad",
  5: "0x9008D19f58AAbD9eD0D709a71d6fE4F2a0EEf5ad",
  8453: "0x9008D19f58AAbD9eD0D709a71d6fE4F2a0EEf5ad",
  42161: "0x9008D19f58AAbD9eD0D709a71d6fE4F2a0EEf5ad",
};

interface CowSwapQuoteParams {
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  userAddress: Address;
  chainId: number;
}

interface CowSwapQuoteResult {
  estimatedAmountOut: bigint;
  feeAmount?: bigint;
}

interface CowSwapOrderParams {
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  userAddress: Address;
  chainId: number;
  beneficiary: Address;
  deadline?: bigint;
}

interface CowSwapOrderResult {
  orderUid: string;
  txHash?: string;
}

/**
 * Fetches a quote from the CoW Swap API for a potential swap.
 * Does not require signing or submit an order.
 */
export async function getCowSwapQuote(params: CowSwapQuoteParams): Promise<CowSwapQuoteResult> {
  if (!params.chainId) {
    throw new Error("Chain ID is required to get CowSwap quote.");
  }

  const apiBase = COW_API_BASE[params.chainId];
  if (!apiBase) {
    throw new Error(`CoW Swap is not supported on chain ${params.chainId}`);
  }

  const tokenInInfo = getTokenInfo(params.chainId, params.tokenIn);
  const tokenOutInfo = getTokenInfo(params.chainId, params.tokenOut);

  if (!tokenInInfo || !tokenOutInfo) {
    throw new Error(`Cannot find token info for ${params.tokenIn} or ${params.tokenOut} on chain ${params.chainId}`);
  }

  // Build the quote request
  // Using POST /quote with CoW Swap API
  const quoteRequest = {
    sellToken: params.tokenIn,
    buyToken: params.tokenOut,
    sellAmountAfterFee: params.amountIn.toString(),
    from: params.userAddress,
    receiver: params.userAddress,
    validTo: Math.floor(Date.now() / 1000) + 60 * 30, // 30 minutes from now
    appData: "0x0000000000000000000000000000000000000000000000000000000000000000",
    feeAmount: "0",
    kind: "sell",
    partiallyFillable: false,
    sellTokenBalance: "erc20",
    buyTokenBalance: "erc20",
  };

  try {
    const response = await fetch(`${apiBase}/quote`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(quoteRequest),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`CoW Swap quote failed: ${response.status} ${errorText}`);
    }

    const data = await response.json() as {
      quote: {
        buyAmount: string;
        feeAmount?: string;
        estimate?: { buyAmount: string };
      };
    };

    // Use the estimate.buyAmount if available, otherwise fall back to quote.buyAmount
    const buyAmountStr = data.quote.estimate?.buyAmount || data.quote.buyAmount;
    const estimatedAmountOut = BigInt(buyAmountStr);
    const feeAmount = data.quote.feeAmount ? BigInt(data.quote.feeAmount) : undefined;

    return { estimatedAmountOut, feeAmount };
  } catch (error) {
    // If API call fails (e.g., no liquidity), return 0 estimate
    if (error instanceof Error && error.message.includes("CoW Swap quote failed")) {
      console.warn("CoW Swap quote failed, returning 0 estimate:", error.message);
      return { estimatedAmountOut: 0n };
    }
    throw error;
  }
}

/**
 * Creates a CoW Swap order to swap tokenIn for tokenOut.
 * The swapped tokens are sent directly to the beneficiary address.
 * Returns the order UID after submission.
 */
export async function createCowSwapOrder(params: CowSwapOrderParams): Promise<CowSwapOrderResult> {
  const { tokenIn, tokenOut, amountIn, userAddress, chainId, beneficiary, deadline } = params;

  if (!chainId) {
    throw new Error("Chain ID is required to create CoW Swap order.");
  }

  const apiBase = COW_API_BASE[chainId];
  if (!apiBase) {
    throw new Error(`CoW Swap is not supported on chain ${chainId}`);
  }

  const tokenInInfo = getTokenInfo(chainId, tokenIn);
  const tokenOutInfo = getTokenInfo(chainId, tokenOut);

  if (!tokenInInfo || !tokenOutInfo) {
    throw new Error(`Cannot find token info for ${tokenIn} or ${tokenOut} on chain ${chainId}`);
  }

  // First, get a quote to determine the minimum amount out (worst-case execution price)
  const quote = await getCowSwapQuote({ tokenIn, tokenOut, amountIn, userAddress, chainId });

  if (quote.estimatedAmountOut === 0n) {
    throw new Error("No CoW Swap liquidity available for this token pair");
  }

  // Apply slippage tolerance (0.5%)
  const slippageBps = 50; // 0.5%
  const minAmountOut = (quote.estimatedAmountOut * BigInt(10000 - slippageBps)) / 10000n;

  // Build the order creation request
  // For CoW Swap, we submit the order via the API which handles signing
  const orderCreation = {
    sellToken: tokenIn,
    buyToken: tokenOut,
    sellAmount: amountIn.toString(),
    buyAmount: minAmountOut.toString(),
    validTo: deadline ? Number(deadline) : Math.floor(Date.now() / 1000) + 60 * 30,
    appData: "0x0000000000000000000000000000000000000000000000000000000000000000",
    feeAmount: "0",
    kind: "sell",
    partiallyFillable: false,
    sellTokenBalance: "erc20",
    buyTokenBalance: "erc20",
    signingScheme: "eip1271",
    from: userAddress,
    receiver: beneficiary,
    // Partner fee - 0.1% to COWSWAP_PARTNER_FEE_RECIPIENT when output is NOT UUSD
    rewards: COWSWAP_PARTNER_FEE_BPS > 0
      ? [{ beneficiary: COWSWAP_PARTNER_FEE_RECIPIENT, pct: `${(COWSWAP_PARTNER_FEE_BPS / 10000).toFixed(4)}` }]
      : [],
  };

  try {
    const response = await fetch(`${apiBase}/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(orderCreation),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`CoW Swap order creation failed: ${response.status} ${errorText}`);
    }

    const orderUid = await response.text() as string;

    return { orderUid: orderUid.replace(/"/g, "") };
  } catch (error) {
    if (error instanceof Error && error.message.includes("CoW Swap order creation failed")) {
      console.error("CoW Swap order submission failed:", error.message);
      throw error;
    }
    throw error;
  }
}

/**
 * Gets the status of a CoW Swap order.
 */
export async function getCowSwapOrderStatus(chainId: number, orderUid: string): Promise<{
  status: "pending" | "fulfilled" | "cancelled" | "expired" | "unknown";
  txHash?: string;
}> {
  const apiBase = COW_API_BASE[chainId];
  if (!apiBase) {
    throw new Error(`CoW Swap is not supported on chain ${chainId}`);
  }

  try {
    const response = await fetch(`${apiBase}/orders/${orderUid}`, {
      method: "GET",
      headers: { "Content-Type": "application/json" },
    });

    if (!response.ok) {
      if (response.status === 404) {
        return { status: "unknown" };
      }
      throw new Error(`Failed to get order status: ${response.status}`);
    }

    const data = await response.json() as {
      status: string;
      interactions?: { transferUid: string }[];
    };

    let status: "pending" | "fulfilled" | "cancelled" | "expired" | "unknown" = "unknown";
    if (data.status === "fulfilled") {
      status = "fulfilled";
    } else if (data.status === "cancelled") {
      status = "cancelled";
    } else if (data.status === "expired") {
      status = "expired";
    } else if (data.status === "pending") {
      status = "pending";
    }

    return { status };
  } catch (error) {
    console.warn("Failed to get CoW Swap order status:", error);
    return { status: "unknown" };
  }
}
