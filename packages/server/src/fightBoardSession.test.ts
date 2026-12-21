import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifyTypedData, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  BOARD_ACCEPT_TYPES, BOARD_OFFER_TYPES, BOARD_WITHDRAW_TYPES, START_SESSION_TYPES, boardDomain, createFightBoard, escrowDomain, type BoardChain, type LiveSession, type StartTerms,
} from "./fightBoard.ts";
import type { RelayResult } from "./fightRelay.ts";

const ESCROW = "0x00000000000000000000000000000000000000e5" as Address;
const TOKEN = "0x00000000000000000000000000000000000000f6" as Address;
const CFG = {
  chainId: 84532, escrow: ESCROW, token: TOKEN, tokenDomain: { name: "USDC", version: "2" }, minStake: 5_000_000n, maxStake: 100_000_000n,
  tiers: [{ floor: 0n, bps: 700 }], disputeBond: 5_000_000n, challengeWindowSec: 60,
};
const rnd = (): Hex => `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")}`;
const acct = () => privateKeyToAccount(generatePrivateKey());
const alice = acct(), bob = acct();
const aliceSess = acct(), bobSess = acct(); // each player's weekly session key (a browser key)
const matchKeyA = acct().address, matchKeyB = acct().address;

function setup(opts: { sessions?: Map<string, LiveSession>; relay?: (b: unknown) => Promise<RelayResult> } = {}) {
  let t = 1_000_000;
  const sessions = opts.sessions ?? new Map<string, LiveSession>();
  const chain: BoardChain = {
    config: async () => CFG,
    balance: async () => 500_000_000n,
    session: async (owner) => sessions.get(owner.toLowerCase()) ?? null,
    verify: (address, typed, signature) => verifyTypedData({ address, signature, ...typed } as never),
  };
  const relayed: Record<string, unknown>[] = [];
  const relay = { submit: async (b: unknown) => { relayed.push(b as Record<string, unknown>); return opts.relay ? opts.relay(b) : { ok: true, status: 200, tx: ("0x" + "cd".repeat(32)) as Hex, matchId: "12" }; } };
  const board = createFightBoard({ chain, relay, now: () => t });
  return { board, relayed, sessions, now: () => t, advance: (n: number) => (t += n) };
}
const live = (key: Address, over: Partial<LiveSession> = {}): LiveSession => ({ key, dailyCap: 200_000_000n, expiry: 1_000_000 + 7 * 86_400, spentToday: 0n, ...over });
const both = (s: ReturnType<typeof setup>) => {
  s.sessions.set(alice.address.toLowerCase(), live(aliceSess.address));
  s.sessions.set(bob.address.toLowerCase(), live(bobSess.address));
};

/** Posts and accepts with the weekly session keys: no wallet signs anything. */
async function postAndAccept(s: ReturnType<typeof setup>, stake = 10_000_000n) {
  const message = { creator: alice.address, stake, expiry: BigInt(s.now() + 3600), sessionKey: matchKeyA, salt: rnd(), penaltyBps: 0 };
  const signature = await aliceSess.signTypedData({ domain: boardDomain(CFG.chainId, ESCROW), types: BOARD_OFFER_TYPES, primaryType: "Offer", message });
  const posted = await s.board.offer({ creator: alice.address, stake: stake.toString(), expiry: message.expiry.toString(), sessionKey: matchKeyA, salt: message.salt, signature }, "1.1.1.1");
  const id = posted.body.id as Hex;
  const am = { offerId: id, challenger: bob.address, sessionKey: matchKeyB, salt: rnd() };
  const asig = await bobSess.signTypedData({ domain: boardDomain(CFG.chainId, ESCROW), types: BOARD_ACCEPT_TYPES, primaryType: "Accept", message: am });
  const accepted = await s.board.accept({ id, challenger: bob.address, sessionKey: matchKeyB, salt: am.salt, signature: asig }, "2.2.2.2");
  return { posted, accepted, id };
}
async function startSig(s: ReturnType<typeof setup>, id: Hex, key: typeof aliceSess, over: Partial<{ stake: bigint }> = {}) {
  const v = s.board.get(id) as { terms: { stake: string; validBefore: string; creator: Address; challenger: Address; creatorKey: Address; challengerKey: Address; salt: Hex } };
  const terms: StartTerms = { ...v.terms, stake: over.stake ?? BigInt(v.terms.stake), validBefore: BigInt(v.terms.validBefore), penaltyBps: Number((v.terms as { penaltyBps?: number }).penaltyBps ?? 0) };
  return key.signTypedData({ domain: escrowDomain(CFG.chainId, ESCROW), types: START_SESSION_TYPES, primaryType: "PlayPotFightStartBySession", message: { escrow: ESCROW, ...terms } });
}

