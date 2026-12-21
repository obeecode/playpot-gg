// Settling staked Fight matches: the basic rules for deciding an outcome from a replay, the referee's EIP-712 result signature for
// FightEscrow, and the adapter that reads matches from the chain and submits the result. The rules below are the interim ones;
// the launch rules will replace decideOutcome without touching the rest.
import { hashTypedData, toEventSelector, type Address, type Hex, type LocalAccount } from "viem";
import { fightEscrowAbi } from "@playpot/game";
import { Chain } from "./chain.ts";
import { recoverJoin, type FightReplay } from "./fightLog.ts";
import { TxQueue, type RelayCall, type RelayChain } from "./fightRelay.ts";
import type { LobbyReader, RawOffer } from "./fightLobby.ts";

export const OUTCOME_P1 = 1; // the host (player 1, the offer's creator) wins
export const OUTCOME_P2 = 2; // the guest (player 2, the challenger) wins
export const OUTCOME_VOID = 3; // both stakes back, no rake
export const OUTCOME_P1_DEFAULT = 4; // the host walked out: the stake they lose (if the offer set a penalty) goes to the guest
export const OUTCOME_P2_DEFAULT = 5; // the guest walked out
export type FightOutcome = typeof OUTCOME_P1 | typeof OUTCOME_P2 | typeof OUTCOME_VOID | typeof OUTCOME_P1_DEFAULT | typeof OUTCOME_P2_DEFAULT;

/** A player who leaves a match that has really started forfeits it. Before this much play, a leaver just voids the match. */
export const MIN_PLAYED_FRAMES = 600; // ten seconds of fighting, or a whole round finished

export interface Decision {
  outcome: FightOutcome;
  reason: string;
}

/**
 * The interim rules, applied to what the referee's replay found and to why the record closed ("host left", "guest left"):
 *  1. A finished match whose replay is clean is won by whoever won it.
 *  2. A replay that disagrees with a state hash a client reported is voided: both stakes come back and the details are kept for
 *     review. (Naming the liar automatically comes later, once the replay has been soaked on many matches.)
 *  3. An unfinished match where one player left after real play (at least a round finished or ten seconds of fighting) is a
 *     default by that player: the offer's walk-out penalty applies (none: both refunded; 25%: see FightEscrow._finish).
 *  4. Anything else is voided.
 */
export function decideOutcome(replay: FightReplay & { confirmedFrame?: number }, closedReason: string): Decision {
  const mismatch = replay.desync || replay.stampMismatches > 0;
  if (mismatch) return { outcome: OUTCOME_VOID, reason: "the replay disagreed with a reported state hash: refunded for review" };
  if (replay.finished && replay.winner && replay.stampsChecked > 0) {
    return { outcome: replay.winner === "host" ? OUTCOME_P1 : OUTCOME_P2, reason: "completed" };
  }
  if (/^both left/.test(closedReason)) return { outcome: OUTCOME_VOID, reason: "both players were gone: refunded" };
  const leaver = /^(host|guest) left/.exec(closedReason)?.[1];
  const played = replay.rounds >= 2 || replay.score[0] + replay.score[1] > 0 || (replay.confirmedFrame ?? 0) >= MIN_PLAYED_FRAMES;
  // Walking out of a started match is a default, not a win for the other player: the offer's penalty (none, or 25% of the stake) decides what moves.
  if (leaver && played) return { outcome: leaver === "host" ? OUTCOME_P1_DEFAULT : OUTCOME_P2_DEFAULT, reason: `default: the ${leaver} left an unfinished match` };
  return { outcome: OUTCOME_VOID, reason: leaver ? `the ${leaver} left before the match got going: refunded` : "the match did not finish: refunded" };
}

// ---- the signature the contract checks ----

export const fightDomain = (chainId: number, escrow: Address) => ({ name: "PlayPotFight", version: "1", chainId, verifyingContract: escrow }) as const;

export const FIGHT_RESULT_TYPES = {
  FightResult: [
    { name: "matchId", type: "uint256" },
    { name: "outcome", type: "uint8" },
    { name: "record", type: "bytes32" },
    { name: "p1Score", type: "uint8" },
    { name: "p2Score", type: "uint8" },
  ],
} as const;

