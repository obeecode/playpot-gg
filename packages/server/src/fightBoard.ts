// The Fight offer board. Posting an offer, accepting one and browsing cost nothing and lock nothing: they are signed intents that
// the server holds. Money moves only when BOTH players press Start: each signs a USDC payment authorization bound to the exact terms
// (see FightEscrow.startNonce), and one relayer transaction takes both stakes and starts the match, so nobody is ever locked in alone.
// If a player never presses Start, the authorization they might have signed simply expires and the offer reopens.
import { encodeAbiParameters, getAddress, hashTypedData, isAddress, keccak256, toBytes, concat, type Address, type Hex } from "viem";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { RateLimiter } from "./aa.ts";
import type { LobbyConfig } from "./fightLobby.ts";
import type { RelayResult } from "./fightRelay.ts";

export type BoardStatus = "open" | "accepted" | "started" | "cancelled" | "expired";

interface Stored {
  id: Hex;
  creator: Address;
  stake: string;
  expiry: number;
  sessionKey: Address;
  salt: Hex;
  sig: Hex;
  status: BoardStatus;
  createdAt: number;
  challenger?: Address;
  challengerKey?: Address;
  acceptSalt?: Hex;
  acceptSig?: Hex;
  acceptedAt?: number;
  validBefore?: number;
  creatorAuth?: Auth;
  challengerAuth?: Auth;
  matchId?: string;
  tx?: Hex;
  note?: string; // why the last attempt went back to open
  starting?: boolean;
}
interface Auth { validAfter: string; validBefore: string; signature: Hex }

/** What the board needs from the chain. The real one wraps viem; tests inject a fake. */
export interface BoardChain {
  config(): Promise<LobbyConfig>;
  balance(a: Address): Promise<bigint>;
  /** Checks a typed-data signature, including contract wallets (ERC-1271). */
  verify(address: Address, typed: { domain: Record<string, unknown>; types: Record<string, unknown>; primaryType: string; message: Record<string, unknown> }, signature: Hex): Promise<boolean>;
}

export interface BoardOptions {
  chain: BoardChain;
  relay: { submit(body: unknown, ip: string): Promise<RelayResult> };
  now?: () => number; // seconds
  /** How long both players have to press Start once an offer is accepted. */
  startWindowSec?: number;
  maxOffersPerCreator?: number;
  maxOffers?: number;
  file?: string; // persisted here, so a restart does not forget the board
  log?: (line: string) => void;
}

type Res = { status: number; body: Record<string, unknown> };
const fail = (status: number, error: string): Res => ({ status, body: { error } });
const ok = (body: Record<string, unknown> = {}): Res => ({ status: 200, body: { ok: true, ...body } });

export const BOARD_OFFER_TYPES = {
  Offer: [
    { name: "creator", type: "address" },
    { name: "stake", type: "uint256" },
    { name: "expiry", type: "uint64" },
    { name: "sessionKey", type: "address" },
    { name: "salt", type: "bytes32" },
  ],
} as const;
export const BOARD_ACCEPT_TYPES = {
  Accept: [
    { name: "offerId", type: "bytes32" },
    { name: "challenger", type: "address" },
    { name: "sessionKey", type: "address" },
    { name: "salt", type: "bytes32" },
  ],
} as const;
export const BOARD_WITHDRAW_TYPES = {
  Withdraw: [
    { name: "offerId", type: "bytes32" },
    { name: "who", type: "address" },
  ],
} as const;
/** One wallet signature that lets a browser key post, accept and withdraw for a while. It can never move money: Start still needs the wallet. */
export const BOARD_SESSION_TYPES = {
  BoardSession: [
    { name: "owner", type: "address" },
    { name: "key", type: "address" },
    { name: "expiry", type: "uint64" },
  ],
} as const;
export const MAX_SESSION_SEC = 25 * 3600;
export const boardDomain = (chainId: number, escrow: Address) => ({ name: "PlayPot Fight Board", version: "1", chainId, verifyingContract: escrow });

export const START_INTENT_TYPEHASH = keccak256(
  toBytes("PlayPotFightStart(address escrow,address creator,address challenger,uint256 stake,address creatorKey,address challengerKey,uint64 validBefore,bytes32 salt)"),
);
export interface StartTerms { creator: Address; challenger: Address; creatorKey: Address; challengerKey: Address; stake: bigint; validBefore: bigint; salt: Hex }
/** The nonce both USDC authorizations must carry: the same value FightEscrow.startNonce computes. */
export const startNonce = (escrow: Address, t: StartTerms): Hex =>
  keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "address" }, { type: "address" }, { type: "uint64" }, { type: "bytes32" }],
      [START_INTENT_TYPEHASH, escrow, t.creator, t.challenger, t.stake, t.creatorKey, t.challengerKey, t.validBefore, t.salt],
    ),
  );

