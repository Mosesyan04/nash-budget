// «Наш бюджет» — сервер мини-приложения Telegram.
// Без сторонних библиотек: только встроенные модули Node.js 22+ (http, crypto, sqlite).
import http from "node:http"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { DatabaseSync } from "node:sqlite"
import { applyPatch, emptyState, validPatch } from "./sync.mjs"
import { parseNotification, guessCategory, toRub, BANKS } from "./ingest.mjs"

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const BOT_TOKEN = process.env.BOT_TOKEN ?? ""
const PUBLIC_URL = (process.env.PUBLIC_URL ?? "").replace(/\/$/, "")
const PORT = +(process.env.PORT ?? 8080)
const DATA_DIR = process.env.DATA_DIR ?? path.join(ROOT, "..", "data")
const WEB_DIR = process.env.WEB_DIR ?? path.join(ROOT, "..", "web")
const TZ = process.env.APP_TZ ?? "Europe/Moscow"
const NO_BOT = process.env.NO_BOT === "1" // для тестов
const API = process.env.TG_API ?? "https://api.telegram.org"

if (!BOT_TOKEN) { console.error("Нет BOT_TOKEN"); process.exit(1) }
fs.mkdirSync(path.join(DATA_DIR, "backups"), { recursive: true })

/* ---------- База ---------- */

const db = new DatabaseSync(path.join(DATA_DIR, "budget.db"))
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS household (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL, version INTEGER NOT NULL, invite TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS members (tg_id INTEGER PRIMARY KEY, slot TEXT NOT NULL UNIQUE, first_name TEXT, notify INTEGER NOT NULL DEFAULT 1);
  CREATE TABLE IF NOT EXISTS sent (key TEXT PRIMARY KEY, at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS ingest_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, slot TEXT NOT NULL, source TEXT, text TEXT, result TEXT, ok INTEGER NOT NULL);
`)
try { db.exec("ALTER TABLE members ADD COLUMN ingest_key TEXT") } catch { /* колонка уже есть */ }
const q = {
  hh: db.prepare("SELECT state, version, invite FROM household WHERE id = 1"),
  hhInsert: db.prepare("INSERT INTO household (id, state, version, invite, created_at) VALUES (1, ?, 1, ?, ?)"),
  hhUpdate: db.prepare("UPDATE household SET state = ?, version = version + 1 WHERE id = 1"),
  hhInvite: db.prepare("UPDATE household SET invite = ? WHERE id = 1"),
  member: db.prepare("SELECT tg_id, slot, first_name, notify FROM members WHERE tg_id = ?"),
  members: db.prepare("SELECT tg_id, slot, first_name, notify FROM members"),
  memberAdd: db.prepare("INSERT INTO members (tg_id, slot, first_name) VALUES (?, ?, ?)"),
  memberNotify: db.prepare("UPDATE members SET notify = ? WHERE tg_id = ?"),
  sentHas: db.prepare("SELECT 1 FROM sent WHERE key = ?"),
  sentAdd: db.prepare("INSERT OR IGNORE INTO sent (key, at) VALUES (?, ?)"),
  kvGet: db.prepare("SELECT value FROM kv WHERE key = ?"),
  memberByKey: db.prepare("SELECT tg_id, slot, first_name FROM members WHERE ingest_key = ?"),
  memberSetKey: db.prepare("UPDATE members SET ingest_key = ? WHERE tg_id = ?"),
  memberKey: db.prepare("SELECT ingest_key FROM members WHERE tg_id = ?"),
  logAdd: db.prepare("INSERT INTO ingest_log (at, slot, source, text, result, ok) VALUES (?, ?, ?, ?, ?, ?)"),
  logList: db.prepare("SELECT at, source, text, result, ok FROM ingest_log WHERE slot = ? ORDER BY id DESC LIMIT 30"),
  logCount: db.prepare("SELECT COUNT(*) AS n FROM ingest_log WHERE slot = ? AND at > ?"),
  logTrim: db.prepare("DELETE FROM ingest_log WHERE id NOT IN (SELECT id FROM ingest_log ORDER BY id DESC LIMIT 200)"),
  kvSet: db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"),
}
const household = () => {
  const r = q.hh.get()
  return r ? { state: JSON.parse(r.state), version: r.version, invite: r.invite } : null
}
const newCode = () => crypto.randomBytes(9).toString("base64url")
const once = (key) => { if (q.sentHas.get(key)) return false; q.sentAdd.run(key, new Date().toISOString()); return true }

/* ---------- Вход через Telegram: проверка подписи initData ---------- */

const secret = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest()
export function checkInitData(raw) {
  if (!raw) return null
  const p = new URLSearchParams(raw)
  const hash = p.get("hash")
  if (!hash) return null
  p.delete("hash")
  const dcs = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("\n")
  const calc = crypto.createHmac("sha256", secret).update(dcs).digest("hex")
  if (calc.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) return null
  const authDate = +(p.get("auth_date") ?? 0)
  if (Date.now() / 1000 - authDate > 7 * 86400) return null // ссылка устарела
  try {
    const user = JSON.parse(p.get("user") ?? "null")
    return user && typeof user.id === "number" ? { user, startParam: p.get("start_param") ?? "" } : null
  } catch { return null }
}

/* ---------- Telegram Bot API ---------- */

let botInfo = { username: (process.env.BOT_USERNAME ?? "").replace(/^@/, "") }
async function tg(method, body) {
  if (NO_BOT) return { ok: true, result: method === "getMe" ? { username: "test_bot" } : {} }
  const r = await fetch(`${API}/bot${BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(method === "getUpdates" ? 70000 : 20000),
  })
  const j = await r.json().catch(() => ({ ok: false }))
  if (!j.ok && method !== "getUpdates") console.error("Telegram", method, j.description ?? r.status)
  return j
}
const openButton = (text = "Открыть бюджет") => ({ inline_keyboard: [[{ text, web_app: { url: PUBLIC_URL } }]] })
async function say(chatId, text, extra = {}) { return tg("sendMessage", { chat_id: chatId, text, parse_mode: "HTML", ...extra }) }
const esc = (s) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]))