export interface FightResultMsg {
  matchId: bigint;
  outcome: FightOutcome;
  record: Hex;
  p1Score: number;
  p2Score: number;
}

export const signFightResult = (a: LocalAccount, domain: ReturnType<typeof fightDomain>, m: FightResultMsg) =>
  a.signTypedData({ domain, types: FIGHT_RESULT_TYPES, primaryType: "FightResult", message: m });

export const fightResultDigest = (domain: ReturnType<typeof fightDomain>, m: FightResultMsg) =>
  hashTypedData({ domain, types: FIGHT_RESULT_TYPES, primaryType: "FightResult", message: m });

// ---- rooms for staked matches ----

/** A staked match's relay room: M plus the match id in seven digits, e.g. match 42 is room M0000042. */
export const roomForMatch = (id: bigint): string => `M${id.toString().padStart(7, "0")}`;
export const matchOfRoom = (room: string): bigint | undefined => (/^M\d{7}$/.test(room) ? BigInt(room.slice(1)) : undefined);

export type StakeStatus = "none" | "active" | "proposed" | "disputed" | "settled";
const STATUSES: StakeStatus[] = ["none", "active", "proposed", "disputed", "settled"];

export interface StakedMatch {
  id: bigint;
  p1: Address;
  p2: Address;
  key1: Address; // the host's per-match key: it signs the host's join to the relay
  key2: Address;
  referee: Address;
  status: StakeStatus;
  windowEnd: number;
  deadline?: number;
  outcome?: number; // 1 host won, 2 guest won, 3 void; 0 while nothing is proposed (or after an abort refund)
  p1Score?: number;
  p2Score?: number;
}

/** What the relay needs from the chain. Tests inject a fake. */
export interface FightStakes {
  match(id: bigint): Promise<StakedMatch | undefined>;
  /** Submits the referee's result for a match; the contract opens its challenge window. */
  settle(args: { matchId: bigint; outcome: FightOutcome; record: Hex; p1Score: number; p2Score: number }): Promise<{ tx: Hex }>;
}

export interface FightChain extends FightStakes {
  /** Finalizes every proposed match whose challenge window has ended. Call it now and then. */
  finalizeDue(): Promise<bigint[]>;
  /** Looks through recent matches for results that were proposed but not yet finalized (after a restart). */
  recover(lookBack?: number): Promise<number>;
  escrow: Address;
  chainId: number;
  /** The same chain, as the gasless relayer uses it. Sends share this chain's queue, so two transactions never race for a nonce. */
  relayChain: RelayChain;
  treasury(): Promise<Address>;
  /** Checks a typed-data signature, contract wallets included (used by the offer board). */
  verifyTyped(address: Address, typed: { domain: Record<string, unknown>; types: Record<string, unknown>; primaryType: string; message: Record<string, unknown> }, signature: Hex): Promise<boolean>;
  /** Read-only chain access for the lobby page (see fightLobby.ts). */
  lobbyReader: LobbyReader;
  /** A player's live weekly play session on the escrow (null when none, or it has run out). */
  sessionOf(owner: Address): Promise<{ key: Address; dailyCap: bigint; expiry: number; spentToday: bigint; pocket: Address; endNonce: bigint } | null>;
  /** The pocket address a player's permit must name for these session rules, and the token nonce the permit must use. */
  pocketFor(owner: Address, key: Address, dailyCap: bigint, expiry: bigint): Promise<{ pocket: Address; permitNonce: bigint; maxSessionSec: number }>;
}

