import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getAddress, type Address } from "viem";
import { createFightLobby, rakeFor, type LobbyConfig, type LobbyReader, type RawOffer } from "./fightLobby.ts";

const A = getAddress("0x00000000000000000000000000000000000000a1");
const B = getAddress("0x00000000000000000000000000000000000000b2");
const K = getAddress("0x00000000000000000000000000000000000000c3");
const CFG: LobbyConfig = {
  chainId: 84532, escrow: A, token: B, tokenDomain: { name: "USDC", version: "2" },
  minStake: 5_000_000n, maxStake: 100_000_000n, disputeBond: 5_000_000n, challengeWindowSec: 1800,
  tiers: [{ floor: 0n, bps: 700 }, { floor: 100_000_000n, bps: 500 }, { floor: 1_000_000_000n, bps: 300 }],
};

function reader(offers: Record<string, RawOffer>, next: bigint, calls = { offers: 0, config: 0 }): LobbyReader & { calls: typeof calls } {
  return {
    calls,
    config: async () => { calls.config++; return CFG; },
    nextId: async () => next,
    offers: async (ids) => { calls.offers++; return ids.map((i) => offers[String(i)]); },
    balance: async () => 42_000_000n,
    claimable: async () => 7n,
    match: async (id) => (id === 3n ? { id, p1: A, p2: B, key1: K, key2: K, referee: A, status: "active", windowEnd: 0 } : undefined),
  };
}
const offer = (stake: bigint, expiry: number, open = true): RawOffer => ({ creator: A, sessionKey: K, stake, expiry: BigInt(expiry), open });

describe("rake tiers", () => {
  it("picks the tier by pot, with the cliffs at $100 and $1,000", () => {
    assert.equal(rakeFor(CFG.tiers, 10_000_000n), 700);
    assert.equal(rakeFor(CFG.tiers, 99_990_000n), 700);
    assert.equal(rakeFor(CFG.tiers, 100_000_000n), 500);
    assert.equal(rakeFor(CFG.tiers, 1_000_000_000n), 300);
  });
});

describe("fight lobby", () => {
  it("lists open, unexpired offers, newest first, each with the rake its pot would pay", async () => {
    const t = 1_900_000_000;
    const r = reader({ "1": offer(10_000_000n, t + 100), "2": offer(60_000_000n, t + 100), "3": offer(10_000_000n, t + 100, false), "4": offer(10_000_000n, t - 5) }, 5n);
    const lobby = createFightLobby(r, { now: () => t * 1000 });
    const l = await lobby.offers();
    assert.deepEqual(l.offers.map((o) => o.id), ["2", "1"]);
    assert.equal(l.offers[0].rakeBps, 500); // a $120 pot
    assert.equal(l.offers[1].rakeBps, 700);
    assert.equal(l.offers[0].stake, "60000000");
  });
  it("shares one read between visitors for a few seconds, then reads again", async () => {
    let t = 1_900_000_000_000;
    const r = reader({ "1": offer(10_000_000n, 1_900_000_500) }, 2n);
    const lobby = createFightLobby(r, { now: () => t, ttlMs: 4000 });
    await Promise.all([lobby.offers(), lobby.offers(), lobby.offers()]); // three visitors at once
    await lobby.offers();
    assert.equal(r.calls.offers, 1);
    t += 5000;
    await lobby.offers();
    assert.equal(r.calls.offers, 2);
  });
  it("looks back only a bounded number of offers", async () => {
    const r = reader({}, 10_000n);
    let asked = 0;
    r.offers = async (ids) => { asked = ids.length; return ids.map(() => undefined); };
    await createFightLobby(r, { lookBack: 50 }).offers();
    assert.equal(asked, 50);
  });
  it("hands the page the limits as strings it can show and sign against", async () => {
    const c = await createFightLobby(reader({}, 1n)).config();
    assert.equal(c.minStake, "5000000");
    assert.deepEqual(c.tokenDomain, { name: "USDC", version: "2" });
    assert.deepEqual(c.tiers, [{ floor: "0", bps: 700 }, { floor: "100000000", bps: 500 }, { floor: "1000000000", bps: 300 }]);
  });
  it("answers account and match reads, and refuses nonsense", async () => {
    const lobby = createFightLobby(reader({}, 1n));
    assert.deepEqual(await lobby.account(A.toLowerCase()), { tokens: "42000000", claimable: "7" });
    assert.equal(await lobby.account("0x123"), undefined);
    assert.equal((await lobby.match("3"))?.status, "active");
    assert.equal(await lobby.match("9"), undefined);
    assert.equal(await lobby.match("../x"), undefined);
  });
});
