import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getAddress, type Address, type Hex } from "viem";
import { createFightRelay, parseRelayRequest, stakingWallets, TxQueue, type RelayCall, type RelayChain } from "./fightRelay.ts";

const A = getAddress("0x00000000000000000000000000000000000000a1");
const B = getAddress("0x00000000000000000000000000000000000000b2");
const KEY = "0x00000000000000000000000000000000000000c3";
const SIG = "0x" + "ab".repeat(65);
const AUTH = { validAfter: "0", validBefore: "99999999999", signature: SIG };
const OFFER = { action: "offer", creator: A, stake: "100000000", expiry: "1900000000", sessionKey: KEY, auth: AUTH };

function fakeChain(over: Partial<RelayChain> = {}) {
  const sent: RelayCall[] = [];
  const owed = new Map<string, bigint>();
  let order: string[] = [];
  const chain: RelayChain = {
    simulate: async () => {},
    send: async (c) => {
      order.push("start " + c.functionName);
      await new Promise((r) => setTimeout(r, 5));
      order.push("end " + c.functionName);
      sent.push(c);
      return { tx: ("0x" + String(sent.length).padStart(64, "0")) as Hex, costWei: 1_000_000_000_000n };
    },
    gasPriceWei: async () => 10_000_000n,
    claimable: async (a) => owed.get(a.toLowerCase()) ?? 0n,
    matchPlayers: async () => [A, B],
    ...over,
  };
  return { chain, sent, owed, order: () => order };
}

describe("relay requests", () => {
  it("turns each action into the contract call it asks for", () => {
    const p = parseRelayRequest(OFFER);
    assert.ok(!("error" in p));
    if (!("error" in p)) {
      assert.equal(p.call.functionName, "createOfferWithAuthorization");
      assert.equal(p.who, A);
      assert.equal(p.call.args[1], 100000000n);
    }
    for (const [b, fn] of [
      [{ action: "challenge", id: "5", challenger: B, sessionKey: KEY, auth: AUTH }, "challengeWithAuthorization"],
      [{ action: "cancel", id: "5", creator: A, deadline: "1900000000", signature: SIG }, "cancelOfferWithSignature"],
      [{ action: "concede", id: "5", player: A, deadline: "1900000000", signature: SIG }, "concedeWithSignature"],
      [{ action: "dispute", id: "5", player: B, auth: AUTH }, "disputeWithAuthorization"],
      [{ action: "claim", account: A, to: B, amount: "1000", deadline: "1900000000", signature: SIG }, "claimWithSignature"],
    ] as const) {
      const p2 = parseRelayRequest(b);
      assert.ok(!("error" in p2), fn);
      if (!("error" in p2)) assert.equal(p2.call.functionName, fn);
    }
  });
  it("refuses anything malformed before it gets near the chain", () => {
    const bads: unknown[] = [null, "x", {}, { action: "nope" }, { ...OFFER, creator: "0x123" }, { ...OFFER, creator: "0x0000000000000000000000000000000000000000" },
      { ...OFFER, stake: "-1" }, { ...OFFER, stake: "1e9" }, { ...OFFER, stake: 1.5 }, { ...OFFER, expiry: "99999999999999999999999" }, { ...OFFER, auth: undefined },
      { ...OFFER, auth: { ...AUTH, signature: "0xzz" } }, { ...OFFER, auth: { ...AUTH, signature: "0x" } }, { action: "claim", account: A, to: B }];
    for (const b of bads) assert.ok("error" in parseRelayRequest(b), JSON.stringify(b)?.slice(0, 60));
  });
});