describe("weekly play session on the board", () => {
  it("posts, accepts and starts with session keys only, and hands the chain both start signatures", async () => {
    const s = setup();
    both(s);
    const { posted, accepted, id } = await postAndAccept(s);
    assert.equal(posted.status, 200);
    assert.equal(accepted.status, 200);
    assert.equal(s.board.get(id)?.mode, "session");
    const r1 = await s.board.start({ id, player: alice.address, sessionSig: await startSig(s, id, aliceSess) }, "3.3.3.3");
    assert.equal(r1.status, 200);
    assert.equal(s.relayed.length, 0, "one player alone starts nothing");
    const r2 = await s.board.start({ id, player: bob.address, sessionSig: await startSig(s, id, bobSess) }, "4.4.4.4");
    assert.equal(r2.body.status, "started");
    assert.equal(r2.body.matchId, "12");
    assert.equal(s.relayed.length, 1);
    const sent = s.relayed[0] as { action: string; sessionSigs: { creator: string; challenger: string }; creatorAuth?: unknown };
    assert.equal(sent.action, "start");
    assert.ok(sent.sessionSigs.creator && sent.sessionSigs.challenger);
    assert.equal(sent.creatorAuth, undefined);
  });

  it("no weekly session, no play: posting, accepting and starting all ask for one", async () => {
    const s = setup();
    // posting without a session
    const message = { creator: alice.address, stake: 10_000_000n, expiry: BigInt(s.now() + 3600), sessionKey: matchKeyA, salt: rnd(), penaltyBps: 0 };
    const sig = await alice.signTypedData({ domain: boardDomain(CFG.chainId, ESCROW), types: BOARD_OFFER_TYPES, primaryType: "Offer", message });
    const noSession = await s.board.offer({ creator: alice.address, stake: "10000000", expiry: message.expiry.toString(), sessionKey: matchKeyA, salt: message.salt, signature: sig }, "1.1.1.1");
    assert.equal(noSession.status, 403);
    assert.equal(noSession.body.needsSession, true);
    assert.equal(noSession.body.who, alice.address);
    // accepting without one, when the poster has one
    s.sessions.set(alice.address.toLowerCase(), live(aliceSess.address));
    const m2 = { creator: alice.address, stake: 10_000_000n, expiry: BigInt(s.now() + 3600), sessionKey: matchKeyA, salt: rnd(), penaltyBps: 0 };
    const sig2 = await aliceSess.signTypedData({ domain: boardDomain(CFG.chainId, ESCROW), types: BOARD_OFFER_TYPES, primaryType: "Offer", message: m2 });
    const posted = await s.board.offer({ creator: alice.address, stake: "10000000", expiry: m2.expiry.toString(), sessionKey: matchKeyA, salt: m2.salt, signature: sig2 }, "1.1.1.1");
    assert.equal(posted.status, 200);
    const id = posted.body.id as Hex;
    const am = { offerId: id, challenger: bob.address, sessionKey: matchKeyB, salt: rnd() };
    const asig = await bob.signTypedData({ domain: boardDomain(CFG.chainId, ESCROW), types: BOARD_ACCEPT_TYPES, primaryType: "Accept", message: am });
    const refused = await s.board.accept({ id, challenger: bob.address, sessionKey: matchKeyB, salt: am.salt, signature: asig }, "2.2.2.2");
    assert.equal(refused.status, 403);
    assert.equal(refused.body.needsSession, true);
    assert.equal(refused.body.who, bob.address);
    assert.equal(s.board.get(id)?.status, "open", "the offer stays open for someone who has a session");
    // the old wallet-signature start is not accepted any more
    const r = await s.board.start({ id, player: alice.address, validAfter: "0", signature: sig }, "3.3.3.3");
    assert.notEqual(r.status, 200);
  });

  it("will not accept an offer whose poster's session has since ended", async () => {
    const s = setup();
    both(s);
    const m2 = { creator: alice.address, stake: 10_000_000n, expiry: BigInt(s.now() + 3600), sessionKey: matchKeyA, salt: rnd(), penaltyBps: 0 };
    const sig2 = await aliceSess.signTypedData({ domain: boardDomain(CFG.chainId, ESCROW), types: BOARD_OFFER_TYPES, primaryType: "Offer", message: m2 });
    const posted = await s.board.offer({ creator: alice.address, stake: "10000000", expiry: m2.expiry.toString(), sessionKey: matchKeyA, salt: m2.salt, signature: sig2 }, "1.1.1.1");
    const id = posted.body.id as Hex;
    s.advance(30);
    s.sessions.delete(alice.address.toLowerCase());
    const am = { offerId: id, challenger: bob.address, sessionKey: matchKeyB, salt: rnd() };
    const asig = await bobSess.signTypedData({ domain: boardDomain(CFG.chainId, ESCROW), types: BOARD_ACCEPT_TYPES, primaryType: "Accept", message: am });
    const r = await s.board.accept({ id, challenger: bob.address, sessionKey: matchKeyB, salt: am.salt, signature: asig }, "2.2.2.2");
    assert.equal(r.status, 409);
    assert.notEqual(r.body.needsSession, true, "the challenger cannot fix the poster's session");
  });

  it("refuses a start signed by the wrong key, or for other terms", async () => {
    const s = setup();
    both(s);
    const { id } = await postAndAccept(s);
    const stranger = acct();
    assert.equal((await s.board.start({ id, player: alice.address, sessionSig: await startSig(s, id, stranger as never) }, "3.3.3.3")).status, 422);
    assert.equal((await s.board.start({ id, player: alice.address, sessionSig: await startSig(s, id, aliceSess, { stake: 5_000_000n }) }, "3.3.3.3")).status, 422);
    assert.equal((await s.board.start({ id, player: alice.address, sessionSig: await startSig(s, id, bobSess) }, "3.3.3.3")).status, 422, "the other player's key");
    assert.equal(s.relayed.length, 0);
  });

  it("will not start a match that would pass a player's daily limit", async () => {
    const s = setup();
    both(s);
    const { id } = await postAndAccept(s, 100_000_000n);
    s.advance(30); // past the board's short memory of each session
    s.sessions.set(alice.address.toLowerCase(), live(aliceSess.address, { spentToday: 150_000_000n })); // $50 left today
    const r = await s.board.start({ id, player: alice.address, sessionSig: await startSig(s, id, aliceSess) }, "3.3.3.3");
    assert.equal(r.status, 409);
    assert.equal(s.relayed.length, 0);
    assert.equal(s.board.get(id)?.status, "accepted");
  });

  it("an expired session signs nothing: the board asks for the wallet", async () => {
    const s = setup();
    s.sessions.set(alice.address.toLowerCase(), live(aliceSess.address, { expiry: 1_000_000 + 5 }));
    const message = { creator: alice.address, stake: 10_000_000n, expiry: BigInt(s.now() + 3600), sessionKey: matchKeyA, salt: rnd(), penaltyBps: 0 };
    const sig = await aliceSess.signTypedData({ domain: boardDomain(CFG.chainId, ESCROW), types: BOARD_OFFER_TYPES, primaryType: "Offer", message });
    const r = await s.board.offer({ creator: alice.address, stake: "10000000", expiry: message.expiry.toString(), sessionKey: matchKeyA, salt: message.salt, signature: sig }, "1.1.1.1");
    assert.equal(r.status, 403, "once the session has run out the board asks for a new one");
    assert.equal(r.body.needsSession, true);
  });

  it("starts again after the chain refuses, without keeping the old signatures", async () => {
    let first = true;
    const s = setup({ relay: async () => (first ? ((first = false), { ok: false, status: 422, error: "pull failed" }) : { ok: true, status: 200, tx: ("0x" + "cd".repeat(32)) as Hex, matchId: "3" }) });
    both(s);
    const { id } = await postAndAccept(s);
    await s.board.start({ id, player: alice.address, sessionSig: await startSig(s, id, aliceSess) }, "3.3.3.3");
    const failed = await s.board.start({ id, player: bob.address, sessionSig: await startSig(s, id, bobSess) }, "4.4.4.4");
    assert.equal(failed.body.status, "accepted");
    assert.equal(failed.body.creatorReady, false);
    await s.board.start({ id, player: alice.address, sessionSig: await startSig(s, id, aliceSess) }, "3.3.3.3");
    const ok = await s.board.start({ id, player: bob.address, sessionSig: await startSig(s, id, bobSess) }, "4.4.4.4");
    assert.equal(ok.body.status, "started");
  });
  it("a rematch is private to the player it names, short lived, and can be declined", async () => {
    const s = setup(); both(s);
    const carolAcct = acct();
    const message = { creator: alice.address, stake: 10_000_000n, expiry: BigInt(s.now() + 90), sessionKey: matchKeyA, salt: rnd(), penaltyBps: 2500 };
    const signature = await aliceSess.signTypedData({ domain: boardDomain(CFG.chainId, ESCROW), types: BOARD_OFFER_TYPES, primaryType: "Offer", message });
    const body = { creator: alice.address, stake: "10000000", expiry: message.expiry.toString(), sessionKey: matchKeyA, salt: message.salt, penaltyBps: 2500, to: bob.address, signature };
    const posted = await s.board.offer(body, "1.1.1.1");
    assert.equal(posted.status, 200, JSON.stringify(posted.body));
    const id = posted.body.id as Hex;
    assert.equal(((await s.board.list()) as { offers: unknown[] }).offers.length, 0, "not on the public board");
    assert.equal(s.board.mine(bob.address).length, 1, "shown to the player it names");
    assert.equal(s.board.mine(carolAcct.address).length, 0);
    // someone else cannot accept it
    const am = { offerId: id, challenger: carolAcct.address, sessionKey: matchKeyB, salt: rnd() };
    const asig = await carolAcct.signTypedData({ domain: boardDomain(CFG.chainId, ESCROW), types: BOARD_ACCEPT_TYPES, primaryType: "Accept", message: am });
    assert.equal((await s.board.accept({ id, challenger: carolAcct.address, sessionKey: matchKeyB, salt: am.salt, signature: asig }, "5.5.5.5")).status, 403);
    // the named player declines: it is dead and listed nowhere
    const wsig = await bobSess.signTypedData({ domain: boardDomain(CFG.chainId, ESCROW), types: BOARD_WITHDRAW_TYPES, primaryType: "Withdraw", message: { offerId: id, who: bob.address } });
    const declined = await s.board.withdraw({ id, who: bob.address, signature: wsig }, "2.2.2.2");
    assert.equal(declined.status, 200);
    assert.equal(declined.body.status, "cancelled");
    assert.equal(s.board.mine(bob.address).length, 0);
    assert.equal(s.board.mine(alice.address).length, 0);
    // a rematch cannot name yourself
    assert.equal((await s.board.offer({ ...body, to: alice.address }, "1.1.1.1")).status, 400);
  });
});
