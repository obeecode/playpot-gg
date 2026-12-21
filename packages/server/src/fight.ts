// "Fight" test game: serves the fork-core client from folders on the host machine and relays its rollback netcode between
// two players. The game's files are never part of this repository: FIGHT_DIR points at a gameplay-core checkout and FIGHT_REF at
// the folder holding TEMP_REF__site and TEMP_REF__assets. The relay is blind: it forwards text frames between the two players of
// a room and keeps nothing after the room closes.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, extname, join, resolve, sep } from "node:path";
import type { Duplex } from "node:stream";
import type { Address, LocalAccount } from "viem";
import { stakingWallets } from "./fightRelay.ts";
import { WebSocketServer, type WebSocket } from "ws";
import { FightLog, GUEST, HOST, recoverJoin, signVerdict, type FightLogFile, type FightReplay, type FightVerdict } from "./fightLog.ts";
import { decideOutcome, matchOfRoom, stakedJoinOk, type FightOutcome, type FightStakes } from "./fightSettle.ts";
import type { FightRelay } from "./fightRelay.ts";
import type { FightBoard } from "./fightBoard.ts";
import type { FightLobby } from "./fightLobby.ts";

export const FIGHT_PREFIX = "/g/fight";
export const FIGHT_WS_PATH = `${FIGHT_PREFIX}/ws`;

export interface FightOptions {
  gameDir: string; // a gameplay-core checkout (the folder that holds fork-core/)
  refDir: string; // holds TEMP_REF__site and TEMP_REF__assets
  mainFile?: string; // the build to serve, relative to fork-core/src; default main.ws1.js (the build with online play)
  maxMessageBytes?: number;
  keepAliveMs?: number;
  /** How long a player who dropped mid-match has to come back, per window (three windows, then they lose). Default 40 s. */
  graceMs?: number;
  settleRetryMs?: number;
  statsMs?: number; // how often a room's timing summary is logged (default 5000)
  log?: (line: string) => void;
  referee?: LocalAccount; // with this, every room is recorded in a hash chain that the referee signs when the match ends
  logDir?: string; // where finished records are written (the record is also served at /g/fight/log/<id>)
  requireAuth?: boolean; // players must join with a wallet signature (see joinMessage in fightLog.ts); otherwise it is optional
  now?: () => number;
  verify?: boolean; // replay each finished record headless and sign a verdict (default: on when a referee is set and the referee script exists)
  replay?: (file: FightLogFile) => Promise<FightReplay>; // tests inject one
  replayTimeoutMs?: number;
  lobby?: FightLobby; // what the lobby page reads: GET /g/fight/lobby/config|offers|account|match
  relay?: FightRelay; // gasless staking: players sign, and POST /g/fight/relay submits for them (see fightRelay.ts)
  /** Asked before any request that would put money in. Returns a message to refuse it, or nothing to allow it. */
  gate?: (req: IncomingMessage, wallets: string[]) => string | undefined;
  board?: FightBoard; // free offers: GET /g/fight/board/offers|offer|mine, POST /g/fight/board/offer|accept|start|withdraw (see fightBoard.ts)
  stakes?: FightStakes; // rooms named for an on-chain match (see roomForMatch) need a join signed with that match's key, and their result is settled on the chain
}

const REFEREE_SCRIPT = fileURLToPath(new URL("../../../scripts/fight-referee.cjs", import.meta.url));
/** The cross-browser determinism probe: added to the page only when its address has ?probe=. */
const PROBE_SCRIPT = readFileSync(fileURLToPath(new URL("./fightProbe.client.js", import.meta.url)), "utf8");

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ogg": "audio/ogg",
  ".atlas": "text/plain; charset=utf-8",
  ".skel": "application/octet-stream",
};

/** Each original chunk script redirects to the official site when the page is not served from it. Removed in the served copy only. */
const GUARD = /(if\(!\('~'>[\s\S]{0,2500}?\}\}\);)\w+\(\);/;

const API_STUBS: Record<string, string> = { "/api/misc/vs": '{"s":[]}', "/api/account/login_auto": '{"status":"UK"}', "/api/auth/refresh": "{}" };

/** Where the game's files are, or why it cannot be served. */
export function checkFightFiles(o: FightOptions): string | undefined {
  const main = join(o.gameDir, "fork-core", "src", o.mainFile ?? "main.ws1.js");
  if (!existsSync(main)) return `game build not found: ${main}`;
  if (!existsSync(join(o.refDir, "TEMP_REF__site"))) return `TEMP_REF__site not found in ${o.refDir}`;
  if (!existsSync(join(o.refDir, "TEMP_REF__assets"))) return `TEMP_REF__assets not found in ${o.refDir}`;
  return undefined;
}

