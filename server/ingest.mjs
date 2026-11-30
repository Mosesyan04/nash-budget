// Разбор банковских SMS и пуш-уведомлений → операция бюджета.
// Чистые функции без доступа к базе: их удобно проверять тестами (server/ingest.test.mjs).

/* ---------- Банки ---------- */

export const BANKS = [
  { id: "sber", name: "Сбер", re: /сбер|sber|^900$|\b900\b|mir-\d{4}|ecmc\d{4}|visa\d{4}|сч[её]т\d{4}/i, acc: /сбер|sber/i },
  { id: "tbank", name: "Т-Банк", re: /т-?банк|t-?bank|тинькофф|tinkoff/i, acc: /т-?банк|t-?bank|тинькофф|tinkoff/i },
  { id: "vtb", name: "ВТБ", re: /втб|vtb/i, acc: /втб|vtb/i },
  { id: "altyn", name: "Алтын Банк", re: /алтын|altyn/i, acc: /алтын|altyn/i },
  { id: "revolut", name: "Revolut", re: /revolut|револют/i, acc: /revolut|револют/i },
  { id: "alfa", name: "Альфа-Банк", re: /альфа|alfa/i, acc: /альфа|alfa/i },
  { id: "ozon", name: "Озон Банк", re: /озон банк|ozon bank/i, acc: /озон|ozon/i },
  { id: "yandex", name: "Яндекс Банк", re: /яндекс банк|yandex bank/i, acc: /яндекс|yandex/i },
]
/** Банк по тексту; источник (имя приложения или номер) проверяем первым. */
export function detectBank(text, source = "") {
  for (const s of [source, text]) for (const b of BANKS) if (s && b.re.test(s)) return b
  return null
}

/* ---------- Суммы ---------- */

const CUR = [
  [/^(₽|р\.?|руб\.?|rub|rur)$/i, "RUB"], [/^(€|eur)$/i, "EUR"], [/^(\$|usd)$/i, "USD"],
  [/^(₸|kzt|тг\.?|тенге)$/i, "KZT"], [/^(£|gbp)$/i, "GBP"], [/^(chf)$/i, "CHF"], [/^(cny|¥|юаней)$/i, "CNY"],
  [/^(try|₺)$/i, "TRY"], [/^(aed)$/i, "AED"], [/^(gel|₾)$/i, "GEL"], [/^(amd|֏)$/i, "AMD"], [/^(byn)$/i, "BYN"],
]
const curCode = (s) => { for (const [re, c] of CUR) if (re.test(s.trim())) return c; return null }
const CUR_SRC = "₽|р\\.?|руб\\.?|RUB|RUR|€|EUR|\\$|USD|₸|KZT|тг\\.?|тенге|£|GBP|CHF|CNY|¥|юаней|TRY|₺|AED|GEL|₾|AMD|֏|BYN"
const NUM_SRC = "\\d{1,3}(?:[ \\u00a0\\u202f\\u2009]\\d{3})+(?:[.,]\\d{1,2})?|\\d+(?:[.,]\\d{1,2})?"
// «1 250,50 ₽», «1250р», «€12.50», «RUB 1 000», «+5000р»
const AMOUNT_RE = new RegExp(
  `([+−-]?)\\s?(?:(${CUR_SRC})\\s?(${NUM_SRC})|(${NUM_SRC})\\s?(${CUR_SRC})(?![a-zа-яё]))`, "giu")
const toNum = (s) => {
  let t = s.replace(/[    ]/g, "")
  // «12.500» — это 12 500 только если после точки ровно три цифры; здесь такого не бывает, т.к. дробь ≤ 2 знаков
  return parseFloat(t.replace(",", "."))
}

/** Всё, что после слов «Баланс/Доступно/Остаток», — это остаток, а не сумма операции. */
const BALANCE_RE = /(баланс|доступно|остаток|осталось|балансе|balance|available|қалдық|қолжетімді)/i
export function cutBalance(text) {
  const m = BALANCE_RE.exec(text)
  return m ? text.slice(0, m.index) : text
}

export function findAmount(text) {
  AMOUNT_RE.lastIndex = 0
  const m = AMOUNT_RE.exec(text)
  if (!m) return null
  const num = m[3] ?? m[4], cur = m[2] ?? m[5]
  const amount = toNum(num)
  if (!(amount > 0) || amount > 50_000_000) return null
  return { amount, currency: curCode(cur) ?? "RUB", plus: m[1] === "+", index: m.index, end: m.index + m[0].length }
}

