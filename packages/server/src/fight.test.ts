import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { WebSocket } from "ws";
import { checkFightFiles, createFight, fightFromEnv, FIGHT_PREFIX, type Fight } from "./fight.ts";

const MAIN = 'const a = "https://be.counterpicklabs.com"; const w = "wss://be.counterpicklabs.com"; new WebSocket(x + location.host + "/ws?room=" + r + "&role=" + role); link = (base || location.origin) + "/?room=" + room; if (m) CM.joinRoom(m[1].toUpperCase());';

let root: string, server: Server, fight: Fight, base: string;
const logged: string[] = [];

before(async () => {
  root = mkdtempSync(join(tmpdir(), "fight-"));
  const game = join(root, "game");
  const ref = join(root, "ref");
  mkdirSync(join(game, "fork-core", "src"), { recursive: true });
  mkdirSync(join(ref, "TEMP_REF__site", "assets", "misc"), { recursive: true });
  mkdirSync(join(ref, "TEMP_REF__assets", "packed_sprites"), { recursive: true });
  writeFileSync(join(game, "fork-core", "src", "main.ws1.js"), MAIN);
  writeFileSync(join(ref, "TEMP_REF__site", "TEMP_REF__index.html"), '<html><head><script src="https://accounts.google.com/gsi/client" async></script></head><body>game</body></html>');
  writeFileSync(join(ref, "TEMP_REF__site", "TEMP_REF__main.abc123.js"), "ORIGINAL");
  writeFileSync(join(ref, "TEMP_REF__site", "TEMP_REF__455.def456.js"), "if(!('~'>x){y}});a10r();rest");
  writeFileSync(join(ref, "TEMP_REF__site", "assets", "misc", "TEMP_REF__fighter.atlas"), "atlas");
  writeFileSync(join(ref, "TEMP_REF__assets", "packed_sprites", "TEMP_REF__ui.json"), "{}");
  writeFileSync(join(root, "secret.txt"), "do not serve");
  fight = createFight({ gameDir: game, refDir: ref, keepAliveMs: 60_000, statsMs: 100, log: (l) => logged.push(l) });
  server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (!fight.http(req, res, u.pathname, u.search)) {
      res.writeHead(404);
      res.end("other");
    }
  });
  server.on("upgrade", (req, socket, head) => {
    if (!fight.upgrade(req, socket, head)) socket.destroy();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  fight.close();
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(root, { recursive: true, force: true });
});

const get = (path: string) => fetch(`http://${base}${path}`, { redirect: "manual" });

