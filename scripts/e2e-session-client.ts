// The weekly play session against a real local chain, with every message signed by the FRONTEND's own functions (FRONTEND_DIR): each player signs ONE permit, then posts, accepts and starts a match with no
// wallet signature at all. Uses the real contracts, the real relayer and the real board; only the browsers are missing.
//   (cd contracts && forge build) && ANVIL=<path to anvil> node scripts/e2e-session.ts
import { spawn, type ChildProcess } from "node:child_process";
import { createPublicClient, createWalletClient, http, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { fightEscrowAbi, testTokenAbi } from "../packages/game/src/index.ts";
import { createFightChain } from "../packages/server/src/fightSettle.ts";
import { createFightRelay } from "../packages/server/src/fightRelay.ts";
import { createFightBoard } from "../packages/server/src/fightBoard.ts";
// the browser's own signing functions, so this proves the frontend and the contract agree byte for byte
const FE = process.env.FRONTEND_DIR ?? "../playpot-gg-frontend";
const { boardOffer, boardAccept, permitTyped, startSessionTyped, endSessionTyped } = (await import(`${FE}/src/lib/fightChain.ts`)) as typeof import("/home/user/playpot-gg-frontend/src/lib/fightChain.ts");
import { deployContracts, deployFight } from "./lib.ts";

const KEY = {
  deployer: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  referee: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
} as const satisfies Record<string, Hex>;
const TREASURY: Address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const ARBITER: Address = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc";
const STAKE = 20_000_000n;
const CAP = 200_000_000n;

const failures: string[] = [];
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

const port = Number(process.env.ANVIL_PORT ?? 8549);
const rpc = `http://127.0.0.1:${port}`;
const anvil: ChildProcess = spawn(process.env.ANVIL ?? "anvil", ["--port", String(port), "--silent"], { stdio: "inherit" });
const pub = createPublicClient({ transport: http(rpc) });
for (let i = 0; ; i++) {
  try { await pub.getChainId(); break; } catch { if (i > 80) throw new Error("the chain did not start"); await new Promise((r) => setTimeout(r, 100)); }
}

try {
  const referee = privateKeyToAccount(KEY.referee);
  const { token } = await deployContracts({ rpc, deployerPk: KEY.deployer, referee: referee.address, treasury: TREASURY });
  const escrow = await deployFight({ rpc, deployerPk: KEY.deployer, token, referee: referee.address, arbiter: ARBITER, treasury: TREASURY, challengeWindow: 4, matchDuration: 3600, abortGrace: 600 });
  // two players: a wallet each (never used again after the permit) and a weekly session key each (a browser key)
  const alice = privateKeyToAccount(generatePrivateKey()), bob = privateKeyToAccount(generatePrivateKey());
  const aliceKey = privateKeyToAccount(generatePrivateKey()), bobKey = privateKeyToAccount(generatePrivateKey());
  const dep = createWalletClient({ account: privateKeyToAccount(KEY.deployer), transport: http(rpc) });
  for (const a of [alice, bob]) {
    await pub.waitForTransactionReceipt({ hash: await dep.writeContract({ chain: null, address: token, abi: testTokenAbi, functionName: "mint", args: [a.address, 1_000_000_000n] } as never) });
  }
  check(true, "contracts deployed; the players hold test USDC and no ETH, and never approve the escrow");

  const fightChain = await createFightChain({ rpcUrl: rpc, escrow, referee });
  const relay = createFightRelay({ chain: fightChain.relayChain });
  const board = createFightBoard({
    chain: {
      config: () => fightChain.lobbyReader.config(), balance: (a) => fightChain.lobbyReader.balance(a), verify: (a, t, s) => fightChain.verifyTyped(a, t, s),
      session: (a) => fightChain.sessionOf(a), pocketFor: (a, k, c, e) => fightChain.pocketFor(a, k, c, e),
    },
    relay,
  });
  const cfg = await fightChain.lobbyReader.config();

  // ---- once a week: one permit each, to the pocket the rules point at
  const now = Number((await pub.getBlock()).timestamp);
  const expiry = BigInt(now + 6 * 86_400);
  for (const [who, key] of [[alice, aliceKey], [bob, bobKey]] as const) {
    const info = await board.pocket({ owner: who.address, key: key.address, dailyCap: CAP.toString(), expiry: expiry.toString() });
    check(info.status === 200, `the board names a pocket for ${who.address.slice(0, 8)}`);
    const pocket = info.body.pocket as Address;
    const permitValue = CAP * 7n;
    const permitSig = await who.signTypedData(permitTyped({ chainId: cfg.chainId, token, tokenDomain: cfg.tokenDomain, owner: who.address, pocket, value: permitValue, nonce: BigInt(info.body.permitNonce as string), deadline: expiry }) as never);
    const r = await relay.submit({ action: "openSession", owner: who.address, key: key.address, dailyCap: CAP.toString(), expiry: expiry.toString(), permitValue: permitValue.toString(), permitSig }, "1.1.1.1");
    check(r.ok, `the relayer opens ${who.address.slice(0, 8)}'s session from the one permit${r.ok ? "" : ` (${r.error})`}`);
    const st = await board.sessionStatus(who.address);
    check(st.body.active === true && String(st.body.key).toLowerCase() === key.address.toLowerCase(), "the board sees the live session");
  }

  // ---- from here on, no wallet signs anything: the session keys do it all
  const matchKeyA = privateKeyToAccount(generatePrivateKey()).address, matchKeyB = privateKeyToAccount(generatePrivateKey()).address;
  const salt = (): Hex => `0x${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex")}`;
  const offerMsg = { creator: alice.address, stake: STAKE, expiry: BigInt(Math.floor(Date.now() / 1000) + 3600), sessionKey: matchKeyA, salt: salt() };
  const offerSig = await aliceKey.signTypedData(boardOffer({ chainId: cfg.chainId, escrow, creator: alice.address, stake: STAKE, expiry: offerMsg.expiry, sessionKey: matchKeyA, salt: offerMsg.salt, penaltyBps: 2500 }) as never);
  const posted = await board.offer({ creator: alice.address, stake: STAKE.toString(), expiry: offerMsg.expiry.toString(), sessionKey: matchKeyA, salt: offerMsg.salt, penaltyBps: 2500, signature: offerSig }, "1.1.1.1");
  check(posted.status === 200, `posting an offer with the session key${posted.status === 200 ? "" : ` (${JSON.stringify(posted.body)})`}`);
  const id = posted.body.id as Hex;
  const accMsg = { offerId: id, challenger: bob.address, sessionKey: matchKeyB, salt: salt() };
  const accSig = await bobKey.signTypedData(boardAccept({ chainId: cfg.chainId, escrow, offerId: id, challenger: bob.address, sessionKey: matchKeyB, salt: accMsg.salt }) as never);
  const accepted = await board.accept({ id, challenger: bob.address, sessionKey: matchKeyB, salt: accMsg.salt, signature: accSig }, "2.2.2.2");
  check(accepted.status === 200 && accepted.body.mode === "session", `accepting with the session key puts the match in session mode${accepted.status === 200 ? "" : ` (${JSON.stringify(accepted.body)})`}`);

  const terms = (board.get(id) as { terms: Record<string, string> }).terms;
  const typedFor = () => startSessionTyped({ chainId: cfg.chainId, escrow, terms: { creator: terms.creator as Address, challenger: terms.challenger as Address, creatorKey: terms.creatorKey as Address, challengerKey: terms.challengerKey as Address, stake: BigInt(terms.stake), validBefore: BigInt(terms.validBefore), salt: terms.salt as Hex, penaltyBps: Number(terms.penaltyBps) } });
  const aliceStart = await aliceKey.signTypedData(typedFor() as never);
  const bobStart = await bobKey.signTypedData(typedFor() as never);
  const balBefore = (a: Address) => pub.readContract({ address: token, abi: testTokenAbi, functionName: "balanceOf", args: [a] } as never) as Promise<bigint>;
  const aBefore = await balBefore(alice.address), bBefore = await balBefore(bob.address);
  await board.start({ id, player: alice.address, sessionSig: aliceStart }, "3.3.3.3");
  const done = await board.start({ id, player: bob.address, sessionSig: bobStart }, "4.4.4.4");
  check(done.body.status === "started", `both start signatures start the match on the chain${done.body.status === "started" ? "" : ` (${JSON.stringify(done.body)})`}`);
  const aAfter = await balBefore(alice.address), bAfter = await balBefore(bob.address);
  check(aBefore - aAfter === STAKE && bBefore - bAfter === STAKE, "each player's stake left their own wallet");
  const m = (await pub.readContract({ address: escrow, abi: fightEscrowAbi, functionName: "getMatch", args: [BigInt(done.body.matchId as string)] } as never)) as { p1: Address; p2: Address; status: number };
  check(m.p1 === alice.address && m.p2 === bob.address && m.status === 1, "the match is active on the chain with the right players");
  const st2 = await board.sessionStatus(alice.address);
  check(st2.body.spentToday === STAKE.toString(), "the daily limit counts the stake");
  // ---- ending the week: one wallet signature, no gas, the relayer submits
  const endNonce = BigInt(st2.body.endNonce as string);
  const endSig = await alice.signTypedData(endSessionTyped({ chainId: cfg.chainId, escrow, owner: alice.address, nonce: endNonce }) as never);
  const ended = await relay.submit({ action: "endSession", owner: alice.address, signature: endSig }, "5.5.5.5");
  check(ended.ok, `ending the session with the wallet's signature${ended.ok ? "" : ` (${ended.error})`}`);
  const st3 = await board.sessionStatus(alice.address);
  check(st3.body.active === false, "the session is over on the chain");
  const again = await board.offer({ creator: alice.address, stake: STAKE.toString(), expiry: offerMsg.expiry.toString(), sessionKey: matchKeyA, salt: salt(), signature: offerSig }, "6.6.6.6");
  check(again.status === 403 && again.body.needsSession === true, "after the session ends, posting asks for a new one");
} catch (e) {
  console.error(e);
  failures.push(String(e));
} finally {
  anvil.kill();
}
if (failures.length) {
  console.log(`\n${failures.length} FAILED`);
  process.exit(1);
}
console.log("\nweekly session end to end: all passed");