/* ---------- Тип операции ---------- */

const L = "(?<![\\p{L}\\d])" // начало слова (\\b в JS не работает с кириллицей)
const HARD_IGNORE_RE = new RegExp(`(${L}код(?![\\p{L}])|${L}code\\b|парол|не сообщайте|никому не|отказ|отклон|недостаточно|declined|failed|not enough|одноразов|подтвердите|ожидается списание|будет списан|предстоящ)`, "iu")
const SOFT_IGNORE_RE = /(вход в|вход выполнен|войти|заблокир|разблокир|кредит одобрен|предодобрен|акци[яи]|скидк|кешб[эе]к до|кэшб[эе]к до|бонус до|выгод|заявк|задолженност|напомина|подключите|оформите|изменен лимит)/i
const INCOME_RE = /(зачисл|поступ|пополн|входящ|получен|получили|вам перевел|вам отправил|возврат|refund|received|money added|top[- ]?up|added to|salary|зарплат|аванс|кешб[эе]к|кэшб[эе]к|cashback|проценты на остаток|начислен|толықтыру|түсті|аударым келді)/i
const EXPENSE_RE = /(покупк|оплат|списан|снят|выдача|перевод|отправлен|отправили|платеж|платёж|paid|payment|spent|purchase|withdraw|card transaction|сатып|төлем|аудару|шешу)/i

/** Кто прислал/кому ушло: «от Иван И.», «from John», «Получатель: …». */
const NAME = "([A-ZА-ЯЁ][A-Za-zА-Яа-яЁё-]+(?:\\s+[A-ZА-ЯЁ][A-Za-zА-Яа-яЁё-]*\\.?)?)"
export function counterparty(text) {
  const m = new RegExp(`(?:${L}от|\\bfrom|отправитель:?)\\s+${NAME}`, "u").exec(text)
    ?? new RegExp(`(?:получател[ья]:?|кому:?|\\bto)\\s+${NAME}`, "u").exec(text)
  return m ? m[1].trim().replace(/\.$/, ".") : null
}
/** «Перевод из Т-Банк» / «с карты ВТБ» — откуда пришли деньги. */
export function fromBank(text) {
  const m = new RegExp(`(?:${L}из|${L}с карты|${L}со сч[её]та|\\bfrom)\\s+([^\\s,.;]+(?:[ -][^\\s,.;]+)?)`, "iu").exec(text)
  if (!m) return null
  const b = detectBank(m[1])
  return b ? b.id : null
}

/* ---------- Название получателя ---------- */

