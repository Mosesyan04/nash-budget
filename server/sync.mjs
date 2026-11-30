// Слияние изменений: клиент присылает «патч» — что добавлено, изменено и удалено.
// Сервер применяет его к своей последней версии, поэтому одновременные правки
// двух людей в разных операциях не затирают друг друга.

export const COLLECTIONS = ["tx", "goals", "accounts", "recurring", "customCats"]
export const MAPS = ["limits", "catOverrides", "paid", "names", "tints"]
export const SCALARS = ["monthBudget", "split"]

export function emptyState() {
  return {
    tx: [], goals: [], accounts: [], recurring: [], customCats: [],
    limits: {}, catOverrides: {}, paid: {}, names: {}, tints: {},
    monthBudget: 0, split: false,
  }
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

export function diff(prev, next) {
  const patch = {}
  for (const k of COLLECTIONS) {
    const p = new Map((prev[k] ?? []).map((x) => [x.id, x]))
    const n = new Map((next[k] ?? []).map((x) => [x.id, x]))
    const upsert = [...n.values()].filter((x) => !p.has(x.id) || !same(p.get(x.id), x))
    const del = [...p.keys()].filter((id) => !n.has(id))
    if (upsert.length || del.length) patch[k] = { upsert, del }
  }
  for (const k of MAPS) {
    const p = prev[k] ?? {}, n = next[k] ?? {}
    const set = {}
    for (const key of Object.keys(n)) if (!same(p[key], n[key])) set[key] = n[key]
    const del = Object.keys(p).filter((key) => !(key in n))
    if (Object.keys(set).length || del.length) patch[k] = { set, del }
  }
  for (const k of SCALARS) if (!same(prev[k], next[k])) patch[k] = { value: next[k] }
  return patch
}

export const isEmptyPatch = (p) => !p || Object.keys(p).length === 0

export function applyPatch(state, patch) {
  const s = { ...emptyState(), ...state }
  for (const k of COLLECTIONS) {
    const c = patch?.[k]
    if (!c) continue
    const del = new Set(c.del ?? [])
    const up = new Map((c.upsert ?? []).map((x) => [x.id, x]))
    const out = []
    for (const x of s[k]) {
      if (del.has(x.id)) continue
      if (up.has(x.id)) { out.push(up.get(x.id)); up.delete(x.id) } else out.push(x)
    }
    out.push(...up.values())
    s[k] = out
  }
  for (const k of MAPS) {
    const m = patch?.[k]
    if (!m) continue
    const o = { ...(s[k] ?? {}) }
    for (const key of m.del ?? []) delete o[key]
    Object.assign(o, m.set ?? {})
    s[k] = o
  }
  for (const k of SCALARS) if (patch?.[k]) s[k] = patch[k].value
  return s
}

/** Проверка формы патча, чтобы в базу не попало ничего лишнего. */
export function validPatch(p) {
  if (!p || typeof p !== "object" || Array.isArray(p)) return false
  for (const [k, v] of Object.entries(p)) {
    if (COLLECTIONS.includes(k)) {
      if (!Array.isArray(v.upsert ?? []) || !Array.isArray(v.del ?? [])) return false
      if ((v.upsert ?? []).some((x) => !x || typeof x.id !== "string" || x.id.length > 64)) return false
    } else if (MAPS.includes(k)) {
      if (typeof (v.set ?? {}) !== "object" || !Array.isArray(v.del ?? [])) return false
    } else if (SCALARS.includes(k)) {
      if (!("value" in v)) return false
    } else return false
  }
  return true
}