export function createFight(o: FightOptions) {
  const mainPath = join(o.gameDir, "fork-core", "src", o.mainFile ?? "main.ws1.js");
  const roots = [join(o.refDir, "TEMP_REF__site"), join(o.refDir, "TEMP_REF__assets")];
  const maxPayload = o.maxMessageBytes ?? 1024 * 1024;
  const now = o.now ?? Date.now;
  /** Finished match records, newest last, by id. */
  const finished = new Map<string, FightLogFile>();
  const verdicts = new Map<string, FightVerdict>();
  /** What was submitted to the chain for staked matches, by record id. */
  const settlements = new Map<string, { matchId: string; outcome: FightOutcome; reason: string; tx?: string; error?: string }>();
  const FINISHED_KEPT = 200;

  /** A request path (after the prefix) to a file in the reference folders, which carry a TEMP_REF__ label on every file name. */
  function findFile(rel: string): string | null {
    const parts = rel.split("/").filter((p) => p !== "");
    if (parts.some((p) => p === ".." || p.includes("\\") || p.includes("\0"))) return null;
    const dir = parts.slice(0, -1);
    let leaf = parts[parts.length - 1] ?? "";
    if (leaf.startsWith("TEMP_REF__")) leaf = leaf.slice(10);
    for (const root of roots) {
      for (const name of ["TEMP_REF__" + leaf, "TEMP_REF__" + leaf.replace(/^\.+/, "")]) {
        const p = join(root, ...dir, name);
        if (!(p === root || p.startsWith(root + sep))) continue;
        if (existsSync(p) && statSync(p).isFile()) return p;
      }
    }
    return null;
  }

  function send(res: ServerResponse, status: number, body: string | Buffer, type: string, cache = false) {
    const b = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
    res.writeHead(status, { "content-type": type, "content-length": b.length, "cache-control": cache ? "public, max-age=3600" : "no-store" });
    res.end(b);
  }

  /**
   * Pause and resume for staked matches, added to the game as it is served (so the game's own files stay as they are). A dropped connection
   * used to throw both players back to the loadout screen. Now: the player whose link broke keeps the match on screen and keeps trying to
   * reconnect; the other player sees "opponent disconnected" while the server runs its 40-second windows (see pauseCheck). If any
   * expected piece of the game's code is missing, that piece is skipped and logged, and the game behaves as it did before.
   */
  const PAUSE_PATCH: Array<[string, string]> = [
    ["  open(role, room) {", "  open(role, room, resume) {"],
    ['this.reset(); this.host = role == "host";', 'if (!resume) this.reset(); this.host = role == "host";'],
    ["  reset() {\n", "  reset() { this.recon = null; this.pauseInfo = null;\n"],
    ['else if (s == "sleft") this.lost("opponent disconnected");', 'else if (s == "sleft") { this.recon = null; this.lost("opponent disconnected"); } else if (s == "sresume") this.resumed(); else if (s.slice(0, 6) == "spause") this.paused(s); else if (s == "sover") { this.recon = null; this.lost("this match is already over"); }'],
    ["ws.onerror = () => { if (this.ws === ws) this.fail(", "ws.onerror = () => { if (this.ws === ws && !this.recon) this.fail("],
    ['ws.onclose = () => { if (this.ws === ws) this.lost("connection to the game server closed"); };', 'ws.onclose = () => { if (this.ws !== ws) return; if (this.active && CM.mode == "match") this.reconnect(role, room); else this.lost("connection to the game server closed"); };'],
    ['  leave() { this.send({ t: "bye" }); this.lost("disconnected"); },',
     '  leave() { this.send({ t: "bye" }); this.lost("disconnected"); },\n' +
     '  recon: null, pauseInfo: null,\n' +
     '  // our own link broke mid-match: keep the match on screen and try again for a little over three 40-second windows\n' +
     '  reconnect(role, room) {\n' +
     '    if (!this.recon) { this.recon = { until: Date.now() + 130000 }; this.pauseInfo = { me: true, at: Date.now() }; CM.showBanner("CONNECTION LOST", "reconnecting. Keep this page open."); }\n' +
     '    if (Date.now() > this.recon.until) { this.recon = null; this.pauseInfo = null; this.lost("connection to the game server closed"); return; }\n' +
     '    setTimeout(() => { if (this.recon) this.open(role, room, true); }, 1500);\n' +
     '  },\n' +
     '  paused(s) { const a = s.split(":"); this.pauseInfo = { me: false, strike: +a[1], secs: +a[2], at: Date.now() }; CM.showBanner("OPPONENT DISCONNECTED", "waiting for them to rejoin: window " + a[1] + " of 3 (" + a[2] + " s each)"); },\n' +
     '  resumed() { this.recon = null; this.pauseInfo = null; CM.hideBanner(); },'],
  ];
  const patchPause = (src: string): string => {
    let out = src;
    for (const [from, to] of PAUSE_PATCH) {
      if (!out.includes(from)) {
        if (!pauseWarned) log(`[fight] pause/resume patch skipped a piece (the game's code differs): ${from.slice(0, 60)}`);
        continue;
      }
      out = out.split(from).join(to);
    }
    pauseWarned = true;
    return out;
  };
  let pauseWarned = false;

  /** The fork's main script, pointed at this server and this path instead of the original backend. */
  function forkMain(origin: string, wsOrigin: string): string {
    return patchPause(readFileSync(mainPath, "utf8"))
      .split("https://be.counterpicklabs.com").join(origin + FIGHT_PREFIX)
      .split("wss://be.counterpicklabs.com").join(wsOrigin + FIGHT_PREFIX)
      .split('location.host + "/ws?room="').join(`location.host + "${FIGHT_WS_PATH}?room="`)
      .split('(base || location.origin) + "/?room="').join(`(base || location.origin) + "${FIGHT_PREFIX}/?room="`)
      // staked matches: the page's address says which room to join and as whom, and carries the player's signed join
      .split('"&role=" + role)').join('"&role=" + role + (window.GAME_WS_QUERY || ""))')
      .split("CM.joinRoom(m[1].toUpperCase());").join('(/[?&]role=host(&|$)/.test(location.search) ? NET.open("host", m[1].toUpperCase()) : CM.joinRoom(m[1].toUpperCase()));');
  }

  /** Handles GET requests under /g/fight. Returns false when the path is not ours. */
  function http(req: IncomingMessage, res: ServerResponse, pathname: string, search = ""): boolean {
    if (pathname === FIGHT_PREFIX) {
      res.writeHead(302, { location: FIGHT_PREFIX + "/" + search });
      res.end();
      return true;
    }
    if (!pathname.startsWith(FIGHT_PREFIX + "/")) return false;
    let rel: string;
    try {
      rel = decodeURIComponent(pathname.slice(FIGHT_PREFIX.length));
    } catch {
      send(res, 400, "{}", MIME[".json"]);
      return true;
    }
    if (rel.startsWith("/api/")) {
      const body = API_STUBS[rel];
      send(res, body !== undefined ? 200 : 404, body ?? "{}", MIME[".json"]);
      return true;
    }
    if (rel.startsWith("/log/")) {
      const f = finished.get(rel.slice("/log/".length));
      send(res, f ? 200 : 404, f ? JSON.stringify(f) : '{"error":"no such record"}', MIME[".json"]);
      return true;
    }
    if (rel.startsWith("/result/")) {
      const v = verdicts.get(rel.slice("/result/".length));
      send(res, v ? 200 : 404, v ? JSON.stringify(v) : '{"error":"no verdict yet"}', MIME[".json"]);
      return true;
    }
    if (rel.startsWith("/settlement/")) {
      const v = settlements.get(rel.slice("/settlement/".length));
      send(res, v ? 200 : 404, v ? JSON.stringify(v) : '{"error":"nothing settled for that record"}', MIME[".json"]);
      return true;
    }
    if (rel.startsWith("/wds/")) {
      send(res, 404, "{}", MIME[".json"]);
      return true;
    }
    if (rel.startsWith("/lobby/")) {
      const lobby = o.lobby;
      if (!lobby || (req.method !== "GET" && req.method !== "HEAD")) {
        send(res, lobby ? 405 : 404, '{"error":"not available"}', MIME[".json"]);
        return true;
      }
      const q = new URLSearchParams(search);
      const answer = (p: Promise<unknown>) =>
        p.then(
          (v) => send(res, v === undefined ? 404 : 200, JSON.stringify(v === undefined ? { error: "not found" } : v), MIME[".json"]),
          () => send(res, 502, '{"error":"the chain did not answer: try again"}', MIME[".json"]),
        );
      const what = rel.slice("/lobby/".length);
      if (what === "config") answer(lobby.config());
      else if (what === "offers") answer(lobby.offers());
      else if (what === "account") answer(lobby.account(q.get("addr") ?? ""));
      else if (what === "match") answer(lobby.match(q.get("id") ?? ""));
      else send(res, 404, '{"error":"not found"}', MIME[".json"]);
      return true;
    }
    if (rel.startsWith("/board/")) {
      const board = o.board;
      const what = rel.slice("/board/".length);
      if (!board) return send(res, 404, '{"error":"not available"}', MIME[".json"]), true;
      const json = (status: number, v: unknown) => send(res, status, JSON.stringify(v), MIME[".json"]);
      if (req.method === "GET") {
        const q = new URLSearchParams(search.replace(/^\?/, ""));
        if (what === "offers") board.list().then((v) => json(200, v), () => json(502, { error: "the chain did not answer: try again" }));
        else if (what === "offer") {
          const v = board.get(q.get("id") ?? "");
          json(v ? 200 : 404, v ?? { error: "not found" });
        } else if (what === "mine") json(200, { offers: board.mine(q.get("addr") ?? "") });
        else if (what === "session") board.sessionStatus(q.get("owner") ?? "").then((r) => json(r.status, r.body), () => json(500, { error: "the board failed" }));
        else if (what === "pocket") board.pocket({ owner: q.get("owner"), key: q.get("key"), dailyCap: q.get("dailyCap"), expiry: q.get("expiry") }).then((r) => json(r.status, r.body), () => json(500, { error: "the board failed" }));
        else if (what === "matches") json(200, { matches: board.matches(q.get("addr") ?? "", Number(q.get("limit") ?? 50)) });
        else json(404, { error: "not found" });
        return true;
      }
      const act = what === "offer" ? board.offer : what === "accept" ? board.accept : what === "start" ? board.start : what === "withdraw" ? board.withdraw : undefined;
      if (req.method !== "POST" || !act) return json(req.method === "POST" ? 404 : 405, { error: "not available" }), true;
      const chunks: Buffer[] = [];
      let size = 0, tooBig = false;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > 16_384) tooBig = true;
        else chunks.push(c);
      });
      req.on("end", () => {
        if (tooBig) return json(413, { error: "request too large" });
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return json(400, { error: "send JSON" });
        }
        const ip = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "?").split(",")[0].trim();
        if (o.gate && (what === "offer" || what === "accept" || what === "start")) {
          const b = body as Record<string, unknown> | null;
          const w = what === "offer" ? b?.creator : what === "accept" ? b?.challenger : b?.player;
          const refused = o.gate(req, typeof w === "string" ? [w] : []);
          if (refused) return json(403, { error: refused, needsAccount: true });
        }
        act.call(board, body, ip).then(
          (r) => json(r.status, r.body),
          () => json(500, { error: "the board failed" }),
        );
      });
      return true;
    }
    if (rel === "/relay") {
      if (req.method !== "POST" || !o.relay) {
        send(res, o.relay ? 405 : 404, '{"error":"not available"}', MIME[".json"]);
        return true;
      }
      const chunks: Buffer[] = [];
      let size = 0, tooBig = false;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > 16_384) tooBig = true;
        else chunks.push(c);
      });
      req.on("end", () => {
        if (tooBig) return send(res, 413, '{"error":"request too large"}', MIME[".json"]);
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return send(res, 400, '{"error":"send JSON"}', MIME[".json"]);
        }
        const ip = String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress ?? "?").split(",")[0].trim();
        const staking = o.gate ? stakingWallets(body) : [];
        if (o.gate && staking.length) {
          const refused = o.gate(req, staking);
          if (refused) return send(res, 403, JSON.stringify({ ok: false, error: refused, needsAccount: true }), MIME[".json"]);
        }
        o.relay!.submit(body, ip).then(
          (r) => send(res, r.status, JSON.stringify(r.ok ? { ok: true, tx: r.tx } : { ok: false, error: r.error }), MIME[".json"]),
          () => send(res, 500, '{"error":"relay failed"}', MIME[".json"]),
        );
      });
      return true;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      send(res, 405, "{}", MIME[".json"]);
      return true;
    }
    if (rel === "/") rel = "/index.html";
    const file = findFile(rel);
    if (!file) {
      send(res, 404, '{"error":"not found"}', MIME[".json"]);
      return true;
    }
    const type = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
    const proto = String(req.headers["x-forwarded-proto"] ?? "http").split(",")[0].trim();
    const host = req.headers.host ?? "localhost";
    if (/^\/main\.[0-9a-f]+\.js$/.test(rel)) {
      send(res, 200, forkMain(`${proto}://${host}`, `${proto === "https" ? "wss" : "ws"}://${host}`), type);
    } else if (/^\/\d+\.[0-9a-f]+\.js$/.test(rel)) {
      let t = readFileSync(file, "utf8");
      if (GUARD.test(t)) t = t.replace(GUARD, "$1");
      else if (rel.startsWith("/455.") && t.includes("a10r();")) t = t.replace("a10r();", "");
      send(res, 200, t, type);
    } else if (rel === "/index.html") {
      let t = readFileSync(file, "utf8");
      t = t.replace(/<script[^>]*src="https:\/\/[^"]*"[^>]*>\s*<\/script>/g, "");
      t = t.replace(/<script[^>]*>[^<]*cloudflareinsights[^<]*<\/script>/g, "");
      // the cleaned build reads its backend address from the page; older builds are rewritten in forkMain instead
      const base = `${proto}://${host}${FIGHT_PREFIX}`;
      const wsBase = `${proto === "https" ? "wss" : "ws"}://${host}${FIGHT_PREFIX}`;
      const wsQuery = '(function(){var p=new URLSearchParams(location.search),s=p.get("sig"),a=p.get("addr");return s?"&sig="+encodeURIComponent(s)+(a?"&addr="+encodeURIComponent(a):""):""})()';
      const probe = /[?&]probe=/.test(search) ? `<script>${PROBE_SCRIPT}</script>` : "";
      t = t.replace("<head>", `<head><script>window.GAME_API_BASE=${JSON.stringify(base)};window.GAME_WS_BASE=${JSON.stringify(wsBase)};window.GAME_WS_QUERY=${wsQuery};</script>${probe}`);
      send(res, 200, t, type);
    } else {
      send(res, 200, readFileSync(file), type, true);
    }
    return true;
  }

  // ---- relay ----
  const wss = new WebSocketServer({ noServer: true, maxPayload });
  interface Room {
    host?: WebSocket;
    guest?: WebSocket;
    addr: { host?: Address; guest?: Address };
    log?: FightLog;
    code: string;
    stats?: ReturnType<typeof setInterval>;
    /** Staked rooms only: the match began (both players were in), so a drop is a pause and not the end. */
    started?: boolean;
    /** Players whose connection is gone while the match is paused. */
    gone?: Set<"host" | "guest">;
    /** Who pressed "leave match" (a deliberate walk-out: no waiting). */
    byeBy?: "host" | "guest";
    strikes?: number; // 40-second windows the lone absent player has used up
    windows?: number; // all windows used in this match
    timer?: ReturnType<typeof setTimeout>;
  }
  const rooms = new Map<string, Room>();
  /** Staked rooms whose match is over: nobody can join them again, even before the result is on the chain. */
  const over = new Set<string>();
  const graceMs = o.graceMs ?? 40_000;
  const STRIKES = 3; // a player who is gone loses the match after three 40-second windows
  const MAX_WINDOWS = 6; // and a match can be paused for at most this many windows in all, however often they return
  const log = o.log ?? ((l: string) => console.log(l));
  /** Timing per player: how many messages arrived, the longest silence between two of them, and the last ping round trip. */
  const timing = new WeakMap<WebSocket, { n: number; last: number; maxGap: number; rtt: number; pingAt: number }>();
  const alive = new WeakMap<WebSocket, boolean>();
  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      if (alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      try {
        ws.ping();
      } catch {
        /* closing */
      }
    }
  }, o.keepAliveMs ?? 20_000);
  timer.unref();

  /** Runs the headless referee over a record in a separate process and returns what it found. */
  function runReplay(file: FightLogFile): Promise<FightReplay> {
    const dir = mkdtempSync(join(tmpdir(), "fight-replay-"));
    const rec = join(dir, "record.json");
    const out = join(dir, "result.json");
    writeFileSync(rec, JSON.stringify(file));
    return new Promise((resolve, reject) => {
      execFile(process.execPath, [REFEREE_SCRIPT, rec, "--out", out], { env: { ...process.env, FIGHT_DIR: o.gameDir, FIGHT_REF: o.refDir, FIGHT_QUIET: "1" }, timeout: o.replayTimeoutMs ?? 600_000, maxBuffer: 1 << 24 }, (err) => {
        try {
          if (!existsSync(out)) throw err ?? new Error("the referee wrote no result");
          resolve(JSON.parse(readFileSync(out, "utf8")) as FightReplay); // exit code 1 just means "not clean": the result file says why
        } catch (e) {
          reject(e);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      });
    });
  }

  /** Replays a finished record and signs the verdict. */
  async function judge(file: FightLogFile) {
    const referee = o.referee;
    if (!referee) return;
    try {
      const replay = await (o.replay ?? runReplay)(file);
      const verdict = await signVerdict(referee, file.head.room, file.head.head, replay);
      verdicts.set(file.head.room, verdict);
      while (verdicts.size > FINISHED_KEPT) verdicts.delete(verdicts.keys().next().value as string);
      if (o.logDir) writeFileSync(join(o.logDir, `${file.head.room}.verdict.json`), JSON.stringify(verdict));
      const matchId = matchOfRoom(file.head.room.split("-")[0]);
      if (o.stakes && matchId !== undefined) {
        const d = decideOutcome(replay, file.head.reason);
        const id = file.head.room;
        try {
          const r = await settleOnChain({ matchId, outcome: d.outcome, record: file.head.head, p1Score: replay.score[0], p2Score: replay.score[1] });
          settlements.set(id, { matchId: String(matchId), outcome: d.outcome, reason: d.reason, tx: r.tx });
          log(`[fight] settled match ${matchId} on the chain: ${["", "host wins", "guest wins", "void, refunded", "host defaulted", "guest defaulted"][d.outcome]} (${d.reason})`);
        } catch (e) {
          settlements.set(id, { matchId: String(matchId), outcome: d.outcome, reason: d.reason, error: (e as Error).message.slice(0, 200) });
          log(`[fight] could not settle match ${matchId}: ${(e as Error).message.slice(0, 200)}`);
        }
      }
      log(`[fight] verdict ${file.head.room}: ${verdict.clean ? `clean, ${["no winner", "host", "guest"][verdict.winner]} wins ${verdict.hostScore}-${verdict.guestScore}` : "NOT clean, no winner named"} (${replay.stampsChecked} state hashes checked, ${replay.stampMismatches} mismatches)`);
    } catch (e) {
      log(`[fight] could not replay ${file.head.room}: ${(e as Error).message.slice(0, 160)}`);
    }
  }

  /** Sends the result, trying again when the chain or network hiccups. */
  async function settleOnChain(args: Parameters<NonNullable<FightOptions["stakes"]>["settle"]>[0]) {
    const stakes = o.stakes!;
    let last: unknown;
    for (let i = 0; i < 5; i++) {
      try {
        return await stakes.settle(args);
      } catch (e) {
        last = e;
        if (/not active|different referee/.test((e as Error).message)) break; // a real refusal, not a hiccup
        await new Promise((r) => setTimeout(r, o.settleRetryMs ?? 3000 * (i + 1)));
      }
    }
    throw last;
  }

  /** A started match with nothing recorded (it ended before any play): still closed on the chain, so it cannot be replayed. */
  async function settleEmpty(r: Room, reason: string) {
    const matchId = matchOfRoom(r.code);
    if (!o.stakes || matchId === undefined || !r.started) return;
    try {
      const tx = await settleOnChain({ matchId, outcome: 3, record: ("0x" + "00".repeat(32)) as `0x${string}`, p1Score: 0, p2Score: 0 });
      settlements.set(r.code, { matchId: String(matchId), outcome: 3, reason: `nothing was played (${reason}): refunded`, tx: tx.tx });
      log(`[fight] settled match ${matchId}: void, refunded (nothing was played, ${reason})`);
    } catch (e) {
      settlements.set(r.code, { matchId: String(matchId), outcome: 3, reason, error: (e as Error).message.slice(0, 200) });
      log(`[fight] could not settle match ${matchId}: ${(e as Error).message.slice(0, 200)}`);
    }
  }

  /** The match is over for good: close the record (the referee decides the result), free the room, tell whoever is still here. */
  function finish(r: Room, reason: string) {
    if (rooms.get(r.code) !== r) return;
    clearTimeout(r.timer);
    clearInterval(r.stats);
    rooms.delete(r.code);
    if (matchOfRoom(r.code) !== undefined) over.add(r.code);
    closeRecord(r, reason);
    for (const w of [r.host, r.guest]) {
      if (w && w.readyState === w.OPEN) {
        w.send("sleft");
        w.close(1000);
      }
    }
  }

  /** Staked match: work out what the pause means now, after anyone left or came back. */
  function pauseCheck(r: Room) {
    clearTimeout(r.timer);
    const gone = r.gone ?? new Set();
    if (gone.size === 0) {
      r.strikes = 0;
      log(`[fight] room ${r.code}: both players are back, the match goes on`);
      for (const w of [r.host, r.guest]) w?.send("sresume");
      return;
    }
    if (gone.size === 2) {
      // both connections broke (a server or network fault, or both left): nobody is at fault, and nobody loses anything
      log(`[fight] room ${r.code}: both players are gone, waiting ${graceMs / 1000} s for them to return`);
      r.timer = setTimeout(() => finish(r, "both left"), graceMs);
      r.timer.unref?.();
      return;
    }
    const goner = gone.has("host") ? "host" : "guest";
    const stayer = r[goner === "host" ? "guest" : "host"];
    const strike = (r.strikes ?? 0) + 1;
    log(`[fight] room ${r.code}: ${goner} is gone, window ${strike} of ${STRIKES}`);
    stayer?.send(`spause:${strike}:${Math.round(graceMs / 1000)}`);
    r.timer = setTimeout(() => {
      r.strikes = (r.strikes ?? 0) + 1;
      r.windows = (r.windows ?? 0) + 1;
      if (r.strikes >= STRIKES || r.windows >= MAX_WINDOWS) finish(r, `${goner} left`);
      else pauseCheck(r);
    }, graceMs);
    r.timer.unref?.();
  }

  /** Signs and stores the match record, if there is one. */
  function closeRecord(r: Room, reason: string) {
    const record = r.log;
    r.log = undefined;
    if (!record || !o.referee || record.entries.length === 0) {
      void settleEmpty(r, reason);
      return;
    }
    const referee = o.referee;
    void record.finalize(referee, reason, now()).then((file) => {
      finished.set(record.room, file);
      while (finished.size > FINISHED_KEPT) finished.delete(finished.keys().next().value as string);
      if (o.logDir) {
        try {
          mkdirSync(o.logDir, { recursive: true });
          writeFileSync(join(o.logDir, `${record.room}.json`), JSON.stringify(file));
        } catch (e) {
          log(`[fight] could not write the record for ${record.room}: ${(e as Error).message}`);
        }
      }
      log(`[fight] record ${record.room}: ${file.head.count} messages over ${Math.round(file.head.durationMs / 1000)} s, ${reason}`);
      if (o.verify ?? (existsSync(REFEREE_SCRIPT) && existsSync(mainPath))) void judge(file);
    });
  }

  function admit(ws: WebSocket, code: string, role: "host" | "guest", addr?: Address) {
    alive.set(ws, true);
    const t = { n: 0, last: 0, maxGap: 0, rtt: -1, pingAt: 0 };
    timing.set(ws, t);
    ws.on("pong", () => {
      alive.set(ws, true);
      if (t.pingAt) t.rtt = Date.now() - t.pingAt;
    });
    const peer = () => {
      const r = rooms.get(code);
      return r ? (role === "host" ? r.guest : r.host) : undefined;
    };
    let room = rooms.get(code);
    const staked = matchOfRoom(code) !== undefined && !!o.stakes;
    if (staked && over.has(code)) {
      ws.send("sover");
      ws.close(4003);
      return;
    }
    if (role === "guest" && !room?.host && !room?.gone?.size) {
      ws.send("snohost");
      ws.close(4002);
      return;
    }
    if (!room) {
      room = { addr: {}, code };
      rooms.set(code, room);
    }
    const rejoin = !!(staked && room.started);
    if (room[role]) {
      if (!rejoin) {
        ws.send("sfull");
        ws.close(4001);
        return;
      }
      // the same player (their signed join was checked) came back before we noticed the old connection died: the new one takes the seat
      const old = room[role];
      room[role] = ws;
      old?.terminate();
    }
    room[role] = ws;
    room.addr[role] = addr;
    const mine = room;
    ws.on("message", (raw, isBinary) => {
      if (isBinary || rooms.get(code) !== mine) return;
      const arrived = Date.now();
      if (t.last) t.maxGap = Math.max(t.maxGap, arrived - t.last);
      t.last = arrived;
      t.n++;
      const text = raw.toString();
      if (text === 'c{"t":"bye"}') mine.byeBy = role; // "leave match": a deliberate walk-out
      mine.log?.append(role === "host" ? HOST : GUEST, text, now()); // recorded before it is forwarded, on the server's clock
      peer()?.send(text);
    });
    ws.on("close", () => {
      const r = rooms.get(code);
      if (!r || r[role] !== ws) return;
      r[role] = undefined;
      if (staked && r.started) {
        if (r.byeBy === role) return finish(r, `${role} left`); // pressed "leave match": no waiting
        (r.gone ??= new Set()).add(role); // a dropped connection: the match pauses
        return pauseCheck(r);
      }
      closeRecord(r, `${role} left`);
      const other = role === "host" ? r.guest : r.host;
      if (other && other.readyState === other.OPEN) other.send("sleft");
      if (!r.host && !r.guest) {
        clearInterval(r.stats);
        rooms.delete(code);
      } else if (role === "host") {
        clearInterval(r.stats);
        rooms.delete(code);
        other?.close(1000);
      }
    });
    if (staked && room.started) {
      room.gone?.delete(role); // back after a drop: no new match, the old one resumes
      pauseCheck(room);
      return;
    }
    if (room.host && room.guest) {
      if (staked) room.started = true;
      room.host.send("sready");
      room.guest.send("sready");
      const pair = room;
      if (o.referee) pair.log = new FightLog(`${code}-${now()}`, now(), pair.addr.host ?? null, pair.addr.guest ?? null);
      // While two players are in a room, log how the connection behaves every few seconds. A long gap or a slow ping here
      // is what a freeze looks like from the server's side, and it shows whose link it is.
      pair.stats = setInterval(() => {
        const line: string[] = [];
        for (const side of ["host", "guest"] as const) {
          const w = pair[side];
          const x = w && timing.get(w);
          if (!w || !x) continue;
          const secs = (o.statsMs ?? 5000) / 1000;
          line.push(`${side} ${(x.n / secs).toFixed(0)} msg/s, longest silence ${x.maxGap} ms, ping ${x.rtt < 0 ? "?" : x.rtt + " ms"}`);
          x.n = 0;
          x.maxGap = 0;
          x.pingAt = Date.now();
          try {
            w.ping();
          } catch {
            /* closing */
          }
        }
        if (line.length) log(`[fight] room ${code}: ${line.join(" | ")}`);
      }, o.statsMs ?? 5000);
      pair.stats.unref();
    }
  }

  /** Handles a WebSocket upgrade for /g/fight/ws. Returns false when the path is not ours. */
  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const u = new URL(req.url ?? "/", "http://x");
    if (u.pathname !== FIGHT_WS_PATH) return false;
    const code = (u.searchParams.get("room") ?? "").toUpperCase();
    const role = u.searchParams.get("role");
    if (!/^[A-Z0-9]{4,12}$/.test(code) || (role !== "host" && role !== "guest")) {
      socket.destroy();
      return true;
    }
    const sig = u.searchParams.get("sig");
    const claimed = u.searchParams.get("addr");
    const refuse = (why = "not allowed") => {
      log(`[fight] refused ${role} for room ${code}: ${why}`);
      socket.write("HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n");
      socket.destroy();
    };
    const stakedId = matchOfRoom(code);
    void (async () => {
      let who: Address | undefined;
      const goodSig = sig && /^0x[0-9a-fA-F]{130}$/.test(sig) ? (sig as `0x${string}`) : undefined;
      if (stakedId !== undefined) {
        // a room named for an on-chain match: only that match's two players, each proving their per-match key, while it is active
        if (!o.stakes) return refuse("no chain reader configured");
        if (!goodSig) return refuse("no join signature in the page address");
        const m = await o.stakes.match(stakedId).catch((e: Error) => { log(`[fight] chain read failed: ${e.message.slice(0, 160)}`); return undefined; });
        if (!m) return refuse(`match ${stakedId} not found on the chain`);
        who = await stakedJoinOk(m, role, code, goodSig);
        if (!who) return refuse(m.status !== "active" ? `match is ${m.status}` : `signature is not from this match's ${role} key`);
      } else {
        if (goodSig) who = await recoverJoin(code, role, goodSig);
        if (who && claimed && who.toLowerCase() !== claimed.toLowerCase()) who = undefined;
        if ((o.requireAuth || sig) && !who) return refuse("bad signature");
      }
      log(`[fight] ${role} joined room ${code}`);
      wss.handleUpgrade(req, socket, head, (ws) => admit(ws, code, role, who));
    })();
    return true;
  }

  return {
    http,
    upgrade,
    rooms: () => rooms.size,
    close() {
      clearInterval(timer);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      for (const r of rooms.values()) { clearInterval(r.stats); clearTimeout(r.timer); }
      rooms.clear();
    },
  };
}

export type Fight = ReturnType<typeof createFight>;

/** Reads FIGHT_DIR, FIGHT_REF and FIGHT_MAIN. Returns undefined (with a reason) when the game is not configured. */
export function fightFromEnv(env: Record<string, string | undefined> = process.env): { options?: FightOptions; problem?: string } {
  if (!env.FIGHT_DIR && !env.FIGHT_REF) return {};
  if (!env.FIGHT_DIR || !env.FIGHT_REF) return { problem: "set both FIGHT_DIR (a gameplay-core checkout) and FIGHT_REF (the folder with TEMP_REF__site and TEMP_REF__assets)" };
  const options: FightOptions = { gameDir: resolve(env.FIGHT_DIR), refDir: resolve(env.FIGHT_REF), mainFile: env.FIGHT_MAIN ? basename(env.FIGHT_MAIN) : undefined };
  const problem = checkFightFiles(options);
  return problem ? { problem } : { options };
}

