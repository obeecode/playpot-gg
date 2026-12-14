// What the Fight lobby page reads: the escrow's limits and rake tiers, the open offers, a player's balances, and one match.
// Read-only and cached briefly, so a busy lobby costs the RPC provider a handful of calls a minute, not one per visitor.
import { getAddress, isAddress, type Address } from "viem";
import type { StakedMatch } from "./fightSettle.ts";

export interface LobbyConfig {
  chainId: number;
  escrow: Address;
  token: Address;
  /** The token's EIP-712 name and version, which players' wallets show and the gasless stake signature is made under. */
  tokenDomain: { name: string; version: string };
  minStake: bigint;
  maxStake: bigint;
  /** Rake by pot size (both stakes together): the tier with the highest floor at or below the pot applies. */
  tiers: Array<{ floor: bigint; bps: number }>;
  disputeBond: bigint;
  challengeWindowSec: number;
}

export interface RawOffer {
  creator: Address;
  sessionKey: Address;
  stake: bigint;
  expiry: bigint;
  open: boolean;
}

/** The chain reads the lobby needs. The real one wraps viem (see createFightChain); tests inject a fake. */
export interface LobbyReader {
  config(): Promise<LobbyConfig>;
  nextId(): Promise<bigint>;
  offers(ids: bigint[]): Promise<Array<RawOffer | undefined>>;
  balance(a: Address): Promise<bigint>;
  claimable(a: Address): Promise<bigint>;
  match(id: bigint): Promise<StakedMatch | undefined>;
}

export interface FightLobby {
  config(): Promise<Record<string, unknown>>;
  offers(): Promise<{ now: number; offers: Array<Record<string, string | number>> }>;
  account(addr: string): Promise<{ tokens: string; claimable: string } | undefined>;
  match(id: string): Promise<Record<string, string | number> | undefined>;
}

export const rakeFor = (tiers: LobbyConfig["tiers"], pot: bigint): number => {
  let bps = tiers[0]?.bps ?? 0;
  for (const t of tiers) if (pot >= t.floor) bps = t.bps;
  return bps;
};

export function createFightLobby(r: LobbyReader, opts: { lookBack?: number; ttlMs?: number; now?: () => number } = {}): FightLobby {
  const lookBack = BigInt(opts.lookBack ?? 200);
  const ttl = opts.ttlMs ?? 4000;
  const now = opts.now ?? Date.now;
  let cfg: { at: number; v: LobbyConfig } | undefined;
  let list: { at: number; v: { now: number; offers: Array<Record<string, string | number>> } } | undefined;
  let inflight: Promise<{ now: number; offers: Array<Record<string, string | number>> }> | undefined;

  const config = async (): Promise<LobbyConfig> => {
    if (cfg && now() - cfg.at < 60_000) return cfg.v;
    const v = await r.config();
    cfg = { at: now(), v };
    return v;
  };

  return {
    async config() {
      const c = await config();
      return {
        chainId: c.chainId,
        escrow: c.escrow,
        token: c.token,
        tokenDomain: c.tokenDomain,
        minStake: String(c.minStake),
        maxStake: String(c.maxStake),
        tiers: c.tiers.map((t) => ({ floor: String(t.floor), bps: t.bps })),
        disputeBond: String(c.disputeBond),
        challengeWindowSec: c.challengeWindowSec,
      };
    },
    async offers() {
      if (list && now() - list.at < ttl) return list.v;
      if (inflight) return inflight; // someone is already reading: wait for their answer
      // many visitors at once share one read
      const run = (async () => {
        const c = await config();
        const next = await r.nextId();
        const ids: bigint[] = [];
        for (let id = next - 1n; id >= 1n && next - id <= lookBack; id--) ids.push(id);
        const rows = ids.length ? await r.offers(ids) : [];
        const t = Math.floor(now() / 1000);
        const offers = ids
          .map((id, i) => ({ id, o: rows[i] }))
          .filter((x): x is { id: bigint; o: RawOffer } => !!x.o && x.o.open && Number(x.o.expiry) > t)
          .map(({ id, o }) => ({
            id: String(id),
            creator: o.creator,
            sessionKey: o.sessionKey,
            stake: String(o.stake),
            expiry: String(o.expiry),
            rakeBps: rakeFor(c.tiers, o.stake * 2n),
          }));
        const v = { now: t, offers };
        list = { at: now(), v };
        return v;
      })();
      inflight = run;
      try {
        return await run;
      } finally {
        if (inflight === run) inflight = undefined;
      }
    },
    async account(addr) {
      if (!isAddress(addr, { strict: false })) return undefined;
      const a = getAddress(addr);
      const [tokens, claimable] = await Promise.all([r.balance(a), r.claimable(a)]);
      return { tokens: String(tokens), claimable: String(claimable) };
    },
    async match(id) {
      if (!/^\d{1,18}$/.test(id)) return undefined;
      const m = await r.match(BigInt(id));
      if (!m) return undefined;
      return { id, p1: m.p1, p2: m.p2, key1: m.key1, key2: m.key2, status: m.status, windowEnd: m.windowEnd, deadline: m.deadline ?? 0, outcome: m.outcome ?? 0, p1Score: m.p1Score ?? 0, p2Score: m.p2Score ?? 0 };
    },
  };
}