/** Reads matches from, and submits the referee's results to, a deployed FightEscrow. The relayer pays gas. */
export async function createFightChain(opts: { rpcUrl: string; escrow: Address; referee: LocalAccount; relayer?: LocalAccount; now?: () => number; queue?: TxQueue; onPlayers?: (players: Address[]) => void }): Promise<FightChain> {
  const relayer = opts.relayer ?? opts.referee;
  const chain = new Chain(opts.rpcUrl, opts.escrow, relayer, fightEscrowAbi);
  await chain.init();
  const domain = fightDomain(chain.chainId, opts.escrow);
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const queue = opts.queue ?? new TxQueue();
  const pending = new Map<bigint, number>(); // proposed matches by id, with the time their window ends

  const read = async (id: bigint): Promise<StakedMatch | undefined> => {
    const m = (await chain.pub.readContract({ address: opts.escrow, abi: fightEscrowAbi, functionName: "getMatch", args: [id] })) as {
      p1: Address; p2: Address; key1: Address; key2: Address; referee: Address; status: number; windowEnd: bigint; deadline: bigint; outcome: number; p1Score: number; p2Score: number;
    };
    if (m.status === 0) return undefined;
    return { id, p1: m.p1, p2: m.p2, key1: m.key1, key2: m.key2, referee: m.referee, status: STATUSES[m.status] ?? "none", windowEnd: Number(m.windowEnd), deadline: Number(m.deadline), outcome: Number(m.outcome), p1Score: Number(m.p1Score), p2Score: Number(m.p2Score) };
  };

  // A match nobody settled (the players never connected, or the server was down) is refunded in full once its deadline passes.
  let lastAbortScan = 0;
  const abortStale = async () => {
    if (Date.now() - lastAbortScan < 60_000) return;
    lastAbortScan = Date.now();
    try {
      const next = (await chain.pub.readContract({ address: opts.escrow, abi: fightEscrowAbi, functionName: "nextId" })) as bigint;
      const chainNow = Number((await chain.pub.getBlock()).timestamp);
      for (let id = next - 1n; id >= 1n && next - id <= 40n; id--) {
        const m = await read(id);
        if (!m || m.status !== "active" || (m.deadline ?? Infinity) >= chainNow) continue;
        try {
          await queue.run(async () => {
            const h = await chain.wallet.writeContract({ chain: null, account: relayer, address: opts.escrow, abi: fightEscrowAbi, functionName: "abort", args: [id] } as never);
            await chain.pub.waitForTransactionReceipt({ hash: h });
          });
          opts.onPlayers?.([m.p1, m.p2]); // the relayer sends them their refund
        } catch {
          // someone else aborted it first, or the node hiccuped: look again next time
        }
      }
    } catch {
      // the node is unreachable: try again at the next scan
    }
  };

  const relayChain: RelayChain = {
    async simulate(call: RelayCall) {
      await chain.pub.simulateContract({ account: relayer, address: opts.escrow, abi: fightEscrowAbi, functionName: call.functionName, args: call.args } as never);
    },
    async send(call: RelayCall) {
      const h = await chain.wallet.writeContract({ chain: null, account: relayer, address: opts.escrow, abi: fightEscrowAbi, functionName: call.functionName, args: call.args } as never);
      const r = (await chain.pub.waitForTransactionReceipt({ hash: h })) as { status: string; gasUsed: bigint; effectiveGasPrice: bigint; l1Fee?: bigint; logs?: Array<{ address: string; topics: readonly string[] }> };
      if (r.status !== "success") throw new Error("the transaction reverted");
      let matchId: bigint | undefined;
      if (call.functionName === "startWithAuthorizations" || call.functionName === "startWithSessions") {
        const topic = toEventSelector("Challenged(uint256,address,address,address,address,uint256,address)");
        const l = r.logs?.find((x) => x.address.toLowerCase() === opts.escrow.toLowerCase() && x.topics[0] === topic);
        if (l) matchId = BigInt(l.topics[1]);
      }
      return { tx: h, costWei: r.gasUsed * r.effectiveGasPrice + (r.l1Fee ?? 0n), matchId }; // Base receipts also carry the L1 data fee
    },
    gasPriceWei: () => chain.pub.getGasPrice(),
    claimable: async (a: Address) => (await chain.pub.readContract({ address: opts.escrow, abi: fightEscrowAbi, functionName: "claimable", args: [a] })) as bigint,
    matchPlayers: async (id: bigint) => {
      const m = await read(id);
      if (m) return [m.p1, m.p2];
      const o = (await chain.pub.readContract({ address: opts.escrow, abi: fightEscrowAbi, functionName: "offers", args: [id] })) as readonly [Address, ...unknown[]];
      return o[0] ? [o[0]] : [];
    },
  };
  // the relayer's sends and our own settle/finalize sends go through one queue
  const queuedRelay: RelayChain = { ...relayChain, send: (call) => queue.run(() => relayChain.send(call)) };

  const esc = (functionName: string, args: unknown[] = []) => chain.pub.readContract({ address: opts.escrow, abi: fightEscrowAbi, functionName, args } as never);
  const tokenAddr = (await esc("token")) as Address;
  const tokenAbi = [
    { type: "function", name: "name", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
    { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
    { type: "function", name: "version", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
    { type: "function", name: "nonces", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  ] as const;
  const lobbyReader: LobbyReader = {
    async config() {
      const [name, minStake, maxStake, disputeBond, window, tiers] = await Promise.all([
        chain.pub.readContract({ address: tokenAddr, abi: tokenAbi, functionName: "name" }) as Promise<string>,
        esc("minStake") as Promise<bigint>,
        esc("maxStake") as Promise<bigint>,
        esc("disputeBond") as Promise<bigint>,
        esc("challengeWindow") as Promise<bigint>,
        esc("rakeTiers") as Promise<readonly [readonly bigint[], readonly number[]]>,
      ]);
      // Circle's USDC reports version "2"; the test token has no version() and uses "2" too
      const version = await (chain.pub.readContract({ address: tokenAddr, abi: tokenAbi, functionName: "version" }) as Promise<string>).catch(() => "2");
      return {
        chainId: chain.chainId,
        escrow: opts.escrow,
        token: tokenAddr,
        tokenDomain: { name, version },
        minStake,
        maxStake,
        disputeBond,
        challengeWindowSec: Number(window),
        tiers: tiers[0].map((f, i) => ({ floor: f, bps: Number(tiers[1][i]) })),
      };
    },
    nextId: async () => (await esc("nextId")) as bigint,
    async offers(ids) {
      type Row = readonly [Address, Address, bigint, bigint, boolean];
      const toOffer = (r: Row | undefined): RawOffer | undefined => (r ? { creator: r[0], sessionKey: r[1], stake: r[2], expiry: r[3], open: r[4] } : undefined);
      const one = async (id: bigint) => toOffer((await esc("offers", [id]).catch(() => undefined)) as Row | undefined);
      let out: Array<RawOffer | undefined> = [];
      let failed: number[] = ids.map((_, i) => i);
      try {
        // Multicall3 sits at the same address on Base and Base Sepolia; the client here has no chain object to look it up from
        const rows = (await chain.pub.multicall({
          allowFailure: true,
          multicallAddress: "0xcA11bde05977b3631167028862bE2a173976CA11",
          contracts: ids.map((id) => ({ address: opts.escrow, abi: fightEscrowAbi, functionName: "offers", args: [id] })),
        } as never)) as Array<{ status: string; result?: Row }>;
        out = rows.map((x) => (x.status === "success" ? toOffer(x.result) : undefined));
        failed = rows.flatMap((x, i) => (x.status === "success" ? [] : [i]));
      } catch {
        out = ids.map(() => undefined);
      }
      // a chain without Multicall3 (a local test chain), or a row that failed: read those one by one, newest first, a bounded number
      for (const i of failed.slice(0, 60)) out[i] = await one(ids[i]);
      return out;
    },
    balance: async (a) => (await chain.pub.readContract({ address: tokenAddr, abi: tokenAbi, functionName: "balanceOf", args: [a] })) as bigint,
    claimable: async (a) => (await esc("claimable", [a])) as bigint,
    match: read,
  };

  return {
    escrow: opts.escrow,
    chainId: chain.chainId,
    lobbyReader,
    relayChain: queuedRelay,
    async sessionOf(owner) {
      const r = (await esc("sessions", [owner])) as readonly [Address, bigint, bigint, Address];
      const expiry = Number(r[2]);
      if (r[0] === "0x0000000000000000000000000000000000000000" || expiry <= now()) return null;
      const day = BigInt(Math.floor(now() / 86_400));
      const [spentToday, endNonce] = (await Promise.all([esc("spentOnDay", [owner, day]), esc("sessionNonce", [owner])])) as [bigint, bigint];
      return { key: r[0], dailyCap: r[1], expiry, spentToday, pocket: r[3], endNonce };
    },
    async pocketFor(owner, key, dailyCap, expiry) {
      const [pocket, permitNonce, maxSession] = await Promise.all([
        esc("pocketFor", [owner, key, dailyCap, expiry]) as Promise<Address>,
        chain.pub.readContract({ address: tokenAddr, abi: tokenAbi, functionName: "nonces", args: [owner] }) as Promise<bigint>,
        esc("MAX_SESSION") as Promise<bigint>,
      ]);
      return { pocket, permitNonce, maxSessionSec: Number(maxSession) };
    },
    verifyTyped: (address, typed, signature) => chain.pub.verifyTypedData({ address, signature, ...typed } as never) as Promise<boolean>,
    treasury: async () => (await chain.pub.readContract({ address: opts.escrow, abi: fightEscrowAbi, functionName: "treasury" })) as Address,
    match: read,
    async settle({ matchId, outcome, record, p1Score, p2Score }) {
      const m = await read(matchId);
      if (!m || m.status !== "active") throw new Error(`match ${matchId} is not active on the chain`);
      if (m.referee.toLowerCase() !== opts.referee.address.toLowerCase()) throw new Error(`match ${matchId} has a different referee`);
      const sigRef = await signFightResult(opts.referee, domain, { matchId, outcome, record, p1Score, p2Score });
      const tx = await queue.run(async () => {
        const h = await chain.wallet.writeContract({
          chain: null,
          account: relayer,
          address: opts.escrow,
          abi: fightEscrowAbi,
          functionName: "settle",
          args: [matchId, { outcome, record, p1Score, p2Score }, "0x", "0x", sigRef],
        } as never);
        await chain.pub.waitForTransactionReceipt({ hash: h });
        return h;
      });
      const after = await read(matchId);
      if (after?.status === "proposed") pending.set(matchId, after.windowEnd);
      opts.onPlayers?.([m.p1, m.p2]); // the relayer will send them their winnings once the window is over
      return { tx };
    },
    async finalizeDue() {
      const done: bigint[] = [];
      await abortStale();
      if (pending.size === 0) return done;
      // the chain's clock decides when a window has ended; the wall clock is only a fallback for a chain that has been idle
      const chainNow = Number((await chain.pub.getBlock()).timestamp);
      const t = Math.max(chainNow, now());
      for (const [id, end] of [...pending]) {
        if (t < end) continue;
        const m = await read(id);
        if (!m || m.status !== "proposed") {
          pending.delete(id); // settled, disputed or finalized by someone else
          continue;
        }
        try {
          await queue.run(async () => {
            const h = await chain.wallet.writeContract({ chain: null, account: relayer, address: opts.escrow, abi: fightEscrowAbi, functionName: "finalize", args: [id] } as never);
            await chain.pub.waitForTransactionReceipt({ hash: h });
          });
          pending.delete(id);
          done.push(id);
        } catch {
          // too early by the chain's own clock, someone else finalized it first, or the node hiccuped: look again next time
        }
      }
      return done;
    },
    async recover(lookBack = 200) {
      const next = (await chain.pub.readContract({ address: opts.escrow, abi: fightEscrowAbi, functionName: "nextId" })) as bigint;
      let found = 0;
      for (let id = next - 1n; id >= 1n && next - id <= BigInt(lookBack); id--) {
        const m = await read(id);
        if (m?.status === "proposed" && m.referee.toLowerCase() === opts.referee.address.toLowerCase()) {
          pending.set(id, m.windowEnd);
          opts.onPlayers?.([m.p1, m.p2]);
          found++;
        }
      }
      return found;
    },
  };
}

/** Which relay role a join signature belongs to for a staked match: the host's per-match key signs for the host, the guest's for the guest. */
export async function stakedJoinOk(m: StakedMatch, role: "host" | "guest", room: string, sig: Hex): Promise<Address | undefined> {
  if (m.status !== "active") return undefined;
  const who = await recoverJoin(room, role, sig);
  const want = role === "host" ? m.key1 : m.key2;
  return who && who.toLowerCase() === want.toLowerCase() ? who : undefined;
}
