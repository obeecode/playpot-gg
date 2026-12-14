import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { verifyTypedData, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BOARD_ACCEPT_TYPES, BOARD_OFFER_TYPES, BOARD_WITHDRAW_TYPES, boardDomain, createFightBoard, startNonce, type BoardChain, type StartTerms } from "./fightBoard.ts";
import type { RelayResult } from "./fightRelay.ts";

const ESCROW = "0x00000000000000000000000000000000000000e5" as Address;
const TOKEN = "0x00000000000000000000000000000000000000f6" as Address;
const CFG = {
  chainId: 84532, escrow: ESCROW, token: TOKEN, tokenDomain: { name: "USDC", version: "2" }, minStake: 5_000_000n, maxStake: 100_000_000n,
  tiers: [{ floor: 0n, bps: 700 }], disputeBond: 5_000_000n, challengeWindowSec: 60,
};
const RECEIVE = { ReceiveWithAuthorization: [
  { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
  { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" },
] } as const;

const rnd = (): Hex => `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")}`;
const alice = privateKeyToAccount(generatePrivateKey()), bob = privateKeyToAccount(generatePrivateKey()), eve = privateKeyToAccount(generatePrivateKey());
const keyA = privateKeyToAccount(generatePrivateKey()).address, keyB = privateKeyToAccount(generatePrivateKey()).address;

function setup(over: { balances?: Map<string, bigint>; relay?: (b: unknown) => Promise<RelayResult> } = {}) {
  let t = 1_000_000;
  const balances = over.balances ?? new Map<string, bigint>();
  const chain: BoardChain = {
    config: async () => CFG,
    balance: async (a) => balances.get(a.toLowerCase()) ?? 50_000_000n,
    verify: (address, typed, signature) => verifyTypedData({ address, signature, ...typed } as never),
  };
  const relayed: unknown[] = [];
  const relay = { submit: async (b: unknown) => { relayed.push(b); return over.relay ? over.relay(b) : { ok: true, status: 200, tx: ("0x" + "ab".repeat(32)) as Hex, matchId: "9" }; } };
  const board = createFightBoard({ chain, relay, now: () => t });
  return { board, relayed, advance: (s: number) => (t += s), now: () => t };
}

async function post(s: ReturnType<typeof setup>, stake = 10_000_000n, who = alice) {
  const message = { creator: who.address, stake, expiry: BigInt(s.now() + 3600), sessionKey: keyA, salt: rnd() };
  const signature = await who.signTypedData({ domain: boardDomain(CFG.chainId, ESCROW), types: BOARD_OFFER_TYPES, primaryType: "Offer", message });
  const r = await s.board.offer({ creator: who.address, stake: stake.toString(), expiry: message.expiry.toString(), sessionKey: keyA, salt: message.salt, signature }, "1.1.1.1");
  return { r, id: r.body.id as Hex };
}
async function accept(s: ReturnType<typeof setup>, id: Hex, who = bob) {
  const message = { offerId: id, challenger: who.address, sessionKey: keyB, salt: rnd() };
  const signature = await who.signTypedData({ domain: boardDomain(CFG.chainId, ESCROW), types: BOARD_ACCEPT_TYPES, primaryType: "Accept", message });
  return s.board.accept({ id, challenger: who.address, sessionKey: keyB, salt: message.salt, signature }, "2.2.2.2");
}
async function pay(s: ReturnType<typeof setup>, id: Hex, who: typeof alice, over: Partial<{ stake: bigint; nonce: Hex; validBefore: bigint }> = {}) {
  const v = s.board.get(id) as { terms: { stake: string; validBefore: string; creator: Address; challenger: Address; creatorKey: Address; challengerKey: Address; salt: Hex } };
  const terms: StartTerms = { ...v.terms, stake: BigInt(v.terms.stake), validBefore: BigInt(v.terms.validBefore) };
  const message = { from: who.address, to: ESCROW, value: over.stake ?? terms.stake, validAfter: 0n, validBefore: over.validBefore ?? terms.validBefore, nonce: over.nonce ?? startNonce(ESCROW, terms) };
  const signature = await who.signTypedData({ domain: { name: "USDC", version: "2", chainId: CFG.chainId, verifyingContract: TOKEN }, types: RECEIVE, primaryType: "ReceiveWithAuthorization", message });
  return s.board.start({ id, player: who.address, validAfter: "0", signature }, "3.3.3.3");
}

describe("offer board", () => {
  it("posting and accepting are free: nothing is sent to the chain until both press Start", async () => {
    const s = setup();
    const { r, id } = await post(s);
    assert.equal(r.status, 200);
    assert.equal(((await s.board.list()).offers as unknown[]).length, 1);
    const a = await accept(s, id);
    assert.equal(a.status, 200);
    assert.equal(s.board.get(id)?.status, "accepted");
    assert.equal(((await s.board.list()).offers as unknown[]).length, 0);
    assert.equal(s.relayed.length, 0);
    assert.equal((await pay(s, id, alice)).status, 200);
    assert.equal(s.relayed.length, 0, "one player alone starts nothing");
  });

  it("starts the match with one relayer call once both have signed, and reports the match id", async () => {
    const s = setup();
    const { id } = await post(s);
    await accept(s, id);
    await pay(s, id, alice);
    const r = await pay(s, id, bob);
    assert.equal(s.relayed.length, 1);
    const sent = s.relayed[0] as { action: string; terms: { creator: string; challenger: string; stake: string }; creatorAuth: unknown; challengerAuth: unknown };
    assert.equal(sent.action, "start");
    assert.equal(sent.terms.creator, alice.address);
    assert.equal(sent.terms.challenger, bob.address);
    assert.equal(r.body.status, "started");
    assert.equal(r.body.matchId, "9");
    assert.equal(s.board.get(id)?.matchId, "9");
  });

  it("refuses bad signatures, wrong amounts, tampered terms and strangers", async () => {
    const s = setup();
    const { id } = await post(s);
    // the offer signed by someone else
    const message = { creator: alice.address, stake: 10_000_000n, expiry: BigInt(s.now() + 3600), sessionKey: keyA, salt: rnd() };
    const forged = await eve.signTypedData({ domain: boardDomain(CFG.chainId, ESCROW), types: BOARD_OFFER_TYPES, primaryType: "Offer", message });
    assert.equal((await s.board.offer({ creator: alice.address, stake: "10000000", expiry: message.expiry.toString(), sessionKey: keyA, salt: message.salt, signature: forged }, "9.9.9.9")).status, 422);
    assert.equal((await accept(s, id, alice)).status, 422); // your own offer
    await accept(s, id);
    assert.equal((await pay(s, id, eve)).status, 403);
    assert.equal((await pay(s, id, bob, { stake: 1n })).status, 422); // a smaller payment than agreed
    assert.equal((await pay(s, id, bob, { nonce: rnd() })).status, 422); // not bound to these terms
    assert.equal((await pay(s, id, bob, { validBefore: 5n })).status, 422);
    assert.equal(s.relayed.length, 0);
  });

  it("only one challenger gets an offer", async () => {
    const s = setup();
    const { id } = await post(s);
    assert.equal((await accept(s, id)).status, 200);
    assert.equal((await accept(s, id, eve)).status, 409);
  });

  it("checks the wallet holds the stake when posting and accepting", async () => {
    const balances = new Map<string, bigint>([[alice.address.toLowerCase(), 1n]]);
    const s = setup({ balances });
    assert.equal((await post(s)).r.status, 422);
    balances.set(alice.address.toLowerCase(), 50_000_000n);
    const { id } = await post(s);
    balances.set(bob.address.toLowerCase(), 0n);
    assert.equal((await accept(s, id)).status, 422);
  });

  it("enforces the stake range, offer length and a per-wallet cap", async () => {
    const s = setup();
    assert.equal((await post(s, 1_000_000n)).r.status, 422);
    assert.equal((await post(s, 200_000_000n)).r.status, 422);
    for (let i = 0; i < 3; i++) assert.equal((await post(s)).r.status, 200);
    assert.equal((await post(s)).r.status, 429);
  });

  it("reopens an acceptance nobody started in time, and cancels on withdraw", async () => {
    const s = setup();
    const { id } = await post(s);
    await accept(s, id);
    await pay(s, id, alice);
    s.advance(400);
    const v = s.board.get(id);
    assert.equal(v?.status, "open");
    assert.equal(v?.challenger, undefined);
    assert.equal(v?.creatorReady, false);
    assert.match(String(v?.note), /did not press Start/);
    await accept(s, id);
    const signature = await bob.signTypedData({ domain: boardDomain(CFG.chainId, ESCROW), types: BOARD_WITHDRAW_TYPES, primaryType: "Withdraw", message: { offerId: id, who: bob.address } });
    assert.equal((await s.board.withdraw({ id, who: bob.address, signature }, "4.4.4.4")).status, 200);
    assert.equal(s.board.get(id)?.status, "open"); // the challenger backing out reopens it
    const sig2 = await alice.signTypedData({ domain: boardDomain(CFG.chainId, ESCROW), types: BOARD_WITHDRAW_TYPES, primaryType: "Withdraw", message: { offerId: id, who: alice.address } });
    assert.equal((await s.board.withdraw({ id, who: alice.address, signature: sig2 }, "4.4.4.4")).status, 200);
    assert.equal(s.board.get(id)?.status, "cancelled");
  });

  it("goes back to waiting for new signatures when the payment cannot be taken", async () => {
    const s = setup({ relay: async () => ({ ok: false, status: 422, error: "transfer amount exceeds balance" }) });
    const { id } = await post(s);
    await accept(s, id);
    await pay(s, id, alice);
    const r = await pay(s, id, bob);
    assert.equal(r.body.status, "accepted");
    assert.match(String(r.body.note), /could not be taken/);
    assert.equal(r.body.creatorReady, false);
  });
});
