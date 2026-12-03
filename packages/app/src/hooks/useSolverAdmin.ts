import { useCallback, useEffect, useState } from "react";
import type { Address } from "viem";

import { NATIVE_SYMBOL } from "../config/markets";
import { adminTokens, hasSolverAccess, readSolver, SOLVER_CONTRACTS, type AdminReader, type SolverView } from "../lib/solverAdmin";
import type { EIP1193Provider } from "../wallet/eip6963";
import { readClientFor } from "../wallet/readClient";

export interface SolverAdminState {
  /** One per solver contract on the chain; empty until read (or with no wallet). */
  views: SolverView[];
  /** The connected address holds a role on at least one solver contract. */
  access: boolean;
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

/** The operator page's data (lib/solverAdmin.ts), re-read on connect, chain change and `refresh`. */
export function useSolverAdmin(chainId: number, address: Address | null, provider: EIP1193Provider | null, onChain: boolean): SolverAdminState {
  const [views, setViews] = useState<SolverView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((n) => n + 1), []);

  useEffect(() => {
    const contracts = SOLVER_CONTRACTS[chainId] ?? [];
    const reader = readClientFor(chainId, provider, onChain);
    if (!address || !reader || contracts.length === 0) {
      setViews([]);
      return;
    }
    let live = true;
    setLoading(true);
    const tokens = adminTokens(chainId, NATIVE_SYMBOL[chainId] ?? "ETH");
    Promise.all(contracts.map((c) => readSolver(reader as unknown as AdminReader, c, tokens, address)))
      .then((v) => {
        if (!live) return;
        setViews(v);
        setError(null);
      })
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message.split("\n")[0]! : String(e)))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [chainId, address, provider, onChain, tick]);

  return { views, access: hasSolverAccess(views), loading, error, refresh };
}
