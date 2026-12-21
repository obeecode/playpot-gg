// The Fight relayer: players sign, we submit and pay the gas. Everything a player does after connecting a wallet goes through here:
// staking (offer, challenge), cancelling, conceding, disputing, and taking winnings out. It never holds player money and cannot
// change what a signature authorizes: the contract checks each signature against the exact terms it is given.
//
// Before anything is sent, the call is simulated against the chain, so a request that would fail costs us nothing, and a wallet
// with no funds or a forged signature never reaches a transaction. Limits stop one address or one network from spending our gas.
import { getAddress, isAddress, type Address, type Hex } from "viem";
import { RateLimiter } from "./aa.ts";

/** One call to the escrow, as the relayer sends it. */
export interface RelayCall {
  functionName: string;
  args: unknown[];
}

/** What the relayer needs from the chain. The real one wraps viem; tests inject a fake. */
export interface RelayChain {
  /** Throws, with the contract's reason, if the call would fail now. */
  simulate(call: RelayCall): Promise<void>;
  /** Sends the call and waits for it to be mined. Returns the transaction and the gas it cost in wei. */
  send(call: RelayCall): Promise<{ tx: Hex; costWei: bigint; matchId?: bigint }>;
  gasPriceWei(): Promise<bigint>;
  claimable(account: Address): Promise<bigint>;
  /** The two players of a match, so the winner of a concession or dispute gets looked after too. */
  matchPlayers(id: bigint): Promise<Address[]>;
}

export interface RelayOptions {
  chain: RelayChain;
  /** The most we will pay per gas, in wei: requests wait out a spike instead. */
  maxGasPriceWei?: bigint;
  /** The most gas money we spend in a rolling day, in wei. */
  dailyBudgetWei?: bigint;
  perAddressPerMinute?: number;
  perIpPerMinute?: number;
  /** How long winnings wait after they appear before we send them to the winner, so a player can choose another destination first. */
  payoutGraceMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}

export interface RelayResult {
  ok: boolean;
  tx?: Hex;
  /** For a start: the id of the match that was created. */
  matchId?: string;
  error?: string;
  status: number; // an HTTP status to answer with
}

type Json = Record<string, unknown>;
const ZERO = "0x0000000000000000000000000000000000000000";

const addr = (v: unknown): Address | undefined => (typeof v === "string" && isAddress(v, { strict: false }) && v.toLowerCase() !== ZERO ? getAddress(v) : undefined);
const uint = (v: unknown, max = 2n ** 256n - 1n): bigint | undefined => {
  if (typeof v !== "string" && typeof v !== "number") return undefined;
  if (typeof v === "string" && !/^\d{1,78}$/.test(v)) return undefined;
  try {
    const n = BigInt(v);
    return n >= 0n && n <= max ? n : undefined;
  } catch {
    return undefined;
  }
};
const sig = (v: unknown): Hex | undefined => (typeof v === "string" && /^0x([0-9a-fA-F]{2}){1,1024}$/.test(v) ? (v as Hex) : undefined);
const auth = (v: unknown) => {
  const o = v as Json | undefined;
  if (!o || typeof o !== "object") return undefined;
  const validAfter = uint(o.validAfter), validBefore = uint(o.validBefore), signature = sig(o.signature);
  return validAfter === undefined || validBefore === undefined || !signature ? undefined : { validAfter, validBefore, signature };
};

/** The wallets a relay request would put money in for (new stakes only). Taking money OUT (cancel, concede, dispute, claim) is never listed. */
export function stakingWallets(body: unknown): Address[] {
  const p = parseRelayRequest(body);
  if ("error" in p) return [];
  const f = p.call.functionName;
  if (f === "createOfferWithAuthorization" || f === "challengeWithAuthorization") return [p.who];
  if (f === "openSession") return [p.who];
  if (f === "startWithAuthorizations" || f === "startWithSessions") {
    const t = p.call.args[0] as { creator: Address; challenger: Address };
    return [t.creator, t.challenger];
  }
  return [];
}