function freeSlot() {
  const used = new Set(q.members.all().map((m) => m.slot))
  return ["artem", "karima"].find((s) => !used.has(s)) ?? null
}
/** Добавить человека во второй слот по коду приглашения. */
function joinByCode(user, code) {
  const hh = household()
  if (!hh || !code || code !== hh.invite) return { ok: false, reason: "bad_code" }
  if (q.member.get(user.id)) return { ok: true, already: true }
  const slot = freeSlot()
  if (!slot) return { ok: false, reason: "full" }
  q.memberAdd.run(user.id, slot, user.first_name ?? "")
  // имя по умолчанию — из Telegram, если владелец не вписал его сам
  const st = hh.state
  if (!st.names?.[slot] || st.names[slot] === "Партнёр") { st.names = { ...st.names, [slot]: (user.first_name ?? "").slice(0, 20) }; q.hhUpdate.run(JSON.stringify(st)) }
  q.hhInvite.run(newCode()) // одноразовая ссылка
  return { ok: true, slot }
}

async function onUpdate(u) {
  const m = u.message
  if (!m?.text || !m.from) return
  const [cmd, payload = ""] = m.text.trim().split(/\s+/, 2)
  if (cmd !== "/start") return
  const hh = household()
  let me = q.member.get(m.from.id)
  if (!me && payload.startsWith("join_")) {
    const r = joinByCode(m.from, payload.slice(5))
    if (r.ok) {
      me = q.member.get(m.from.id)
      const owner = q.members.all().find((x) => x.tg_id !== m.from.id)
      if (owner && !r.already) say(owner.tg_id, `👋 ${esc(m.from.first_name)} теперь в вашем бюджете`)
      return say(m.chat.id, "Готово! Теперь у вас общий бюджет. Нажмите кнопку, чтобы открыть его.", { reply_markup: openButton() })
    }
    return say(m.chat.id, r.reason === "full" ? "В этом бюджете уже два участника." : "Ссылка-приглашение недействительна. Попросите прислать новую.")
  }
  if (me || !hh) {
    return say(m.chat.id, me ? "Нажмите кнопку, чтобы открыть бюджет." : "Привет! Это ваш семейный бюджет. Откройте приложение, чтобы настроить его.", { reply_markup: openButton() })
  }
  return say(m.chat.id, "Это приватный бюджет. Чтобы присоединиться, нужна ссылка-приглашение от участника.")
}