describe("fight files", () => {
  it("serves the page from the TEMP_REF__ labelled files and strips third-party scripts", async () => {
    const r = await get(`${FIGHT_PREFIX}/`);
    assert.equal(r.status, 200);
    const t = await r.text();
    assert.ok(t.includes("game"));
    assert.ok(!t.includes("accounts.google.com"));
    assert.ok(t.includes(`window.GAME_API_BASE="http://${base}${FIGHT_PREFIX}"`));
    assert.ok(t.includes(`window.GAME_WS_BASE="ws://${base}${FIGHT_PREFIX}"`));
  });
  it("adds the cross-browser probe to the page only when asked for", async () => {
    assert.ok(!(await (await get(`${FIGHT_PREFIX}/`)).text()).includes("__probe"));
    const t = await (await get(`${FIGHT_PREFIX}/?probe=7,1500`)).text();
    assert.ok(t.includes("window.__probe"));
    assert.ok(t.indexOf("window.GAME_API_BASE") < t.indexOf("window.__probe")); // before the game's own scripts
  });
  it("redirects /g/fight to /g/fight/ and keeps the room code", async () => {
    const r = await get(`${FIGHT_PREFIX}?room=ABCDEF`);
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), `${FIGHT_PREFIX}/?room=ABCDEF`);
  });
  it("serves the fork's main script, pointed at this server and path", async () => {
    const t = await (await get(`${FIGHT_PREFIX}/main.abc123.js`)).text();
    assert.ok(!t.includes("counterpicklabs.com"));
    assert.ok(t.includes(`http://${base}${FIGHT_PREFIX}`));
    assert.ok(t.includes(`ws://${base}${FIGHT_PREFIX}`));
    assert.ok(t.includes(`location.host + "${FIGHT_PREFIX}/ws?room="`));
    assert.ok(t.includes(`"${FIGHT_PREFIX}/?room="`));
    assert.ok(!t.includes("ORIGINAL"));
    assert.ok(t.includes('"&role=" + role + (window.GAME_WS_QUERY || ""))'));
    assert.ok(t.includes('/[?&]role=host(&|$)/.test(location.search) ? NET.open("host", m[1].toUpperCase()) : CM.joinRoom(m[1].toUpperCase())'));
  });
  it("uses the https and wss origin behind a tunnel", async () => {
    const t = await new Promise<string>((resolve, reject) => {
      const [hostname, port] = base.split(":");
      const rq = request({ hostname, port: Number(port), path: `${FIGHT_PREFIX}/main.abc123.js`, headers: { host: "app.example.test", "x-forwarded-proto": "https" } }, (res) => {
        let d = "";
        res.on("data", (c) => (d += c));
        res.on("end", () => resolve(d));
      });
      rq.on("error", reject);
      rq.end();
    });
    assert.ok(t.includes(`https://app.example.test${FIGHT_PREFIX}`));
    assert.ok(t.includes(`wss://app.example.test${FIGHT_PREFIX}`));
  });
  it("removes the domain guard from original chunks, in the served copy only", async () => {
    const t = await (await get(`${FIGHT_PREFIX}/455.def456.js`)).text();
    assert.ok(!t.includes("a10r();"));
  });
  it("finds files in either reference folder, with or without the label in the request", async () => {
    assert.equal(await (await get(`${FIGHT_PREFIX}/assets/misc/fighter.atlas`)).text(), "atlas");
    assert.equal(await (await get(`${FIGHT_PREFIX}/assets/misc/TEMP_REF__fighter.atlas`)).text(), "atlas");
    assert.equal(await (await get(`${FIGHT_PREFIX}/packed_sprites/ui.json`)).text(), "{}");
  });
  it("answers the startup API calls itself", async () => {
    assert.equal(await (await get(`${FIGHT_PREFIX}/api/misc/vs`)).text(), '{"s":[]}');
    assert.equal((await get(`${FIGHT_PREFIX}/api/anything/else`)).status, 404);
  });
  it("does not serve files outside the reference folders", async () => {
    for (const p of ["/../../secret.txt", "/%2e%2e/%2e%2e/secret.txt", "/..%5c..%5csecret.txt"]) {
      const r = await get(`${FIGHT_PREFIX}${p}`);
      assert.ok(r.status === 404 || r.status === 400, p);
      assert.ok(!(await r.text()).includes("do not serve"));
    }
  });
  it("leaves other paths alone", async () => {
    assert.equal(await (await get("/state")).text(), "other");
    assert.equal(await (await get("/g/fighter/x")).text(), "other");
  });
});

const open = (room: string, role: string) =>
  new Promise<{ ws: WebSocket; got: string[] }>((resolve) => {
    const ws = new WebSocket(`ws://${base}${FIGHT_PREFIX}/ws?room=${room}&role=${role}`);
    const got: string[] = [];
    ws.on("message", (d) => got.push(d.toString()));
    ws.on("open", () => resolve({ ws, got }));
    ws.on("error", () => resolve({ ws, got }));
  });
const until = async (f: () => boolean) => {
  for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(f(), "timed out");
};