describe("relay submit", () => {
  it("simulates first, then sends, and tells the caller the transaction", async () => {
    const f = fakeChain();
    const r = await createFightRelay({ chain: f.chain }).submit(OFFER, "1.1.1.1");
    assert.ok(r.ok);
    assert.equal(f.sent.length, 1);
  });
  it("sends nothing when the simulation says the call would fail, and says why", async () => {
    const f = fakeChain({ simulate: async () => { throw Object.assign(new Error("x"), { shortMessage: "authorization is used" }); } });
    const r = await createFightRelay({ chain: f.chain }).submit(OFFER, "1.1.1.1");
    assert.equal(r.status, 422);
    assert.match(r.error!, /authorization is used/);
    assert.equal(f.sent.length, 0);
  });
  it("waits out a gas spike instead of paying for it", async () => {
    const f = fakeChain({ gasPriceWei: async () => 9_000_000_000n });
    const r = await createFightRelay({ chain: f.chain, maxGasPriceWei: 5_000_000_000n }).submit(OFFER, "1.1.1.1");
    assert.equal(r.status, 503);
    assert.equal(f.sent.length, 0);
  });
  it("stops sponsoring once the daily budget is spent, and resumes the next day", async () => {
    let t = 1_000_000;
    const f = fakeChain();
    const relay = createFightRelay({ chain: f.chain, dailyBudgetWei: 2_000_000_000_000n, perAddressPerMinute: 100, perIpPerMinute: 100, now: () => t });
    assert.ok((await relay.submit(OFFER, "1.1.1.1")).ok);
    assert.ok((await relay.submit(OFFER, "1.1.1.1")).ok);
    const over = await relay.submit(OFFER, "1.1.1.1");
    assert.equal(over.status, 503);
    assert.match(over.error!, /budget/);
    t += 86_400_001;
    assert.ok((await relay.submit(OFFER, "1.1.1.1")).ok);
  });
  it("rate-limits per wallet and per network address", async () => {
    const f = fakeChain();
    const relay = createFightRelay({ chain: f.chain, perAddressPerMinute: 2, perIpPerMinute: 2 });
    assert.ok((await relay.submit(OFFER, "1.1.1.1")).ok);
    assert.ok((await relay.submit(OFFER, "1.1.1.2")).ok);
    assert.equal((await relay.submit(OFFER, "1.1.1.3")).status, 429); // the wallet is over its limit
    const other = { ...OFFER, creator: B };
    assert.ok((await relay.submit(other, "1.1.1.1")).ok);
    assert.equal((await relay.submit({ ...other, creator: "0x00000000000000000000000000000000000000d4" }, "1.1.1.1")).status, 429); // the network address is over its limit
  });
  it("never has two transactions in flight at once", async () => {
    const f = fakeChain();
    const relay = createFightRelay({ chain: f.chain, perAddressPerMinute: 100, perIpPerMinute: 100 });
    await Promise.all([relay.submit(OFFER, "1.1.1.1"), relay.submit(OFFER, "1.1.1.1"), relay.submit(OFFER, "1.1.1.1")]);
    assert.deepEqual(f.order(), ["start createOfferWithAuthorization", "end createOfferWithAuthorization", "start createOfferWithAuthorization", "end createOfferWithAuthorization", "start createOfferWithAuthorization", "end createOfferWithAuthorization"]);
  });
  it("a failed transaction is reported, not thrown", async () => {
    const f = fakeChain({ send: async () => { throw new Error("nonce too low"); } });
    const r = await createFightRelay({ chain: f.chain }).submit(OFFER, "1.1.1.1");
    assert.equal(r.status, 502);
  });
});

describe("TxQueue", () => {
  it("keeps going after a task fails", async () => {
    const q = new TxQueue();
    await assert.rejects(q.run(async () => { throw new Error("boom"); }));
    assert.equal(await q.run(async () => 7), 7);
  });
});

describe("payout sweep", () => {
  it("sends winnings to the winner only after the grace period, and then stops watching nothing owed", async () => {
    let t = 0;
    const f = fakeChain();
    const relay = createFightRelay({ chain: f.chain, payoutGraceMs: 120_000, now: () => t });
    relay.watch(A);
    assert.deepEqual(await relay.sweep(), []); // nothing owed yet
    f.owed.set(A.toLowerCase(), 190_000_000n);
    t = 10_000;
    assert.deepEqual(await relay.sweep(), []); // owed, but the player may still choose another destination
    t = 140_000;
    assert.deepEqual(await relay.sweep(), [A]);
    assert.equal(f.sent[0].functionName, "claimFor");
    assert.deepEqual(f.sent[0].args, [A]);
  });
  it("does not pay out when the player already took the money out themselves", async () => {
    let t = 0;
    const f = fakeChain();
    const relay = createFightRelay({ chain: f.chain, payoutGraceMs: 1000, now: () => t });
    relay.watch(A);
    f.owed.set(A.toLowerCase(), 5n);
    await relay.sweep();
    f.owed.set(A.toLowerCase(), 0n); // claimed by signature in the meantime
    t = 5000;
    assert.deepEqual(await relay.sweep(), []);
    assert.equal(f.sent.length, 0);
  });
  it("looks after both players of a match after a concession, and a failed payout does not stop the next one", async () => {
    let t = 0;
    const f = fakeChain();
    let calls = 0;
    const flaky: RelayChain = { ...f.chain, send: async (c) => { if (++calls === 1) throw new Error("rpc hiccup"); return f.chain.send(c); } };
    const relay = createFightRelay({ chain: flaky, payoutGraceMs: 0, perAddressPerMinute: 100, perIpPerMinute: 100, now: () => t });
    const CONCEDE = { action: "concede", id: "5", player: A, deadline: "1900000000", signature: SIG };
    await relay.submit(CONCEDE, "1.1.1.1"); // fails: the hiccup
    await relay.submit(CONCEDE, "1.1.1.1");
    await new Promise((r) => setTimeout(r, 10));
    f.owed.set(B.toLowerCase(), 5n);
    f.owed.set(A.toLowerCase(), 7n);
    t = 1000;
    const paid = await relay.sweep();
    assert.equal(paid.length, 2);
  });
});

