/**
 * GR0UT — Notif batailles Carte Globale (Cloudflare Worker).
 *
 * Remplace le bot GitHub Actions (dont le cron n'était lancé qu'~1×/h par
 * GitHub). Ici le Cron Trigger Cloudflare est FIABLE (toutes les 5 min).
 *
 * - Source des batailles : wot/globalmap/clanbattles (batailles réellement
 *   programmées, division posée) -> maps + heures exactes (timestamp unix).
 * - Suivi des provinces gagnées/perdues (clanprovinces).
 * - État (anti-doublon + provinces) stocké dans KV.
 *
 * Vars : CLAN_ID, CW_ROLE_ID. Secrets : WG_APP_ID, DISCORD_WEBHOOK_URL, RUN_SECRET.
 * KV : STATE.
 */

const WG = "https://api.worldoftanks.eu";
const CDN = "https://eu-wotp.wgcdn.co/dcont/fb/image";
const MAP_OVERRIDES = { "34_redshire": `${CDN}/redshire.png`, "23_westfeld": `${CDN}/westfield.png` };
const LEAD_MIN = 15;   // minutes : plancher bas (manches de tournoi tardives)
const LEAD_MAX = 90;
const REMIND_WINDOW = 12; // rappel de dernière minute : bataille démarrant dans 0-12 min
const ROLE = {
  Attaque: { emoji: "⚔️", color: 0xE74C3C },
  Défense: { emoji: "🛡️", color: 0x3498DB },
  Bataille: { emoji: "•", color: 0x2ECC71 },
};
const TRANSIENT = new Set(["SOURCE_NOT_AVAILABLE", "REQUEST_LIMIT_EXCEEDED"]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- API Wargaming -----------------------------------------------------------

async function wgGet(env, path, params) {
  const url = new URL(`${WG}/${path}/`);
  url.searchParams.set("application_id", env.WG_APP_ID);
  for (const [k, v] of Object.entries(params || {})) url.searchParams.set(k, v);
  let last;
  for (let a = 0; a < 3; a++) {
    try {
      const r = await fetch(url);
      const j = await r.json();
      if (j.status === "ok") return j.data;
      last = new Error(j.error?.message || "api error");
      if (!TRANSIENT.has(j.error?.message)) throw last;
    } catch (e) { last = e; }
    await sleep(1000 * (a + 1));
  }
  throw last;
}

async function activeFronts(env) {
  const f = await wgGet(env, "wot/globalmap/fronts", {});
  return (f || []).filter((x) => x.is_active).map((x) => x.front_id);
}

async function clanTags(env, ids) {
  const uniq = [...new Set(ids.filter(Boolean).map(String))];
  const tags = {};
  for (let i = 0; i < uniq.length; i += 100) {
    const data = await wgGet(env, "wgn/clans/info",
      { clan_id: uniq.slice(i, i + 100).join(","), fields: "tag,name" });
    for (const [cid, info] of Object.entries(data || {}))
      if (info) tags[cid] = info.tag || info.name || cid;
  }
  return tags;
}

const imgCache = {};
async function mapImage(arenaId) {
  if (!arenaId) return null;
  if (arenaId in imgCache) return imgCache[arenaId];
  const url = MAP_OVERRIDES[arenaId] || `${CDN}/${arenaId}.png`;
  let ok = null;
  try {
    const r = await fetch(url);
    if (r.ok && (r.headers.get("content-type") || "").startsWith("image")) ok = url;
  } catch (e) { /* pas d'image */ }
  imgCache[arenaId] = ok;
  return ok;
}

// --- Batailles (clanbattles) -------------------------------------------------

// DEBUG temporaire : accumule les entrées brutes clanbattles du jour (tous
// champs) pour inspecter la représentation d'un bye. Consultable via /debug.
async function captureDebug(env, raw) {
  const today = slot(Date.now()).date;
  let dbg = await env.STATE.get("debug", "json");
  if (!dbg || dbg.date !== today) dbg = { date: today, entries: {} };
  for (const b of raw) dbg.entries[`${b.province_id}#${b.time}`] = b;
  await env.STATE.put("debug", JSON.stringify(dbg));
}

async function collectBattles(env) {
  const raw = await wgGet(env, "wot/globalmap/clanbattles", { clan_id: env.CLAN_ID });
  if (!raw || !raw.length) return [];
  try { await captureDebug(env, raw); } catch (e) { /* debug best-effort */ }
  const byFront = {};
  for (const b of raw) (byFront[b.front_id] = byFront[b.front_id] || new Set()).add(b.province_id);
  const arena = {};
  for (const [front, pids] of Object.entries(byFront)) {
    const data = await wgGet(env, "wot/globalmap/provinces",
      { front_id: front, province_id: [...pids].join(","), limit: 100 });
    for (const p of (data || [])) arena[p.province_id] = [p.arena_id, p.arena_name];
  }
  // Un "bye" (tour passé quand le nombre d'adversaires est impair) n'a pas
  // d'adversaire (competitor_id vide) : ce n'est PAS une bataille jouée, on l'ignore.
  return raw.filter((b) => b.competitor_id).map((b) => {
    const [aid, aname] = arena[b.province_id] || [null, null];
    return {
      provinceId: b.province_id, provinceName: b.province_name,
      arenaId: aid, arenaName: aname || b.province_name,
      start: b.time * 1000,
      role: { attack: "Attaque", defense: "Défense" }[b.type] || "Bataille",
      opponents: [b.competitor_id],
    };
  });
}

// --- Provinces (gains / pertes) ----------------------------------------------

async function ownedProvinces(env) {
  const owned = {};
  for (const front of await activeFronts(env)) {
    const d = await wgGet(env, "wot/globalmap/clanprovinces",
      { clan_id: env.CLAN_ID, front_id: front });
    for (const p of (d?.[env.CLAN_ID] || []))
      owned[p.province_id] = { name: p.province_name, arena: p.arena_name };
  }
  return owned;
}

// Stats Carte Globale du clan (saison) : sert à calculer le bilan V/D du soir.
async function clanGmStats(env) {
  const fronts = await activeFronts(env);
  if (!fronts.length) return null;
  const d = await wgGet(env, "wot/globalmap/claninfo", { clan_id: env.CLAN_ID, front_id: fronts[0] });
  const c = d?.[env.CLAN_ID] || {};
  const st = c.statistics || {}, r = c.ratings || {};
  return { wins: st.wins || 0, losses: st.losses || 0, battles: st.battles || 0, elo10: r.elo_10 || 0 };
}

// --- API publique pour le site vitrine (stats live des 4 clans) --------------

const SITE_CLANS = [
  { id: 500165786, tag: "GR0UT", role: "Clan principal" },
  { id: 500152818, tag: "GR0WT", role: "Grout Légende" },
  { id: 500135793, tag: "GR0VT", role: "Grout Elite" },
  { id: 500168264, tag: "GR0UF", role: "Grout Family" },
];

const emblemUrl = (id) =>
  `https://eu.wargaming.net/clans/media/clans/emblems/cl_${String(id).slice(-3)}/${id}/emblem_195x195.png`;

async function clansPublic(env) {
  const ids = SITE_CLANS.map((c) => c.id).join(",");
  let gm = {}, info = {};
  try {
    const fronts = await activeFronts(env);
    if (fronts.length) gm = await wgGet(env, "wot/globalmap/claninfo", { clan_id: ids, front_id: fronts[0] });
  } catch (e) { /* globalmap indispo */ }
  try {
    info = await wgGet(env, "wgn/clans/info", { clan_id: ids, game: "wot", fields: "members_count,name,tag,color" });
  } catch (e) { /* wgn indispo */ }
  return SITE_CLANS.map((c) => {
    const g = gm?.[c.id]?.statistics || {};
    const r = gm?.[c.id]?.ratings || {};
    const i = info?.[c.id] || {};
    const wins = g.wins || 0, battles = g.battles || 0;
    return {
      clan_id: c.id, tag: c.tag, role: c.role,
      name: i.name || gm?.[c.id]?.name || c.tag,
      members: i.members_count || null,
      color: i.color || null,
      emblem: emblemUrl(c.id),
      elo10: r.elo_10 || null,
      wins, battles,
      winrate: battles ? Math.round((1000 * wins) / battles) / 10 : null,
      provinces: g.provinces_count ?? null,
    };
  });
}

// --- Discord -----------------------------------------------------------------

async function post(webhook, body) {
  await fetch(webhook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

function buildEmbed(b, tags) {
  const r = ROLE[b.role] || ROLE.Bataille;
  const opp = b.opponents.map((o) => tags[o] || o).join(" / ") || "—";
  const ts = Math.floor(b.start / 1000);
  const embed = {
    title: `${r.emoji} ${b.arenaName}`,
    description: `**${b.provinceName}** — ${b.role} vs **${opp}**\n🗓️ <t:${ts}:F>\n⏳ <t:${ts}:R>`,
    color: r.color,
    footer: { text: "GR0UT • Carte Globale" },
  };
  if (b.image) embed.thumbnail = { url: b.image };
  return embed;
}

function slot(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("fr-FR", {
    timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const date = `${p.year}-${p.month}-${p.day}`;
  return { date, key: `${date}#${p.hour}:${p.minute}`, heure: `${p.hour}h${p.minute}` };
}

// --- Logique principale ------------------------------------------------------

async function runNotify(env) {
  const kv = env.STATE;
  const state = (await kv.get("state", "json")) || { notified: [], owned: null };
  const webhook = env.DISCORD_WEBHOOK_URL;
  let changed = false;
  const now = Date.now();
  const log = { provinces: "skip", battles: 0, posted: 0 };

  // Session du soir (pour le récap de fin de soirée). Réinitialisée chaque jour.
  const today = slot(now).date;
  if (!state.session || state.session.date !== today) {
    let startStats = null;
    try { startStats = await clanGmStats(env); } catch (e) { /* front indispo */ }
    state.session = { date: today, battles: {}, gained: [], lost: [], recapPosted: false, startStats };
    changed = true;
  }
  const session = state.session;

  // 1) Provinces gagnées / perdues
  try {
    const current = await ownedProvinces(env);
    const prev = state.owned;
    state.owned = current;
    if (prev) {
      const P = new Set(Object.keys(prev)), C = new Set(Object.keys(current));
      for (const id of C) if (!P.has(id)) {
        const label = `${current[id].name} (${current[id].arena})`;
        await post(webhook, { content: `🏆 **GR0UT a pris ${current[id].name}** (${current[id].arena}) ! 🎉` });
        if (!session.gained.includes(label)) session.gained.push(label);
        changed = true;
      }
      for (const id of P) if (!C.has(id)) {
        const label = `${prev[id].name} (${prev[id].arena})`;
        await post(webhook, { content: `💔 GR0UT a perdu **${prev[id].name}** (${prev[id].arena}).` });
        if (!session.lost.includes(label)) session.lost.push(label);
        changed = true;
      }
      log.provinces = "ok";
    } else { changed = true; log.provinces = "baseline"; }
  } catch (e) { log.provinces = "front indispo"; }

  // 2) Batailles : notif ~1h avant + rappel de dernière minute
  let battles = [];
  try { battles = await collectBattles(env); } catch (e) { battles = []; }
  log.battles = battles.length;
  log.reminded = 0;
  const notified = new Set(state.notified || []);

  // Mémorise les batailles du jour pour le récap.
  for (const b of battles) {
    const s = slot(b.start);
    if (s.date !== today) continue;
    if (!session.battles[s.key]) {
      session.battles[s.key] = { heure: s.heure, start: b.start, maps: [] };
      changed = true;
    }
    const label = `${b.arenaName} (${b.provinceName})`;
    if (!session.battles[s.key].maps.includes(label)) {
      session.battles[s.key].maps.push(label);
      changed = true;
    }
  }
  const ping = env.CW_ROLE_ID ? `<@&${env.CW_ROLE_ID}>` : "@here";
  const mentions = env.CW_ROLE_ID ? { roles: [env.CW_ROLE_ID] } : { parse: ["everyone"] };
  const groupBySlot = (list) => {
    const g = {};
    for (const b of list) (g[slot(b.start).key] = g[slot(b.start).key] || []).push(b);
    return g;
  };

  // Dédup PAR BATAILLE (province), pas par créneau : sinon une 2e partie qui
  // apparaît à la même heure après la 1re notif serait ignorée.
  const bkey = (b) => `${slot(b.start).key}#${b.provinceId}`;

  // 2a) Notif à l'avance (LEAD_MIN..LEAD_MAX)
  const due = battles.filter((b) => b.start >= now + LEAD_MIN * 60000 && b.start <= now + LEAD_MAX * 60000);
  if (due.length) {
    const tags = await clanTags(env, due.flatMap((b) => b.opponents));
    for (const [key, group] of Object.entries(groupBySlot(due))) {
      const fresh = group.filter((b) => !notified.has(bkey(b)));
      if (!fresh.length) continue;
      const total = group.length;             // total de batailles sur ce créneau
      const urgent = total >= 2;              // plusieurs compos à remplir en même temps
      const shown = urgent ? group : fresh;   // en urgence on ré-affiche tout le créneau
      const heure = slot(group[0].start).heure;
      for (const b of shown) b.image = await mapImage(b.arenaId);
      const embeds = shown.sort((a, b) => (a.arenaName || "").localeCompare(b.arenaName || "")).map((b) => buildEmbed(b, tags));
      const content = urgent
        ? `🚨 ${ping} **URGENT — ${total} BATAILLES EN MÊME TEMPS à ${heure} !**\n`
          + `👉 **${total} compos à remplir (~${total * 15} joueurs)**, ramenez du monde ! 🔥`
        : `${ping} 🎯 **Bataille à ${heure}** — présentez-vous !`;
      for (let i = 0; i < embeds.length; i += 10) {
        await post(webhook, {
          content: i === 0 ? content : "",
          embeds: embeds.slice(i, i + 10),
          allowed_mentions: i === 0 ? mentions : { parse: [] },
        });
      }
      shown.forEach((b) => notified.add(bkey(b)));
      changed = true; log.posted++;
    }
  }

  // 2b) Rappel de dernière minute (~5 min avant le début)
  const soon = battles.filter((b) => b.start >= now && b.start <= now + REMIND_WINDOW * 60000);
  for (const [key, group] of Object.entries(groupBySlot(soon))) {
    const fresh = group.filter((b) => !notified.has(`${bkey(b)}#go`));
    if (!fresh.length) continue;
    const total = group.length;
    const min = Math.max(1, Math.round((group[0].start - now) / 60000));
    const maps = group.map((b) => `**${b.arenaName}** (${b.provinceName})`).join(" · ");
    const content = total >= 2
      ? `🚨 **URGENT — ${total} BATAILLES dans ~${min} min !**\n`
        + `👉 **${total} compos à remplir (~${total * 15} joueurs)**, ramenez du monde ! 🔥\n${maps}`
      : `⏰ **Ça démarre dans ~${min} min !** ${maps} — à vos chars ! 🔥`;
    await post(webhook, { content, allowed_mentions: { parse: [] } });
    group.forEach((b) => notified.add(`${bkey(b)}#go`));
    changed = true; log.reminded++;
  }

  // 2c) Récap de fin de soirée : plus aucune bataille à venir + la dernière
  // remonte à > 30 min -> on poste le bilan (une seule fois par soirée).
  const bKeys = Object.keys(session.battles);
  const hasUpcoming = battles.some((b) => b.start > now);
  const maxStart = bKeys.length ? Math.max(...bKeys.map((k) => session.battles[k].start)) : 0;
  if (bKeys.length && !hasUpcoming && !session.recapPosted && maxStart && now - maxStart > 30 * 60000) {
    const list = bKeys.map((k) => session.battles[k]).sort((a, b) => a.start - b.start)
      .map((x) => `• ${x.heure} — ${x.maps.join(", ")}`).join("\n");
    const nbBattles = bKeys.reduce((n, k) => n + session.battles[k].maps.length, 0);
    // Bilan V/D de la soirée = delta des compteurs saison (fiable même si la
    // liste des maps est partielle).
    let bilan = "";
    try {
      const end = await clanGmStats(env), s = session.startStats;
      if (end && s) {
        const dW = end.wins - s.wins, dL = end.losses - s.losses;
        const dB = end.battles - s.battles, dE = end.elo10 - s.elo10;
        if (dB > 0) bilan = `\n\n**Bilan : ${dW} victoire(s) / ${dL} défaite(s)**`
          + (dE ? ` · ELO T10 ${dE >= 0 ? "+" : ""}${dE}` : "");
      }
    } catch (e) { /* claninfo indispo */ }
    const prov = [];
    if (session.gained.length) prov.push(`🏆 **Provinces prises (${session.gained.length}) :**\n${session.gained.map((p) => `• ${p}`).join("\n")}`);
    if (session.lost.length) prov.push(`💔 **Provinces perdues (${session.lost.length}) :**\n${session.lost.map((p) => `• ${p}`).join("\n")}`);
    await post(webhook, {
      content: `🌙 **Soirée Carte Globale terminée — récap GR0UT**\n\n`
        + `**${nbBattles} bataille(s) jouée(s) :**\n${list}`
        + bilan
        + (prov.length ? `\n\n${prov.join("\n")}` : "")
        + `\n\nGG à tous ! 🎮`,
      allowed_mentions: { parse: [] },
    });
    session.recapPosted = true; changed = true; log.recap = true;
  }

  // Purge des clés > 7 jours.
  const cutoff = slot(now - 7 * 86400000).date;
  state.notified = [...notified].filter((k) => k.split("#")[0] >= cutoff);

  if (changed) await kv.put("state", JSON.stringify(state));
  return log;
}

// --- Entrées -----------------------------------------------------------------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/run") {
      if (url.searchParams.get("key") !== env.RUN_SECRET)
        return new Response("Forbidden", { status: 403 });
      const log = await runNotify(env);
      return new Response(JSON.stringify(log), { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/status") {
      if (url.searchParams.get("key") !== env.RUN_SECRET)
        return new Response("Forbidden", { status: 403 });
      const state = await env.STATE.get("state", "json");
      return new Response(JSON.stringify(state?.session || {}), { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/debug") {
      if (url.searchParams.get("key") !== env.RUN_SECRET)
        return new Response("Forbidden", { status: 403 });
      const dbg = await env.STATE.get("debug", "json");
      return new Response(JSON.stringify(dbg || {}), { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/api/clans") {
      let clans = [];
      try { clans = await clansPublic(env); } catch (e) { clans = []; }
      return new Response(JSON.stringify({ clans }), {
        headers: {
          "content-type": "application/json",
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=300",
        },
      });
    }
    return new Response("GR0UT globalmap notifier OK", { status: 200 });
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runNotify(env));
  },
};