/** Turns a request body into the contract call it asks for, and says whose action it is. Anything malformed is refused here. */
export function parseRelayRequest(body: unknown): { call: RelayCall; who: Address } | { error: string } {
  const b = body as Json | null;
  if (!b || typeof b !== "object") return { error: "send a JSON object" };
  const bad = (what: string) => ({ error: `bad ${what}` });
  switch (b.action) {
    case "offer": {
      const creator = addr(b.creator), stake = uint(b.stake), expiry = uint(b.expiry, 2n ** 64n - 1n), sessionKey = addr(b.sessionKey), a = auth(b.auth);
      if (!creator || stake === undefined || expiry === undefined || !sessionKey || !a) return bad("offer");
      return { who: creator, call: { functionName: "createOfferWithAuthorization", args: [creator, stake, expiry, sessionKey, a] } };
    }
    case "challenge": {
      const id = uint(b.id), challenger = addr(b.challenger), sessionKey = addr(b.sessionKey), a = auth(b.auth);
      if (id === undefined || !challenger || !sessionKey || !a) return bad("challenge");
      return { who: challenger, call: { functionName: "challengeWithAuthorization", args: [id, challenger, sessionKey, a] } };
    }
    case "start": {
      const t = b.terms as Json | undefined;
      if (!t || typeof t !== "object") return bad("start");
      const creator = addr(t.creator), challenger = addr(t.challenger), creatorKey = addr(t.creatorKey), challengerKey = addr(t.challengerKey);
      const stake = uint(t.stake), validBefore = uint(t.validBefore, 2n ** 64n - 1n);
      const salt = typeof t.salt === "string" && /^0x[0-9a-fA-F]{64}$/.test(t.salt) ? (t.salt as Hex) : undefined;
      // The penalty a player who walks out of the match accepts (basis points of their stake); the contract refuses more than 50%.
      const penaltyBps = t.penaltyBps === undefined ? 0 : typeof t.penaltyBps === "number" && Number.isInteger(t.penaltyBps) && t.penaltyBps >= 0 && t.penaltyBps <= 5000 ? t.penaltyBps : undefined;
      if (penaltyBps === undefined) return bad("start");
      const terms0 = { creator, challenger, creatorKey, challengerKey, stake, validBefore, salt, penaltyBps };
      const ss = b.sessionSigs as Json | undefined;
      if (ss && typeof ss === "object") {
        // both players start with their weekly session keys instead of a payment signature each
        const cs = sig(ss.creator), chs = sig(ss.challenger);
        if (!creator || !challenger || !creatorKey || !challengerKey || stake === undefined || validBefore === undefined || !salt || !cs || !chs) return bad("start");
        return { who: creator, call: { functionName: "startWithSessions", args: [terms0, cs, chs] } };
      }
      const ca = auth(b.creatorAuth), cha = auth(b.challengerAuth);
      if (!creator || !challenger || !creatorKey || !challengerKey || stake === undefined || validBefore === undefined || !salt || !ca || !cha) return bad("start");
      const terms = terms0;
      return { who: creator, call: { functionName: "startWithAuthorizations", args: [terms, ca, cha] } };
    }
    case "openSession": {
      const owner = addr(b.owner), key = addr(b.key), dailyCap = uint(b.dailyCap), expiry = uint(b.expiry, 2n ** 64n - 1n), permitValue = uint(b.permitValue), permitSig = sig(b.permitSig);
      if (!owner || !key || dailyCap === undefined || expiry === undefined || permitValue === undefined || !permitSig) return bad("session");
      return { who: owner, call: { functionName: "openSession", args: [owner, key, dailyCap, expiry, permitValue, permitSig] } };
    }
    case "endSession": {
      const owner = addr(b.owner), signature = sig(b.signature);
      if (!owner || !signature) return bad("end session");
      return { who: owner, call: { functionName: "endSession", args: [owner, signature] } };
    }
    case "cancel": {
      const id = uint(b.id), deadline = uint(b.deadline), signature = sig(b.signature), who = addr(b.creator);
      if (id === undefined || deadline === undefined || !signature || !who) return bad("cancel");
      return { who, call: { functionName: "cancelOfferWithSignature", args: [id, deadline, signature] } };
    }
    case "concede": {
      const id = uint(b.id), player = addr(b.player), deadline = uint(b.deadline), signature = sig(b.signature);
      if (id === undefined || !player || deadline === undefined || !signature) return bad("concede");
      return { who: player, call: { functionName: "concedeWithSignature", args: [id, player, deadline, signature] } };
    }
    case "dispute": {
      const id = uint(b.id), player = addr(b.player), a = auth(b.auth);
      if (id === undefined || !player || !a) return bad("dispute");
      return { who: player, call: { functionName: "disputeWithAuthorization", args: [id, player, a] } };
    }
    case "claim": {
      const account = addr(b.account), to = addr(b.to), amount = uint(b.amount), deadline = uint(b.deadline), signature = sig(b.signature);
      if (!account || !to || amount === undefined || deadline === undefined || !signature) return bad("claim");
      return { who: account, call: { functionName: "claimWithSignature", args: [account, to, amount, deadline, signature] } };
    }
    default:
      return { error: "unknown action" };
  }
}