async function pollUpdates() {
  let offset = +(q.kvGet.get("offset")?.value ?? 0)
  for (;;) {
    try {
      const r = await tg("getUpdates", { offset, timeout: 50, allowed_updates: ["message"] })
      for (const u of r.result ?? []) {
        offset = u.update_id + 1
        q.kvSet.run("offset", String(offset))
        await onUpdate(u).catch((e) => console.error("update", e))
      }
      if (!r.ok) await new Promise((res) => setTimeout(res, 5000))
    } catch (e) {
      console.error("poll", e.message)
      await new Promise((res) => setTimeout(res, 5000))
    }
  }
}

async function refreshBot() {
  const me = await tg("getMe").catch((e) => { console.error("Telegram API недоступен:", e.message); return null })
  if (me?.ok && me.result?.username) botInfo = me.result
  return botInfo.username
}

async function setupBot() {
  await refreshBot()
  if (!PUBLIC_URL) return
  await tg("setChatMenuButton", { menu_button: { type: "web_app", text: "Бюджет", web_app: { url: PUBLIC_URL } } })
  await tg("setMyCommands", { commands: [{ command: "start", description: "Открыть бюджет" }] })
}

/* ---------- Напоминания ---------- */

const nowParts = () => {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false })
  const p = Object.fromEntries(f.formatToParts(new Date()).map((x) => [x.type, x.value]))
  return { date: `${p.year}-${p.month}-${p.day}`, hour: +p.hour % 24 }
}
const fmt = (n) => new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 }).format(Math.round(n))
const daysIn = (y, m) => new Date(y, m, 0).getDate()

function notifyTargets(slot) {
  return q.members.all().filter((x) => x.notify && (!slot || x.slot === slot))
}

/** Регулярные платежи — за день до списания, в 10:00. */
async function remindPayments() {
  const hh = household(); if (!hh) return
  const { date } = nowParts()
  const t = new Date(date + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() + 1)
  const y = t.getUTCFullYear(), mo = t.getUTCMonth() + 1, d = t.getUTCDate()
  for (const r of hh.state.recurring ?? []) {
    const due = Math.min(r.day, daysIn(y, mo))
    if (due !== d) continue
    const paidOn = hh.state.paid?.[r.id] // дата закрытого срока
    if (paidOn && paidOn.slice(0, 7) >= `${y}-${String(mo).padStart(2, "0")}`) continue
    if (!once(`rec:${r.id}:${y}-${mo}`)) continue
    const income = r.kind === "income"
    for (const m of notifyTargets(r.who)) {
      await say(m.tg_id, income
        ? `💰 Завтра ожидается доход: <b>${esc(r.title)}</b> — ${fmt(r.amount)} ₽`
        : `🔔 Завтра платёж: <b>${esc(r.title)}</b> — ${fmt(r.amount)} ₽`, { reply_markup: openButton(income ? "Открыть бюджет" : "Открыть и оплатить") })
    }
  }
}