describe("fight relay", () => {
  it("pairs a host and a guest, forwards text between them, and tells the other when one leaves", async () => {
    const h = await open("ROOM01", "host");
    const g = await open("ROOM01", "guest");
    await until(() => h.got.includes("sready") && g.got.includes("sready"));
    h.ws.send("r1:4|4|i5$|");
    g.ws.send('c{"t":"hello"}');
    await until(() => g.got.includes("r1:4|4|i5$|") && h.got.includes('c{"t":"hello"}'));
    g.ws.close();
    await until(() => h.got.includes("sleft"));
    h.ws.close();
    await until(() => fight.rooms() === 0);
  });
  it("logs how each player\'s connection behaves while a room is playing", async () => {
    const h = await open("ROOM04", "host");
    const g = await open("ROOM04", "guest");
    await until(() => g.got.includes("sready"));
    for (let i = 0; i < 5; i++) {
      h.ws.send("r1:x");
      await new Promise((r) => setTimeout(r, 40));
    }
    await until(() => logged.some((l) => l.includes("ROOM04") && /host \d+ msg\/s, longest silence \d+ ms, ping/.test(l) && l.includes("guest")));
    h.ws.close();
    g.ws.close();
  });
  it("tells a guest when nobody is hosting and refuses a second player in the same role", async () => {
    const g = await open("NOHOST", "guest");
    await until(() => g.got.includes("snohost"));
    const h1 = await open("ROOM02", "host");
    const h2 = await open("ROOM02", "host");
    await until(() => h2.got.includes("sfull"));
    h1.ws.close();
  });
  it("closes the room when the host leaves", async () => {
    const h = await open("ROOM03", "host");
    const g = await open("ROOM03", "guest");
    await until(() => g.got.includes("sready"));
    const closed = new Promise<number>((r) => g.ws.on("close", (c) => r(c)));
    h.ws.close();
    assert.equal(await closed, 1000);
    await until(() => fight.rooms() === 0);
  });
  it("rejects a bad room code or role", async () => {
    for (const q of ["room=x&role=host", "room=ABCDEF&role=spectator", "role=host"]) {
      const failed = await new Promise<boolean>((resolve) => {
        const ws = new WebSocket(`ws://${base}${FIGHT_PREFIX}/ws?${q}`);
        ws.on("open", () => resolve(false));
        ws.on("error", () => resolve(true));
      });
      assert.ok(failed, q);
    }
  });
});

describe("fight relay route", () => {
  const post = (path: string, body: string) => fetch(`http://${base}${path}`, { method: "POST", body });
  it("is not there when no relayer is configured", async () => {
    assert.equal((await post(`${FIGHT_PREFIX}/relay`, "{}")).status, 404);
  });
  it("hands a request to the relayer and returns its answer, refusing oversize and non-JSON bodies", async () => {
    const seen: unknown[] = [];
    const f2 = createFight({
      gameDir: join(root, "game"), refDir: join(root, "ref"), keepAliveMs: 60_000, statsMs: 100, log: () => {},
      relay: { submit: async (b, ip) => { seen.push([b, ip]); return { ok: true, status: 200, tx: "0xabc" }; }, watch: () => {}, sweep: async () => [], spentTodayWei: () => 0n },
    });
    const s2 = createServer((req, res) => { const u = new URL(req.url ?? "/", "http://x"); if (!f2.http(req, res, u.pathname, u.search)) { res.writeHead(404); res.end(); } });
    await new Promise<void>((r) => s2.listen(0, "127.0.0.1", r));
    const b2 = `127.0.0.1:${(s2.address() as { port: number }).port}`;
    try {
      const ok = await fetch(`http://${b2}${FIGHT_PREFIX}/relay`, { method: "POST", body: '{"action":"x"}', headers: { "x-forwarded-for": "9.9.9.9" } });
      assert.equal(ok.status, 200);
      assert.deepEqual(await ok.json(), { ok: true, tx: "0xabc" });
      assert.deepEqual(seen[0], [{ action: "x" }, "9.9.9.9"]);
      assert.equal((await fetch(`http://${b2}${FIGHT_PREFIX}/relay`, { method: "POST", body: "nope" })).status, 400);
      assert.equal((await fetch(`http://${b2}${FIGHT_PREFIX}/relay`, { method: "POST", body: "x".repeat(20_000) })).status, 413);
      assert.equal((await fetch(`http://${b2}${FIGHT_PREFIX}/relay`)).status, 405);
    } finally {
      f2.close();
      await new Promise<void>((r) => s2.close(() => r()));
    }
  });
});