const NOISE_RE = /(?<![\p{L}\d])(mir|visa|ecmc|mc|maestro|карта|карты|карте|card|сч[её]т|счет|счета|account|на сч[её]т|rub|rur|eur|kzt)[-*\s]*\d{0,4}(?![\p{L}])|\*\d{2,4}|\b\d{2}:\d{2}\b|\d{4,}|(?<![\p{L}])(rus|ru|moskva|moscow|g\.?\s?moskva)(?![\p{L}])/giu
const TYPE_WORDS_RE = /(?<![\p{L}])(покупка|покупки|оплата|оплачено|списание|снятие|перевод|входящий|исходящий|зачисление|поступление|пополнение|платёж|платеж|payment|paid|purchase|сатып алу|төлем|вам|на|за|зарплаты|зарплата|кешб[эе]к|кэшб[эе]к|начислен|получен|received)(?![\p{L}])/giu
const JUNK_RE = /^(из\s|you\b|за\s|на\s|от\s|from\s|to\s|по\s|ноябрь|декабрь|январь|счет|счёт)/i
function cleanMerchant(s) {
  let t = s.replace(NOISE_RE, " ")
    .replace(/^[\s,.:;—–-]+/, "")
    .replace(/^(на|в|во|at|in|у|магазин[еа]?)\s+/i, "")
    .split(/(?<=[a-zа-яё0-9)])\.\s|[;,]\s|\s—\s|\n/i)[0]
    .replace(/[\s.,:;—–-]+$/, "")
    .replace(/\s{2,}/g, " ").trim()
  if (!/[a-zа-яё]{2,}/i.test(t) || JUNK_RE.test(t)) return ""
  // PYATEROCHKA 1234 → Pyaterochka
  if (t === t.toUpperCase() && /[A-ZА-ЯЁ]{3,}/.test(t)) t = t.toLowerCase().replace(/(^|[\s"«(-])([a-zа-яё])/g, (_, a, b) => a + b.toUpperCase())
  return t.slice(0, 40)
}

/* ---------- Категории по названию ---------- */

const KNOWN = [
  [/пят[её]роч|pyaterochka|5ka/i, "Пятёрочка", "food"], [/магнит|magnit/i, "Магнит", "food"],
  [/перекр[её]ст|perekrest/i, "Перекрёсток", "food"], [/вкусвилл|vkusvill/i, "ВкусВилл", "food"],
  [/лента|lenta/i, "Лента", "food"], [/ашан|auchan/i, "Ашан", "food"], [/дикси|dixy/i, "Дикси", "food"],
  [/самокат|samokat/i, "Самокат", "food"], [/metro c&c|метро кэш/i, "METRO", "food"], [/чижик|chizhik/i, "Чижик", "food"],
  [/fix ?price|фикс прайс/i, "Fix Price", "home"], [/светофор/i, "Светофор", "food"], [/billa|lidl|aldi|rewe|edeka|tesco|sainsbury|carrefour|conad|coop|esselunga|spar\b/i, null, "food"],
  [/яндекс ?еда|yandex ?eda|eda\.yandex|delivery club|деливери/i, "Яндекс Еда", "cafe"],
  [/кофе|coffee|cafe|кафе|ресторан|restoran|restaurant|бургер|burger|kfc|rostic|вкусно|vkusno|шоколадниц|starbucks|costa|макдон|mcdonald|додо|dodo|пицц|pizza|суши|sushi|bar\b|бар\b|pub|bistro|бистро|столов|teremok|теремок|tanuki|тануки/i, null, "cafe"],
  [/яндекс ?(go|такси)|yandex ?(go|taxi)|uber|bolt|ситимобил|такси|taxi/i, "Такси", "transport"],
  [/метро|metro|mosmetro|тройка|troika|мцд|ржд|rzd|аэроэкспресс|transport|транспорт|автобус|bus|tram/i, null, "transport"],
  [/азс|azs|лукойл|lukoil|газпромнефть|gazprom ?neft|роснефть|rosneft|shell|татнефть|tatneft|bp\b|esso|eni\b|q8/i, null, "transport"],
  [/ozon|озон/i, "Ozon", "market"], [/wildberries|вайлдберриз|\bwb\b/i, "Wildberries", "market"], [/яндекс ?маркет|yandex ?market/i, "Яндекс Маркет", "market"],
  [/aliexpress|алиэкспресс|amazon|авито|avito|мегамаркет|megamarket/i, null, "market"],
  [/аптек|apteka|pharma|farmac|здрав|клиник|clinic|стоматол|dental|медси|medsi|инвитро|invitro|гемотест/i, null, "health"],
  [/мтс\b|mts\b|билайн|beeline|мегафон|megafon|теле2|tele2|\bt2\b|yota|йота|ростелеком|rostelecom|интернет|internet|мобильная связь|vodafone|tim\b|wind ?tre|iliad/i, null, "telecom"],
  [/яндекс ?плюс|yandex ?plus|кинопоиск|kinopoisk|ivi|okko|spotify|netflix|apple\.com|itunes|google|youtube|telegram premium|chatgpt|openai|anthropic|claude|vk ?музык|boom|подписк/i, null, "subs"],
  [/жкх|жку|жку|коммунал|мосэнерго|энергосбыт|водоканал|газ\b|квартплат|аренд|ikea|леруа|leroy|obi\b|hoff|zara home|h&m home/i, null, "home"],
  [/zara|h&m|uniqlo|lamoda|ламода|спортмастер|sportmaster|befree|gloria jeans|глория|ostin|остин|decathlon/i, null, "clothes"],
  [/кино|cinema|театр|theatre|museum|музей|концерт|ticket|билет|steam|playstation|xbox|nintendo/i, null, "fun"],
  [/aviasales|авиасейлс|аэрофлот|aeroflot|s7|победа|pobeda|ryanair|easyjet|wizz|booking|airbnb|hotel|отел|гостиниц|островок|ostrovok|туту|tutu/i, null, "travel"],
]
const normTitle = (s) => s.toLowerCase().replace(/ё/g, "е").replace(/[^a-zа-я0-9]+/g, "")

/** Категория и общий/личный — как в прошлый раз для того же названия, иначе по справочнику. */
export function guessCategory(title, kind, history, catsExist) {
  const key = normTitle(title)
  if (key) {
    const prev = history.find((t) => t.type === kind && normTitle(t.title) === key && catsExist(t.cat))
    if (prev) return { cat: prev.cat, shared: prev.shared, title: prev.title }
  }
  if (kind === "expense") {
    for (const [re, nice, cat] of KNOWN) if (re.test(title)) return { cat, shared: true, title: nice ?? title }
    return { cat: "misc", shared: true, title }
  }
  if (/зарплат|salary|аванс|заработн/i.test(title)) return { cat: "salary", shared: false, title: "Зарплата" }
  return { cat: "otherin", shared: false, title }
}

/* ---------- Главное: текст уведомления → черновик операции ---------- */

/**
 * @returns {{ kind: "ignore", reason: string } |
 *   { kind: "expense"|"income", amount: number, currency: string, merchant: string, bank: object|null,
 *     party: string|null, from: string|null, raw: string }}
 */
export function parseNotification(input, source = "") {
  const raw = String(input ?? "").replace(/\r/g, "").replace(/[ \t]+/g, " ").trim().slice(0, 2000)
  if (!raw) return { kind: "ignore", reason: "пустое уведомление" }
  if (HARD_IGNORE_RE.test(raw)) return { kind: "ignore", reason: "код, отказ или предупреждение — не операция" }
  if (SOFT_IGNORE_RE.test(raw) && !/(покупк|оплат|списан|зачисл|поступ|перевод|пополн)[^.!]*\d/i.test(raw)) {
    return { kind: "ignore", reason: "реклама или служебное сообщение" }
  }
  const body = cutBalance(raw)
  const am = findAmount(body)
  if (!am) return { kind: "ignore", reason: "не нашёл сумму" }

  const income = INCOME_RE.test(body) || am.plus
    || (/перевод/i.test(body) && new RegExp(`(${L}от\\s|${L}из\\s|\\bfrom\\s)`, "iu").test(body))
  const expense = EXPENSE_RE.test(body) || /^[−-]/.test(body.slice(am.index).trim())
  if (!income && !expense) {
    // «€12.50 at Starbucks» — Revolut пишет без глагола
    if (/\bat\s/i.test(body.slice(am.end))) return finish("expense")
    return { kind: "ignore", reason: "не понял, списание это или зачисление" }
  }
  return finish(income ? "income" : "expense")

  function finish(kind) {
    const after = cleanMerchant(body.slice(am.end))
    const before = cleanMerchant(body.slice(0, am.index).replace(TYPE_WORDS_RE, " "))
    let party = counterparty(body)
    let merchant = after || before
    // «Перевод 1 000 ₽. Карима Х.» — это человек, а не магазин
    if (!party && /перевод/i.test(body) && /^[A-ZА-ЯЁ][a-zа-яё]+\s[A-ZА-ЯЁ]\.?$/u.test(merchant)) party = merchant
    if (party && (!merchant || merchant.startsWith(party.split(" ")[0]))) merchant = ""
    const hint = /зарплат|заработн|salary|аванс/i.test(body) ? "salary" : /кешб[эе]к|кэшб[эе]к|cashback/i.test(body) ? "cashback"
      : /возврат|refund/i.test(body) ? "refund" : /перевод|transfer|received|from\s/i.test(body) ? "transfer" : null
    return { kind, amount: am.amount, currency: am.currency, merchant, bank: detectBank(raw, source), party, from: fromBank(body), hint, raw }
  }
}

/* ---------- Курс валют ---------- */

/** amount в валюте → рубли по курсу ЦБ (rates: { EUR: 98.1, KZT: 0.19, … } за 1 единицу). */
export function toRub(amount, currency, rates) {
  if (currency === "RUB") return { rub: Math.round(amount * 100) / 100, rate: 1 }
  const r = rates?.[currency]
  if (!r) return null
  return { rub: Math.round(amount * r * 100) / 100, rate: r }
}