const RECEIVE_TYPES = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

const addr = (v: unknown): Address | undefined => (typeof v === "string" && isAddress(v, { strict: false }) && !/^0x0+$/.test(v) ? getAddress(v) : undefined);
const hex = (v: unknown, bytes?: number): Hex | undefined => (typeof v === "string" && new RegExp(`^0x([0-9a-fA-F]{2})${bytes ? `{${bytes}}` : "{1,1024}"}$`).test(v) ? (v as Hex) : undefined);
const num = (v: unknown): bigint | undefined => {
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === "string" && /^\d{1,30}$/.test(v)) return BigInt(v);
  return undefined;
};

export interface FightBoard {
  /** Posts an offer: free, nothing locked. */
  offer(body: unknown, ip: string): Promise<Res>;
  /** Accepts an open offer: free, nothing locked. Both players now have a short time to press Start. */
  accept(body: unknown, ip: string): Promise<Res>;
  /** A player's signed USDC payment for the agreed terms. When both are in, the match starts in one transaction. */
  start(body: unknown, ip: string): Promise<Res>;
  /** The creator withdraws the offer, or the challenger backs out of an acceptance. */
  withdraw(body: unknown, ip: string): Promise<Res>;
  list(): Promise<Record<string, unknown>>;
  get(id: string): Record<string, unknown> | undefined;
  /** Everything live that involves this address, as creator or challenger. */
  mine(addr: string): Record<string, unknown>[];
  /** Matches this address has played or is playing (newest first), for the My Matches page and the reconnect prompt. */
  matches(addr: string, limit?: number): Record<string, unknown>[];
  /** Expires old offers and reopens acceptances nobody started. Called on reads, and from a timer. */
  tick(): void;
}