describe("relay start", () => {
  const TERMS = { creator: A, challenger: B, creatorKey: KEY, challengerKey: "0x00000000000000000000000000000000000000d4", stake: "5000000", validBefore: "1900000000", salt: "0x" + "11".repeat(32) };
  const START = { action: "start", terms: TERMS, creatorAuth: AUTH, challengerAuth: AUTH };
  it("turns a start into one startWithAuthorizations call and returns the match id", async () => {
    const p = parseRelayRequest(START);
    assert.ok(!("error" in p));
    if (!("error" in p)) {
      assert.equal(p.call.functionName, "startWithAuthorizations");
      assert.equal(p.call.args.length, 3);
    }
    const { chain } = fakeChain({ send: async () => ({ tx: ("0x" + "01".repeat(32)) as Hex, costWei: 1n, matchId: 7n }) });
    const r = await createFightRelay({ chain }).submit(START, "1.1.1.1");
    assert.equal(r.ok, true);
    assert.equal(r.matchId, "7");
  });
  it("refuses a start with missing terms or authorizations", () => {
    for (const b of [{ ...START, terms: undefined }, { ...START, creatorAuth: undefined }, { ...START, terms: { ...TERMS, salt: "0x12" } }]) {
      assert.ok("error" in parseRelayRequest(b));
    }
  });
});

describe("relay weekly sessions", () => {
  const A = "0x00000000000000000000000000000000000000a1";
  const K = "0x00000000000000000000000000000000000000b2";
  const sigHex = "0x" + "11".repeat(65);
  it("turns openSession and endSession into the contract calls, and names who they are for", () => {
    const open = parseRelayRequest({ action: "openSession", owner: A, key: K, dailyCap: "200000000", expiry: "1900000000", permitValue: "1400000000", permitSig: sigHex });
    assert.ok(!("error" in open) && open.call.functionName === "openSession" && open.who.toLowerCase() === A);
    const end = parseRelayRequest({ action: "endSession", owner: A, signature: sigHex });
    assert.ok(!("error" in end) && end.call.functionName === "endSession");
    assert.equal("error" in parseRelayRequest({ action: "openSession", owner: A, key: K }), true);
  });
  it("opening a session counts as staking for the accounts-only gate, ending one does not", () => {
    assert.equal(stakingWallets({ action: "openSession", owner: A, key: K, dailyCap: "1", expiry: "1", permitValue: "1", permitSig: sigHex }).length, 1);
    assert.equal(stakingWallets({ action: "endSession", owner: A, signature: sigHex }).length, 0);
  });
  it("starts with session signatures when given them", () => {
    const t = { creator: A, challenger: K, creatorKey: "0x00000000000000000000000000000000000000c3", challengerKey: "0x00000000000000000000000000000000000000d4", stake: "20000000", validBefore: "1900000000", salt: "0x" + "22".repeat(32) };
    const p = parseRelayRequest({ action: "start", terms: t, sessionSigs: { creator: sigHex, challenger: sigHex } });
    assert.ok(!("error" in p) && p.call.functionName === "startWithSessions");
    assert.equal(stakingWallets({ action: "start", terms: t, sessionSigs: { creator: sigHex, challenger: sigHex } }).length, 2);
  });
});