/** Лимиты: предупреждаем на 90% и при превышении, один раз за месяц. */
async function checkLimits(state) {
  const { date } = nowParts()
  const month = date.slice(0, 7)
  const spent = {}
  for (const t of state.tx ?? []) if (t.type === "expense" && t.date?.startsWith(month)) spent[t.cat] = (spent[t.cat] ?? 0) + t.amount
  const catName = (id) => state.catOverrides?.[id]?.name || state.customCats?.find((c) => c.id === id)?.name || BUILTIN_NAMES[id] || id
  for (const [cat, limit] of Object.entries(state.limits ?? {})) {
    const s = spent[cat] ?? 0
    const level = s > limit ? "over" : s >= limit * 0.9 ? "90" : null
    if (!level || !once(`lim:${cat}:${month}:${level}`)) continue
    if (level === "over") once(`lim:${cat}:${month}:90`)
    const text = level === "over"
      ? `⚠️ Лимит превышен: <b>${esc(catName(cat))}</b> — ${fmt(s)} из ${fmt(limit)} ₽`
      : `🟡 Лимит почти исчерпан: <b>${esc(catName(cat))}</b> — ${fmt(s)} из ${fmt(limit)} ₽`
    for (const m of notifyTargets()) await say(m.tg_id, text)
  }
}
const BUILTIN_NAMES = { food: "Продукты", cafe: "Кафе и рестораны", transport: "Транспорт", home: "Дом и ЖКУ", telecom: "Связь и интернет", subs: "Подписки", health: "Здоровье", clothes: "Одежда", fun: "Развлечения", gifts: "Подарки", travel: "Путешествия", market: "Маркетплейсы", misc: "Другое" }

/** Чеки самозанятого: 1-го числа напоминаем о непробитых за прошлый месяц. */
async function remindReceipts() {
  const hh = household(); if (!hh) return
  const { date } = nowParts()
  if (date.slice(8) !== "01") return
  const d = new Date(date + "T12:00:00Z"); d.setUTCMonth(d.getUTCMonth() - 1)
  const prev = d.toISOString().slice(0, 7)
  const open = (hh.state.tx ?? []).filter((t) => t.cat === "lessons" && t.receipt === false && t.date.startsWith(prev))
  if (!open.length || !once(`rcpt:${prev}`)) return
  const who = open[0].who
  for (const m of notifyTargets(who)) await say(m.tg_id, `🧾 За прошлый месяц не пробито чеков: ${open.length}. Не забудьте сделать это в «Мой налог».`, { reply_markup: openButton() })
}