export function createFightBoard(o: BoardOptions): FightBoard {
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const startWindow = o.startWindowSec ?? 150;
  const perCreator = o.maxOffersPerCreator ?? 3;
  const maxOffers = o.maxOffers ?? 500;
  const log = o.log ?? (() => {});
  const byIp = new RateLimiter(30, 60_000);
  const byAddr = new RateLimiter(20, 60_000);
  const offers = new Map<string, Stored>();

  if (o.file && existsSync(o.file)) {
    try {
      for (const s of JSON.parse(readFileSync(o.file, "utf8")) as Stored[]) offers.set(s.id, { ...s, starting: false });
    } catch {
      log("board file unreadable: starting empty");
    }
  }
  const save = () => {
    if (!o.file) return;
    try {
      mkdirSync(dirname(o.file), { recursive: true });
      // live offers stay; finished matches stay as each player's history (the newest 2000); dead offers go after an hour
      const finished = [...offers.values()].filter((s) => s.status === "started").sort((a, b) => (b.acceptedAt ?? b.createdAt) - (a.acceptedAt ?? a.createdAt)).slice(0, 2000);
      const keepStarted = new Set(finished.map((s) => s.id));
      const keep = [...offers.values()].filter((s) => s.status === "open" || s.status === "accepted" || keepStarted.has(s.id) || (s.status !== "started" && now() - (s.acceptedAt ?? s.createdAt) < 3600));
      writeFileSync(o.file + ".tmp", JSON.stringify(keep));
      renameSync(o.file + ".tmp", o.file);
    } catch (e) {
      log(`board save failed: ${(e as Error).message}`);
    }
  };

  const reopen = (s: Stored, note: string) => {
    s.status = "open";
    for (const k of ["challenger", "challengerKey", "acceptSalt", "acceptSig", "acceptedAt", "validBefore", "creatorAuth", "challengerAuth"] as const) delete s[k];
    s.note = note;
  };

  const tick = () => {
    const t = now();
    let changed = false;
    for (const s of offers.values()) {
      if (s.starting) continue;
      if (s.status === "accepted" && s.validBefore !== undefined && t > s.validBefore) {
        reopen(s, "the other player did not press Start in time");
        changed = true;
      }
      if ((s.status === "open" && t > s.expiry) || (s.status === "open" && t - s.createdAt > 172_800)) {
        s.status = "expired";
        changed = true;
      }
    }
    if (changed) save();
  };

  const view = (s: Stored): Record<string, unknown> => {
    const terms = s.status === "accepted" || s.status === "started" ? termsOf(s) : undefined;
    return {
      id: s.id,
      status: s.status,
      creator: s.creator,
      stake: s.stake,
      expiry: s.expiry,
      sessionKey: s.sessionKey,
      salt: s.salt,
      challenger: s.challenger,
      challengerKey: s.challengerKey,
      startBy: s.validBefore,
      terms: terms && { ...terms, stake: terms.stake.toString(), validBefore: terms.validBefore.toString() },
      creatorReady: !!s.creatorAuth,
      challengerReady: !!s.challengerAuth,
      matchId: s.matchId,
      tx: s.tx,
      note: s.note,
    };
  };
  const termsOf = (s: Stored): StartTerms | undefined =>
    s.challenger && s.challengerKey && s.validBefore !== undefined && s.acceptSalt
      ? { creator: s.creator, challenger: s.challenger, creatorKey: s.sessionKey, challengerKey: s.challengerKey, stake: BigInt(s.stake), validBefore: BigInt(s.validBefore), salt: keccak256(concat([s.id, s.acceptSalt])) }
      : undefined;

  const throttle = (ip: string, a?: Address): Res | undefined => {
    if (!byIp.allow(ip)) return fail(429, "too many requests: slow down");
    if (a && !byAddr.allow(a.toLowerCase())) return fail(429, "too many requests for this wallet: slow down");
    return undefined;
  };

  const busy = (a: Address) => {
    let n = 0;
    for (const s of offers.values()) if ((s.status === "open" || s.status === "accepted") && (s.creator === a || s.challenger === a)) n++;
    return n;
  };

  // wallet-signed session authorizations already checked (a contract wallet costs a chain call each time), by hash, with their expiry
  const sessions = new Map<string, number>();
  type Typed = { domain: Record<string, unknown>; types: Record<string, unknown>; primaryType: string; message: Record<string, unknown> };
  /** Checks that `actor` signed `typed`: with their own wallet, or with a browser key their wallet authorized. Returns the refusal, or undefined when fine. */
  const authorize = async (actor: Address, typed: Typed, sig: Hex, rawSession: unknown, cfg: LobbyConfig): Promise<Res | undefined> => {
    try {
      if (rawSession === undefined || rawSession === null) return (await o.chain.verify(actor, typed, sig)) ? undefined : fail(422, "that signature does not match");
      const r = rawSession as Record<string, unknown>;
      const owner = addr(r.owner), key = addr(r.key), expiry = num(r.expiry), auth = hex(r.signature);
      if (!owner || !key || expiry === undefined || !auth) return fail(400, "bad session");
      if (owner !== actor) return fail(422, "this session belongs to another wallet");
      const t = now();
      if (expiry <= BigInt(t)) return fail(401, "session: your sign-in has expired");
      if (expiry > BigInt(t + MAX_SESSION_SEC)) return fail(422, "that session lasts too long");
      const msg = { owner, key, expiry };
      const sessionTyped = { domain: boardDomain(cfg.chainId, cfg.escrow), types: BOARD_SESSION_TYPES, primaryType: "BoardSession", message: msg };
      const h = hashTypedData(sessionTyped as never) + auth;
      if (!sessions.has(h)) {
        if (!(await o.chain.verify(owner, sessionTyped, auth))) return fail(401, "session: that sign-in was not signed by your wallet");
        if (sessions.size > 5000) for (const [k, e] of sessions) if (e < t) sessions.delete(k);
        sessions.set(h, Number(expiry));
      }
      return (await o.chain.verify(key, typed, sig)) ? undefined : fail(422, "that signature does not match");
    } catch {
      return fail(502, "the chain did not answer: try again");
    }
  };

  return {
    tick,
    async offer(body, ip) {
      const b = body as Record<string, unknown> | null;
      if (!b || typeof b !== "object") return fail(400, "send a JSON object");
      const creator = addr(b.creator), sessionKey = addr(b.sessionKey), stake = num(b.stake), expiry = num(b.expiry), salt = hex(b.salt, 32), sig = hex(b.signature);
      if (!creator || !sessionKey || stake === undefined || expiry === undefined || !salt || !sig) return fail(400, "bad offer");
      const slow = throttle(ip, creator);
      if (slow) return slow;
      tick();
      const cfg = await o.chain.config();
      if (stake < cfg.minStake || stake > cfg.maxStake) return fail(422, "that stake is outside the allowed range");
      const t = now();
      if (expiry < BigInt(t + 120) || expiry > BigInt(t + 86_400 + 60)) return fail(422, "an offer must last between 2 minutes and 24 hours");
      if (offers.size >= maxOffers) return fail(503, "the board is full: try again soon");
      if (busy(creator) >= perCreator) return fail(429, `you already have ${perCreator} live offers: withdraw one first`);
      const message = { creator, stake, expiry, sessionKey, salt };
      const id = hashTypedData({ domain: boardDomain(cfg.chainId, cfg.escrow), types: BOARD_OFFER_TYPES, primaryType: "Offer", message });
      if (offers.has(id)) return fail(409, "that offer is already posted");
      const bad = await authorize(creator, { domain: boardDomain(cfg.chainId, cfg.escrow), types: BOARD_OFFER_TYPES, primaryType: "Offer", message }, sig, b.session, cfg);
      if (bad) return bad;
      try {
        if ((await o.chain.balance(creator)) < stake) return fail(422, "your wallet does not hold enough USDC for this stake");
      } catch {
        return fail(502, "the chain did not answer: try again");
      }
      offers.set(id, { id, creator, stake: stake.toString(), expiry: Number(expiry), sessionKey, salt, sig, status: "open", createdAt: t });
      save();
      log(`board: offer ${id} by ${creator}`);
      return ok({ id });
    },

    async accept(body, ip) {
      const b = body as Record<string, unknown> | null;
      if (!b || typeof b !== "object") return fail(400, "send a JSON object");
      const offerId = hex(b.id, 32), challenger = addr(b.challenger), sessionKey = addr(b.sessionKey), salt = hex(b.salt, 32), sig = hex(b.signature);
      if (!offerId || !challenger || !sessionKey || !salt || !sig) return fail(400, "bad accept");
      const slow = throttle(ip, challenger);
      if (slow) return slow;
      tick();
      const s = offers.get(offerId);
      if (!s || s.status !== "open") return fail(409, s?.status === "accepted" ? "someone else just accepted this offer" : "this offer is no longer open");
      if (s.creator === challenger) return fail(422, "you cannot accept your own offer");
      if (sessionKey === s.sessionKey) return fail(422, "bad key");
      if (busy(challenger) >= perCreator) return fail(429, "you have too many live offers and acceptances: finish one first");
      const cfg = await o.chain.config();
      const message = { offerId, challenger, sessionKey, salt };
      const bad = await authorize(challenger, { domain: boardDomain(cfg.chainId, cfg.escrow), types: BOARD_ACCEPT_TYPES, primaryType: "Accept", message }, sig, b.session, cfg);
      if (bad) return bad;
      try {
        if ((await o.chain.balance(challenger)) < BigInt(s.stake)) return fail(422, "your wallet does not hold enough USDC for this stake");
      } catch {
        return fail(502, "the chain did not answer: try again");
      }
      if (s.status !== "open") return fail(409, "someone else just accepted this offer"); // re-check after the awaits
      s.status = "accepted";
      s.challenger = challenger;
      s.challengerKey = sessionKey;
      s.acceptSalt = salt;
      s.acceptSig = sig;
      s.acceptedAt = now();
      s.validBefore = now() + startWindow;
      delete s.note;
      save();
      log(`board: ${challenger} accepted ${offerId}`);
      return ok(view(s));
    },

    async start(body, ip) {
      const b = body as Record<string, unknown> | null;
      if (!b || typeof b !== "object") return fail(400, "send a JSON object");
      const offerId = hex(b.id, 32), player = addr(b.player), validAfter = num(b.validAfter), signature = hex(b.signature);
      if (!offerId || !player || validAfter === undefined || !signature) return fail(400, "bad start");
      const slow = throttle(ip, player);
      if (slow) return slow;
      tick();
      const s = offers.get(offerId);
      if (!s) return fail(404, "no such offer");
      if (s.status === "started") return ok(view(s));
      if (s.status !== "accepted") return fail(409, "this offer is not waiting to start");
      const terms = termsOf(s);
      if (!terms) return fail(409, "this offer is not waiting to start");
      const isCreator = player === s.creator, isChallenger = player === s.challenger;
      if (!isCreator && !isChallenger) return fail(403, "you are not a player in this offer");
      if (validAfter !== 0n) return fail(422, "bad authorization");
      const cfg = await o.chain.config();
      const message = { from: player, to: cfg.escrow, value: terms.stake, validAfter, validBefore: terms.validBefore, nonce: startNonce(cfg.escrow, terms) };
      try {
        const good = await o.chain.verify(
          player,
          { domain: { name: cfg.tokenDomain.name, version: cfg.tokenDomain.version, chainId: cfg.chainId, verifyingContract: cfg.token }, types: RECEIVE_TYPES, primaryType: "ReceiveWithAuthorization", message },
          signature,
        );
        if (!good) return fail(422, "that payment signature does not match these terms");
      } catch {
        return fail(502, "the chain did not answer: try again");
      }
      if (s.status !== "accepted") return fail(409, "this offer changed: refresh");
      const auth: Auth = { validAfter: "0", validBefore: terms.validBefore.toString(), signature };
      if (isCreator) s.creatorAuth = auth;
      else s.challengerAuth = auth;
      save();
      if (!(s.creatorAuth && s.challengerAuth)) return ok(view(s));
      if (s.starting) return ok(view(s));
      s.starting = true;
      try {
        const r = await o.relay.submit(
          {
            action: "start",
            terms: { ...terms, stake: terms.stake.toString(), validBefore: terms.validBefore.toString() },
            creatorAuth: s.creatorAuth,
            challengerAuth: s.challengerAuth,
          },
          ip,
        );
        if (r.ok) {
          s.status = "started";
          s.tx = r.tx;
          s.matchId = r.matchId;
          log(`board: ${offerId} started as match ${r.matchId}: ${r.tx}`);
        } else if (r.status === 422) {
          // a payment that cannot be taken (balance spent, authorization used elsewhere): both must sign again
          s.creatorAuth = undefined;
          s.challengerAuth = undefined;
          s.note = `the payment could not be taken: ${r.error}`;
          log(`board: ${offerId} start refused: ${r.error}`);
        } else {
          s.note = `the network was busy: ${r.error}`;
          s.creatorAuth = undefined;
          s.challengerAuth = undefined;
        }
      } finally {
        s.starting = false;
        save();
      }
      return ok(view(s));
    },

    async withdraw(body, ip) {
      const b = body as Record<string, unknown> | null;
      if (!b || typeof b !== "object") return fail(400, "send a JSON object");
      const offerId = hex(b.id, 32), who = addr(b.who), sig = hex(b.signature);
      if (!offerId || !who || !sig) return fail(400, "bad withdraw");
      const slow = throttle(ip, who);
      if (slow) return slow;
      const s = offers.get(offerId);
      if (!s) return fail(404, "no such offer");
      if (s.status === "started") return fail(409, "this match has already started");
      if (s.status !== "open" && s.status !== "accepted") return ok(view(s));
      if (who !== s.creator && who !== s.challenger) return fail(403, "you are not a player in this offer");
      const cfg = await o.chain.config();
      const bad = await authorize(who, { domain: boardDomain(cfg.chainId, cfg.escrow), types: BOARD_WITHDRAW_TYPES, primaryType: "Withdraw", message: { offerId, who } }, sig, b.session, cfg);
      if (bad) return bad;
      if (s.starting) return fail(409, "this match is starting right now");
      if (who === s.creator) s.status = "cancelled";
      else reopen(s, "the challenger backed out");
      save();
      return ok(view(s));
    },

    async list() {
      tick();
      const open = [...offers.values()].filter((s) => s.status === "open").sort((a, b) => b.createdAt - a.createdAt);
      return { now: now(), offers: open.map(view) };
    },
    get(id) {
      tick();
      const s = offers.get(id);
      return s ? view(s) : undefined;
    },
    matches(a, limit = 50) {
      const x = addr(a);
      if (!x) return [];
      return [...offers.values()]
        .filter((s) => s.status === "started" && s.matchId !== undefined && (s.creator === x || s.challenger === x))
        .sort((p, q) => (q.acceptedAt ?? q.createdAt) - (p.acceptedAt ?? p.createdAt))
        .slice(0, Math.max(1, Math.min(limit, 200)))
        .map((s) => ({ matchId: s.matchId, offerId: s.id, role: s.creator === x ? "host" : "guest", opponent: s.creator === x ? s.challenger : s.creator, stake: s.stake, at: s.acceptedAt ?? s.createdAt, tx: s.tx }));
    },
    mine(a) {
      tick();
      const x = addr(a);
      if (!x) return [];
      return [...offers.values()]
        .filter((s) => (s.creator === x || s.challenger === x) && (s.status === "open" || s.status === "accepted" || (s.status === "started" && now() - (s.acceptedAt ?? s.createdAt) < 600)))
        .map(view);
    },
  };
}