describe("fight lobby routes", () => {
  it("serves the lobby reads, and 404s without a lobby", async () => {
    assert.equal((await get(`${FIGHT_PREFIX}/lobby/offers`)).status, 404);
    const lobby = {
      config: async () => ({ chainId: 84532 }),
      offers: async () => ({ now: 1, offers: [] }),
      account: async (a: string) => (a === "0x00000000000000000000000000000000000000a1" ? { tokens: "5", claimable: "0" } : undefined),
      match: async () => undefined,
    };
    const f2 = createFight({ gameDir: join(root, "game"), refDir: join(root, "ref"), keepAliveMs: 60_000, statsMs: 100, log: () => {}, lobby });
    const s2 = createServer((req, res) => { const u = new URL(req.url ?? "/", "http://x"); if (!f2.http(req, res, u.pathname, u.search)) { res.writeHead(404); res.end(); } });
    await new Promise<void>((r) => s2.listen(0, "127.0.0.1", r));
    const b2 = `127.0.0.1:${(s2.address() as { port: number }).port}`;
    try {
      assert.deepEqual(await (await fetch(`http://${b2}${FIGHT_PREFIX}/lobby/config`)).json(), { chainId: 84532 });
      assert.deepEqual(await (await fetch(`http://${b2}${FIGHT_PREFIX}/lobby/offers`)).json(), { now: 1, offers: [] });
      assert.deepEqual(await (await fetch(`http://${b2}${FIGHT_PREFIX}/lobby/account?addr=0x00000000000000000000000000000000000000a1`)).json(), { tokens: "5", claimable: "0" });
      assert.equal((await fetch(`http://${b2}${FIGHT_PREFIX}/lobby/account?addr=nope`)).status, 404);
      assert.equal((await fetch(`http://${b2}${FIGHT_PREFIX}/lobby/nothing`)).status, 404);
      assert.equal((await fetch(`http://${b2}${FIGHT_PREFIX}/lobby/offers`, { method: "POST" })).status, 405);
    } finally {
      f2.close();
      await new Promise<void>((r) => s2.close(() => r()));
    }
  });
});

describe("fight config", () => {
  it("is off unless both folders are given, and says what is wrong", () => {
    assert.deepEqual(fightFromEnv({}), {});
    assert.ok(fightFromEnv({ FIGHT_DIR: "/x" }).problem?.includes("FIGHT_REF"));
    assert.ok(fightFromEnv({ FIGHT_DIR: join(root, "game"), FIGHT_REF: join(root, "nope") }).problem?.includes("TEMP_REF__site"));
    assert.ok(fightFromEnv({ FIGHT_DIR: join(root, "game"), FIGHT_REF: join(root, "ref") }).options);
    assert.equal(checkFightFiles({ gameDir: join(root, "game"), refDir: join(root, "ref") }), undefined);
  });
});