/** Копия базы каждую ночь (хранится 14 штук) и раз в неделю — файл владельцу в Telegram. */
async function backup() {
  const { date } = nowParts()
  if (!once(`backup:${date}`)) return
  const dir = path.join(DATA_DIR, "backups")
  const file = path.join(dir, `budget-${date}.db`)
  try { fs.rmSync(file, { force: true }); db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`) } catch (e) { console.error("backup", e.message) }
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".db")).sort()
  for (const f of files.slice(0, Math.max(0, files.length - 14))) fs.rmSync(path.join(dir, f), { force: true })
  const hh = household()
  if (hh && new Date(date + "T12:00:00Z").getUTCDay() === 0 && !NO_BOT) {
    const owner = q.members.all().find((m) => m.slot === "artem") ?? q.members.all()[0]
    if (owner) {
      const fd = new FormData()
      fd.append("chat_id", String(owner.tg_id))
      fd.append("caption", `Резервная копия бюджета за ${date}. Сохраните этот файл — по нему можно всё восстановить.`)
      fd.append("document", new Blob([JSON.stringify(hh.state)], { type: "application/json" }), `budget-${date}.json`)
      await fetch(`${API}/bot${BOT_TOKEN}/sendDocument`, { method: "POST", body: fd }).catch((e) => console.error("backup send", e.message))
    }
  }
}

async function tick() {
  const { hour } = nowParts()
  try {
    if (hour >= 10) { await remindPayments(); await remindReceipts() }
    if (hour >= 3) await backup()
  } catch (e) { console.error("tick", e) }
}

/* ---------- HTTP ---------- */

const json = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" })
  res.end(JSON.stringify(body))
}
async function readBody(req, limit = 3 * 1024 * 1024) {
  let size = 0; const chunks = []
  for await (const c of req) { size += c.length; if (size > limit) throw Object.assign(new Error("too big"), { code: 413 }); chunks.push(c) }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}
}
function sanitizeState(s) {
  const base = emptyState()
  for (const k of Object.keys(base)) if (s && k in s) base[k] = s[k]
  return base
}
function snapshot(member) {
  const hh = household()
  return { status: "member", slot: member.slot, notify: !!member.notify, version: hh.version, state: hh.state, bot: botInfo.username, members: q.members.all().length }
}

async function api(req, res, url) {
  if (url.pathname === "/api/health") return json(res, 200, { ok: true, bot: botInfo.username })
  if (url.pathname.startsWith("/api/ingest/")) return ingestRoute(req, res, url)
  const auth = checkInitData((req.headers.authorization ?? "").replace(/^tma\s+/i, ""))
  if (!auth) return json(res, 401, { error: "Откройте приложение через Telegram" })
  const { user } = auth
  let member = q.member.get(user.id)

  // первый вход: создание бюджета или вход по приглашению
  if (url.pathname === "/api/bootstrap" && req.method === "GET") {
    const hh = household()
    if (!member && hh && auth.startParam.startsWith("join_")) { joinByCode(user, auth.startParam.slice(5)); member = q.member.get(user.id) }
    if (member) return json(res, 200, snapshot(member))
    if (!hh) return json(res, 200, { status: "new", firstName: user.first_name ?? "", bot: botInfo.username })
    return json(res, 200, { status: "forbidden", bot: botInfo.username })
  }
  if (url.pathname === "/api/household" && req.method === "POST") {
    if (household()) return json(res, 409, { error: "Бюджет уже создан" })
    const body = await readBody(req)
    const st = sanitizeState(body.state)
    q.hhInsert.run(JSON.stringify(st), newCode(), new Date().toISOString())
    q.memberAdd.run(user.id, "artem", user.first_name ?? "")
    return json(res, 200, snapshot(q.member.get(user.id)))
  }
  if (!member) return json(res, 403, { error: "Нет доступа к этому бюджету" })

  if (url.pathname === "/api/state" && req.method === "GET") {
    const hh = household()
    if (+(url.searchParams.get("v") ?? -1) === hh.version) { res.writeHead(204); return res.end() }
    return json(res, 200, { version: hh.version, state: hh.state, members: q.members.all().length })
  }
  if (url.pathname === "/api/state" && req.method === "PATCH") {
    const body = await readBody(req)
    if (!validPatch(body.patch)) return json(res, 400, { error: "Некорректные данные" })
    db.exec("BEGIN IMMEDIATE")
    let hh
    try {
      hh = household()
      const next = applyPatch(hh.state, body.patch)
      q.hhUpdate.run(JSON.stringify(next))
      db.exec("COMMIT")
      hh = { ...hh, state: next, version: hh.version + 1 }
    } catch (e) { db.exec("ROLLBACK"); throw e }
    json(res, 200, { version: hh.version, state: hh.state })
    if (body.patch.tx || body.patch.limits) checkLimits(hh.state).catch((e) => console.error("limits", e))
    return
  }
  if (url.pathname === "/api/invite" && req.method === "POST") {
    if (!freeSlot()) return json(res, 409, { error: "В бюджете уже два участника" })
    const hh = household()
    const bot = botInfo.username || (await refreshBot())
    if (!bot) return json(res, 503, { error: "Бот недоступен, попробуйте позже" })
    return json(res, 200, { link: `https://t.me/${bot}?startapp=join_${hh.invite}` })
  }
  if (url.pathname === "/api/ingest" && (req.method === "GET" || req.method === "POST")) {
    let key = q.memberKey.get(user.id)?.ingest_key
    if (!key || (req.method === "POST" && url.searchParams.get("rotate") === "1")) {
      key = crypto.randomBytes(18).toString("base64url"); q.memberSetKey.run(key, user.id)
    }
    const log = q.logList.all(member.slot).map((r) => ({ at: r.at, source: r.source, text: r.text, result: r.result, ok: !!r.ok }))
    return json(res, 200, { url: `${PUBLIC_URL}/api/ingest/${key}`, log })
  }
  if (url.pathname === "/api/prefs" && req.method === "POST") {
    const body = await readBody(req)
    q.memberNotify.run(body.notify ? 1 : 0, user.id)
    return json(res, 200, { ok: true })
  }
  return json(res, 404, { error: "Не найдено" })
}

