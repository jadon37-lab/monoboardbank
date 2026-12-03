import { getStore } from "@netlify/blobs";

export const config = { path: "/api/*" };

const store = () => getStore({ name: "games", consistency: "strong" });
const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const AVATARS = ["top_hat", "race_car", "dog", "ship", "thimble", "boot", "wheelbarrow", "iron", "cat"];
const COLORS = ["red", "blue", "green", "amber", "magenta", "navy"];
const MAX_PLAYERS = 8;

const json = (d, s = 200, h = {}) =>
  new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store", ...h } });
const err = (e, s = 400) => json({ error: e }, s);
const rnd = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => A[b % A.length]).join("");
const cookie = (v) => `mbb=${v}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=86400`;

const meOf = (g, sc, st) => (sc === g.code ? g.players.find((x) => x.token === st) : undefined);
const view = (g, m) => ({
  gameId: g.code, status: g.status, startingBalance: g.startingBalance, hostId: g.hostId, you: m?.id ?? null,
  players: g.players.map(({ id, name, avatar, color, balance }) => ({ id, name, avatar, color, balance })),
});
const clean = (b) => {
  const name = String(b.name ?? "").trim().slice(0, 24);
  if (!name || !AVATARS.includes(b.avatar) || !COLORS.includes(b.color)) return null;
  return { name, avatar: b.avatar, color: b.color };
};
const newPlayer = (c, balance) => ({ id: rnd(8), token: rnd(24), ...c, balance });

async function load(code) {
  const r = await store().getWithMetadata(code, { type: "json" });
  return r ? { g: r.data, etag: r.etag } : null;
}
// Read, change, write back only if nobody else changed it meanwhile; retry on conflict.
async function mutate(code, fn) {
  for (let i = 0; i < 5; i++) {
    const r = await load(code);
    if (!r) return err("GAME_NOT_FOUND", 404);
    const [save, res] = fn(r.g);
    if (!save) return res;
    const w = await store().setJSON(code, r.g, { onlyIfMatch: r.etag });
    if (w?.modified !== false) return res;
  }
  return err("INTERNAL_ERROR", 500);
}

async function create(b) {
  const c = clean({ ...b, name: b.hostName });
  const sb = Number(b.startingBalance);
  if (!c || !Number.isSafeInteger(sb) || sb < 0 || sb > 1e9) return err("INVALID_INPUT");
  let code;
  for (let i = 0; i < 8; i++) {
    const k = rnd(6);
    if (!(await store().get(k))) { code = k; break; }
  }
  if (!code) return err("INTERNAL_ERROR", 500);
  const pl = newPlayer(c, sb);
  await store().setJSON(code, { code, status: "lobby", hostId: pl.id, startingBalance: sb, players: [pl] }, { onlyIfNew: true });
  return json({ gameId: code }, 200, { "set-cookie": cookie(`${code}.${pl.token}`) });
}

export default async (req) => {
  const p = new URL(req.url).pathname.replace(/^\/api\/v1\/?/, "").split("/").filter(Boolean);
  const post = req.method === "POST";
  const body = post ? await req.json().catch(() => ({})) : {};
  const ck = (/(?:^|;\s*)mbb=([^;]+)/.exec(req.headers.get("cookie") || "") || [])[1];
  const [sc, st] = ck ? ck.split(".") : [];

  if (p[0] === "session") {
    if (!sc) return err("SESSION_EXPIRED", 401);
    const r = await load(sc);
    return r && meOf(r.g, sc, st) ? json({ gameId: sc, status: r.g.status }) : err("SESSION_EXPIRED", 401);
  }
  if (p[0] !== "games") return err("INVALID_INPUT", 404);
  if (post && p.length === 1) return create(body);

  const code = (p[1] || "").toUpperCase();
  if (!/^[A-HJ-NP-Z2-9]{6}$/.test(code)) return err("GAME_NOT_FOUND", 404);

  if (!post && p.length === 2) {
    const r = await load(code);
    return r ? json(view(r.g, meOf(r.g, sc, st))) : err("GAME_NOT_FOUND", 404);
  }
  if (post && p[2] === "join") {
    const c = clean(body);
    if (!c) return err("INVALID_INPUT");
    return mutate(code, (g) => {
      const m = meOf(g, sc, st);
      if (m) return [0, json({ gameId: code })];
      if (g.status !== "lobby") return [0, err("GAME_NOT_ACTIVE", 409)];
      if (g.players.length >= MAX_PLAYERS) return [0, err("FORBIDDEN", 403)];
      if (g.players.some((x) => x.name.toLowerCase() === c.name.toLowerCase())) return [0, err("NAME_TAKEN", 409)];
      if (g.players.some((x) => x.avatar === c.avatar)) return [0, err("AVATAR_TAKEN", 409)];
      const pl = newPlayer(c, g.startingBalance);
      g.players.push(pl);
      return [1, json({ gameId: code }, 200, { "set-cookie": cookie(`${code}.${pl.token}`) })];
    });
  }
  if (post && p[2] === "start") {
    return mutate(code, (g) => {
      const m = meOf(g, sc, st);
      if (!m || m.id !== g.hostId) return [0, err("FORBIDDEN", 403)];
      if (g.status !== "lobby" || g.players.length < 2) return [0, err("INVALID_INPUT")];
      g.status = "active";
      return [1, json({ ok: true })];
    });
  }
  return err("INVALID_INPUT", 404);
};