/** Runs one thing at a time, in order: the relayer account has one nonce, and two sends at once would collide. */
export class TxQueue {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

const reason = (e: unknown): string => {
  const m = String((e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? e);
  return m.replace(/\s+/g, " ").slice(0, 200);
};

export interface FightRelay {
  submit(body: unknown, ip: string): Promise<RelayResult>;
  /** Remembers an account that may be owed winnings, so the sweeper looks at it. */
  watch(account: Address): void;
  /** Sends winnings to the accounts that have been owed them for longer than the grace period. Returns the accounts paid. */
  sweep(): Promise<Address[]>;
  spentTodayWei(): bigint;
}

export function createFightRelay(o: RelayOptions): FightRelay {
  const now = o.now ?? Date.now;
  const maxGas = o.maxGasPriceWei ?? 5_000_000_000n; // 5 gwei: far above what Base normally charges
  const budget = o.dailyBudgetWei ?? 50_000_000_000_000_000n; // 0.05 ETH a day
  const grace = o.payoutGraceMs ?? 120_000;
  const log = o.log ?? (() => {});
  const byAddress = new RateLimiter(o.perAddressPerMinute ?? 12, 60_000, now);
  const byIp = new RateLimiter(o.perIpPerMinute ?? 40, 60_000, now);
  const spent: Array<{ at: number; wei: bigint }> = [];
  const owedSince = new Map<string, number>(); // accounts we are watching, with when we first saw winnings waiting
  const watched = new Map<string, number>(); // account -> when we last had a reason to look after it
  const queue = new TxQueue();

  const spentTodayWei = () => {
    const cutoff = now() - 86_400_000;
    while (spent.length && spent[0].at < cutoff) spent.shift();
    return spent.reduce((s, x) => s + x.wei, 0n);
  };

  async function guarded(call: RelayCall): Promise<RelayResult> {
    if (spentTodayWei() >= budget) return { ok: false, status: 503, error: "the free-gas budget for today is used up: try again later" };
    try {
      if ((await o.chain.gasPriceWei()) > maxGas) return { ok: false, status: 503, error: "the network is busy: try again in a minute" };
    } catch {
      return { ok: false, status: 503, error: "the chain is not answering: try again" };
    }
    try {
      await o.chain.simulate(call);
    } catch (e) {
      return { ok: false, status: 422, error: reason(e) };
    }
    try {
      const r = await queue.run(() => o.chain.send(call));
      spent.push({ at: now(), wei: r.costWei });
      return { ok: true, status: 200, tx: r.tx, matchId: r.matchId === undefined ? undefined : r.matchId.toString() };
    } catch (e) {
      return { ok: false, status: 502, error: reason(e) };
    }
  }

  return {
    spentTodayWei,
    watch(account) {
      watched.set(account.toLowerCase(), now());
    },
    async submit(body, ip) {
      const p = parseRelayRequest(body);
      if ("error" in p) return { ok: false, status: 400, error: p.error };
      if (!byIp.allow(ip)) return { ok: false, status: 429, error: "too many requests: slow down" };
      if (!byAddress.allow(p.who.toLowerCase())) return { ok: false, status: 429, error: "too many requests for this wallet: slow down" };
      const r = await guarded(p.call);
      if (r.ok) {
        watched.set(p.who.toLowerCase(), now());
        const id = p.call.args[0];
        if (p.call.functionName === "startWithAuthorizations" || p.call.functionName === "startWithSessions") {
          const t = id as { creator: Address; challenger: Address };
          watched.set(t.challenger.toLowerCase(), now());
        } else if (typeof id === "bigint" && p.call.functionName !== "claimWithSignature") {
          // the other player of this match may be owed money by what just happened (a concession, a dispute)
          void o.chain.matchPlayers(id).then((ps) => ps.forEach((x) => watched.set(x.toLowerCase(), now()))).catch(() => {});
        }
        log(`relay ${p.call.functionName} for ${p.who}: ${r.tx}`);
      } else {
        log(`relay ${p.call.functionName} for ${p.who} refused: ${r.error}`);
      }
      return r;
    },
    async sweep() {
      const paid: Address[] = [];
      for (const [a, touched] of [...watched]) {
        let owed = 0n;
        try {
          owed = await o.chain.claimable(a as Address);
        } catch {
          continue;
        }
        if (owed === 0n) {
          owedSince.delete(a);
          if (now() - touched > 172_800_000) watched.delete(a); // nothing owed and nothing happened for two days: stop checking
          continue;
        }
        const since = owedSince.get(a) ?? now();
        owedSince.set(a, since);
        if (now() - since < grace) continue;
        const r = await guarded({ functionName: "claimFor", args: [getAddress(a)] });
        if (r.ok) {
          owedSince.delete(a);
          paid.push(getAddress(a));
          log(`paid out ${owed} to ${a}: ${r.tx}`);
        }
      }
      return paid;
    },
  };
}