describe("only accounts can put money in", () => {
  const A = "0x00000000000000000000000000000000000000a1", B = "0x00000000000000000000000000000000000000b2";
  const ok = { status: 200, body: { ok: true } };
  const offerBody = (creator: string) => ({ action: "offer", creator, stake: "5000000", expiry: "9999999999", sessionKey: B, auth: { validAfter: "0", validBefore: "99999999999", signature: `0x${"ab".repeat(65)}` } });
  const claimBody = { action: "claim", account: A, to: A, amount: "1", deadline: "9999999999", signature: `0x${"ab".repeat(65)}` };

  async function boot() {
    const calls: string[] = [];
    const board = { offer: async () => (calls.push("offer"), ok), accept: async () => (calls.push("accept"), ok), start: async () => (calls.push("start"), ok), withdraw: async () => (calls.push("withdraw"), ok), list: async () => ({}), get: () => undefined, mine: () => [], matches: () => [], tick: () => {} };
    const relay = { submit: async () => (calls.push("relay"), { ok: true as const, status: 200, tx: "0xabc" }), watch: () => {}, sweep: async () => [], spentTodayWei: () => 0n };
    // the gate in the test: the request's x-user header says who is logged in; wallet a1 belongs to "u1", b2 to "u2"
    const owner: Record<string, string> = { [A.toLowerCase()]: "u1", [B.toLowerCase()]: "u2" };
    const gate = (req: import("node:http").IncomingMessage, wallets: string[]) => {
      const me = String(req.headers["x-user"] ?? "");
      if (!me) return "Log in to your PlayPot account to play.";
      for (const w of wallets) if (!owner[w.toLowerCase()]) return "Link this wallet to your account first.";
      if (wallets.length && !wallets.some((w) => owner[w.toLowerCase()] === me)) return "That wallet belongs to another account.";
      return undefined;
    };
    const f2 = createFight({ gameDir: join(root, "game"), refDir: join(root, "ref"), keepAliveMs: 60_000, statsMs: 100, log: () => {}, board: board as never, relay: relay as never, gate });
    const s2 = createServer((req, res) => { const u = new URL(req.url ?? "/", "http://x"); if (!f2.http(req, res, u.pathname, u.search)) { res.writeHead(404); res.end(); } });
    await new Promise<void>((r) => s2.listen(0, "127.0.0.1", r));
    const b2 = `127.0.0.1:${(s2.address() as { port: number }).port}`;
    const post = (path: string, body: unknown, user = "") => fetch(`http://${b2}${FIGHT_PREFIX}${path}`, { method: "POST", body: JSON.stringify(body), headers: user ? { "x-user": user } : {} });
    return { calls, post, close: async () => { f2.close(); await new Promise<void>((r) => s2.close(() => r())); } };
  }

  it("refuses offers, accepts and starts from anyone who is not logged in, and lets a logged-in owner through", async () => {
    const t = await boot();
    try {
      for (const [path, body] of [["/board/offer", { creator: A }], ["/board/accept", { challenger: A }], ["/board/start", { player: A }]] as const) {
        const r = await t.post(path, body);
        assert.equal(r.status, 403, path);
        assert.equal(((await r.json()) as { needsAccount: boolean }).needsAccount, true);
        assert.equal((await t.post(path, body, "u2")).status, 403, `${path}: someone else's wallet`);
        assert.equal((await t.post(path, body, "u1")).status, 200, `${path}: the owner`);
      }
      assert.deepEqual(t.calls, ["offer", "accept", "start"], "a refused request never reached the board");
    } finally { await t.close(); }
  });

  it("refuses a wallet that is not linked to any account", async () => {
    const t = await boot();
    try {
      const r = await t.post("/board/offer", { creator: "0x00000000000000000000000000000000000000c3" }, "u1");
      assert.equal(r.status, 403);
      assert.match(((await r.json()) as { error: string }).error, /Link this wallet/);
    } finally { await t.close(); }
  });

  it("never blocks getting money out: withdraw and relay claim work without an account", async () => {
    const t = await boot();
    try {
      assert.equal((await t.post("/board/withdraw", { id: "0x" })).status, 200);
      assert.equal((await t.post("/relay", claimBody)).status, 200);
      assert.deepEqual(t.calls, ["withdraw", "relay"]);
    } finally { await t.close(); }
  });

  it("gates staking through the relay too", async () => {
    const t = await boot();
    try {
      assert.equal((await t.post("/relay", offerBody(A))).status, 403);
      assert.equal((await t.post("/relay", offerBody(A), "u2")).status, 403);
      assert.equal((await t.post("/relay", offerBody(A), "u1")).status, 200);
    } finally { await t.close(); }
  });
});