/* ---------- Автозапись из банковских уведомлений ---------- */

let rates = (() => { try { return JSON.parse(q.kvGet.get("rates")?.value ?? "null") } catch { return null } })()
async function getRates() {
  if (rates && Date.now() - rates.at < 6 * 3600e3) return rates.v
  try {
    const r = await fetch("https://www.cbr-xml-daily.ru/daily_json.js", { signal: AbortSignal.timeout(8000) })
    const j = await r.json()
    const v = {}
    for (const [code, x] of Object.entries(j.Valute ?? {})) v[code] = x.Value / x.Nominal
    if (v.EUR) { rates = { at: Date.now(), v }; q.kvSet.run("rates", JSON.stringify(rates)) }
  } catch (e) { console.error("курсы ЦБ", e.message) }
  return rates?.v ?? null
}

const firstName = (s) => String(s ?? "").trim().split(/\s+/)[0].toLowerCase().replace(/ё/g, "е").replace(/\.$/, "")
const otherSlot = (s) => (s === "artem" ? "karima" : "artem")
const fmtMoney = (n) => new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(n)

function ingestLog(slot, source, text, result, ok) {
  q.logAdd.run(Date.now(), slot, String(source ?? "").slice(0, 60), text ? String(text).slice(0, 400) : null, result, ok ? 1 : 0)
  q.logTrim.run()
}

/** Текст уведомления → операция в общем бюджете. Возвращает строку для журнала. */
async function ingest(member, text, source) {
  const slot = member.slot
  const p = parseNotification(text, source)
  if (p.kind === "ignore") { ingestLog(slot, source, p.reason.startsWith("не ") ? text : null, `Пропущено: ${p.reason}`, false); return { ok: false, result: p.reason } }
  let conv = toRub(p.amount, p.currency, null)
  if (!conv) conv = toRub(p.amount, p.currency, await getRates())
  if (!conv) { ingestLog(slot, source, text, `Не записано: нет курса ${p.currency}`, false); return { ok: false, result: "нет курса" } }

  db.exec("BEGIN IMMEDIATE")
  try {
    const hh = household()
    if (!hh) throw new Error("нет бюджета")
    const st = hh.state
    const accs = (st.accounts ?? []).filter((a) => !a.hidden && a.kind !== "savings")
    const main = (owner) => accs.find((a) => a.owner === owner)?.id ?? null
    const byBank = (owner, bankId) => {
      const b = BANKS.find((x) => x.id === bankId)
      return b ? accs.find((a) => a.owner === owner && b.acc.test(a.name))?.id ?? null : null
    }
    const myAcc = byBank(slot, p.bank?.id) ?? main(slot)
    if (!myAcc) { db.exec("ROLLBACK"); ingestLog(slot, source, text, "Не записано: добавьте в приложении хотя бы один счёт", false); return { ok: false, result: "нет счёта" } }

    const partner = otherSlot(slot)
    const names = { [slot]: st.names?.[slot] ?? member.first_name, [partner]: st.names?.[partner] }
    const party = p.party ? firstName(p.party) : null
    const isSelf = party && party === firstName(names[slot])
    const isPartner = party && names[partner] && party === firstName(names[partner])
    const bankName = p.bank?.name ?? "Банк"
    const now = Date.now()
    const date = nowParts().date
    const amount = conv.rub
    const same = (a, b) => (p.currency === "RUB" ? Math.abs(a - b) < 0.005 : Math.abs(a - b) / b < 0.03)
    const recent = (st.tx ?? []).filter((t) => t.auto && typeof t.at === "number" && now - t.at < 30 * 60e3)
    const note = p.currency !== "RUB" ? `${fmtMoney(p.amount)} ${p.currency} по курсу ЦБ ${fmtMoney(conv.rate)} ₽` : undefined

    // перевод между своими счетами или между нами двоими
    let from = null, to = null
    if (isSelf || isPartner) {
      const owner = isSelf ? slot : partner
      const other = (p.from && byBank(owner, p.from)) || (isPartner ? main(partner) : null)
      if (other && other !== myAcc) [from, to] = p.kind === "income" ? [other, myAcc] : [myAcc, other]
    }

    let tx
    if (from && to) {
      tx = { type: "transfer", cat: "transfer", account: from, to, who: p.kind === "income" && isPartner ? partner : slot, shared: false,
        title: isPartner ? (p.kind === "income" ? `Перевод от ${names[partner]}` : `Перевод: ${names[partner]}`) : "Перевод себе" }
    } else {
      const title = p.kind === "expense"
        ? p.merchant || (p.party ? `Перевод: ${p.party}` : `${bankName}: списание`)
        : p.hint === "salary" ? "Зарплата" : p.hint === "cashback" ? "Кешбэк" : p.hint === "refund" ? `Возврат${p.merchant ? `: ${p.merchant}` : ""}`
        : p.party ? (isSelf ? "Перевод себе" : `Перевод от ${p.party}`) : p.merchant || `${bankName}: пополнение`
      const g = guessCategory(title, p.kind, st.tx ?? [], (c) => c in BUILTIN_CATS || (st.customCats ?? []).some((x) => x.id === c))
      tx = { type: p.kind, cat: g.cat, account: myAcc, who: slot, shared: p.kind === "expense" ? g.shared : false, title: g.title }
    }
    tx = { id: `n${now.toString(36)}${crypto.randomBytes(2).toString("hex")}`, date, amount, ...tx, ...(note ? { note } : {}), auto: true, at: now, ah: (isSelf || isPartner) ? "own" : p.hint ?? undefined }

    // 1) то же самое уже пришло (SMS и пуш об одной покупке)
    const dup = recent.find((t) => same(t.amount, amount) && now - t.at < 3 * 60e3 &&
      ((t.type === tx.type && t.account === tx.account) ||
       (t.type === "transfer" && (t.account === tx.account || t.to === tx.account))))
    if (dup) { db.exec("ROLLBACK"); ingestLog(slot, source, text, `Повтор — уже записано: ${dup.title}`, true); return { ok: true, result: "повтор" } }
    if (tx.type === "transfer") {
      const half = recent.find((t) => same(t.amount, amount) && ((t.type === "expense" && t.account === tx.account) || (t.type === "income" && t.account === tx.to)))
      if (half) st.tx = st.tx.filter((t) => t.id !== half.id) // вторая половина того же перевода
    } else {
      // 2) списание в одном банке + зачисление в другом на ту же сумму = перевод
      const opposite = tx.type === "expense" ? "income" : "expense"
      const pair = recent.find((t) => t.type === opposite && same(t.amount, amount) && t.account !== tx.account &&
        now - t.at < 20 * 60e3 && (t.ah === "transfer" || t.ah === "own" || tx.ah === "transfer" || tx.ah === "own"))
      if (pair) {
        const [out, inc] = tx.type === "expense" ? [tx, pair] : [pair, tx]
        const ownerOf = (id) => accs.find((a) => a.id === id)?.owner
        const between = ownerOf(out.account) !== ownerOf(inc.account)
        const merged = { ...pair, type: "transfer", cat: "transfer", account: out.account, to: inc.account, who: out.who, shared: false,
          title: between ? `Перевод: ${names[ownerOf(inc.account)] ?? ""}`.trim() : "Перевод себе", ah: "own" }
        st.tx = st.tx.map((t) => (t.id === pair.id ? merged : t))
        q.hhUpdate.run(JSON.stringify(st)); db.exec("COMMIT")
        ingestLog(slot, source, text, `Перевод между счетами: ${fmtMoney(amount)} ₽`, true)
        return { ok: true, result: "перевод" }
      }
    }
    st.tx = [tx, ...(st.tx ?? [])]
    q.hhUpdate.run(JSON.stringify(st)); db.exec("COMMIT")
    const sign = tx.type === "expense" ? "−" : tx.type === "income" ? "+" : ""
    ingestLog(slot, source, null, `Записано: ${tx.title} ${sign}${fmtMoney(amount)} ₽ · ${accs.find((a) => a.id === tx.account)?.name ?? bankName}`, true)
    if (tx.type === "expense") checkLimits(st).catch((e) => console.error("limits", e))
    return { ok: true, result: tx.title }
  } catch (e) { try { db.exec("ROLLBACK") } catch { /* уже закрыта */ } throw e }
}

const BUILTIN_CATS = new Set(["food", "cafe", "transport", "home", "telecom", "subs", "health", "clothes", "fun", "gifts", "travel", "market", "misc", "lessons", "salary", "otherin", "transfer", "settle"])

async function readText(req, limit = 16384) {
  let size = 0; const chunks = []
  for await (const c of req) { size += c.length; if (size > limit) throw Object.assign(new Error("too big"), { code: 413 }); chunks.push(c) }
  return Buffer.concat(chunks).toString("utf8")
}
/** Текст уведомления из JSON, формы или простого текста — как удобнее приложению на телефоне. */
function notificationText(raw, type, url) {
  const parts = []
  if (/json/i.test(type ?? "") || /^\s*\{/.test(raw)) {
    try { const j = JSON.parse(raw); for (const k of ["app", "source", "title", "text", "message", "body", "sms"]) if (j[k]) parts.push(String(j[k])) } catch { parts.push(raw) }
  } else if (/form-urlencoded/i.test(type ?? "")) {
    const f = new URLSearchParams(raw); for (const v of f.values()) parts.push(v)
  } else parts.push(raw)
  for (const k of ["text", "t"]) if (url.searchParams.get(k)) parts.push(url.searchParams.get(k))
  return parts.join("\n").trim()
}

async function ingestRoute(req, res, url) {
  const key = url.pathname.slice("/api/ingest/".length)
  const member = key.length >= 20 ? q.memberByKey.get(key) : null
  if (!member) return json(res, 404, { error: "Ссылка недействительна. Скопируйте новую в приложении." })
  if (req.method === "GET") return json(res, 200, { ok: true, hint: "Ссылка работает. Отправляйте сюда POST с текстом уведомления." })
  if (req.method !== "POST") return json(res, 405, { error: "Нужен POST" })
  if (q.logCount.get(member.slot, Date.now() - 3600e3).n > 200) return json(res, 429, { error: "Слишком много уведомлений за час" })
  const text = notificationText(await readText(req), req.headers["content-type"], url)
  const source = url.searchParams.get("app") ?? ""
  return json(res, 200, await ingest(member, text, source))
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json" }
function serveStatic(req, res, url) {
  let p = path.normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "")
  if (p === "/" || !path.extname(p)) p = "/index.html"
  const file = path.join(WEB_DIR, p)
  if (!file.startsWith(WEB_DIR) || !fs.existsSync(file)) { res.writeHead(404); return res.end("Not found") }
  res.writeHead(200, { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "cache-control": p === "/index.html" ? "no-cache" : "public, max-age=86400" })
  fs.createReadStream(file).pipe(res)
}

const server = http.createServer(async (req, res) => {
  res.setHeader("x-content-type-options", "nosniff")
  res.setHeader("referrer-policy", "no-referrer")
  const url = new URL(req.url ?? "/", "http://localhost")
  try {
    if (url.pathname.startsWith("/api/")) return await api(req, res, url)
    return serveStatic(req, res, url)
  } catch (e) {
    console.error(e)
    if (!res.headersSent) json(res, e.code === 413 ? 413 : 500, { error: "Ошибка сервера" })
  }
})

server.listen(PORT, "127.0.0.1", async () => {
  console.log(`Наш бюджет: http://127.0.0.1:${PORT}  (${PUBLIC_URL || "без адреса"})`)
  await setupBot().catch((e) => console.error("bot setup", e.message))
  if (!NO_BOT) pollUpdates()
  setInterval(tick, 10 * 60 * 1000); tick()
})
