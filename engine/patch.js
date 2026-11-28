// Saving as a list of changes rather than the whole list.
//
// Each device remembers the last copy the server gave it. To save, it works out what it
// actually changed since then (this task ticked, that one deleted, this one moved to
// Friday) and sends only that. The server applies it to the list as it stands now, so a
// phone holding a days-old copy can only add what was done on the phone; it can't put
// back the old version of everything else.
//
// The same two functions run in the page and on the server, so the two can't disagree
// about what a change means. Pure: no storage, no clock.

const LISTS = ['backlog', 'ideas', 'quotes', 'manifesto'];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

// Every list in a state, by key: "backlog", "ideas"... and "days/2026-11-28".
function listsOf(state) {
  const out = {};
  const s = state || {};
  for (const k of LISTS) out[k] = Array.isArray(s[k]) ? s[k] : [];
  const days = s.days && typeof s.days === 'object' ? s.days : {};
  for (const d of Object.keys(days)) out['days/' + d] = Array.isArray(days[d]) ? days[d] : [];
  return out;
}

// What changed from `base` to `cur`. Items are compared field by field, so ticking a task
// sends { done, doneAt } and nothing else about it: a different device that renamed the
// same task doesn't lose the new name.
export function diffState(base, cur) {
  const patch = { lists: {}, checkins: { set: {}, del: [] } };
  const B = listsOf(base), C = listsOf(cur);
  for (const key of new Set([...Object.keys(B), ...Object.keys(C)])) {
    const b = B[key] || [], c = C[key] || [];
    const bMap = new Map(b.filter(Boolean).map((i) => [i.id, i]));
    const cMap = new Map(c.filter(Boolean).map((i) => [i.id, i]));
    const up = [];
    for (const item of c) {
      if (!item || item.id == null) continue;
      const was = bMap.get(item.id);
      if (!was) { up.push({ id: item.id, item: clone(item) }); continue; }
      if (same(was, item)) continue;
      const set = {}, unset = [];
      for (const f of Object.keys(item)) if (!same(was[f], item[f])) set[f] = clone(item[f]);
      for (const f of Object.keys(was)) if (!(f in item)) unset.push(f);
      up.push({ id: item.id, set, unset });
    }
    const del = [...bMap.keys()].filter((id) => !cMap.has(id));
    // Order only goes when it actually changed: the ids this device knew, minus the ones
    // it deleted, no longer come out in the same sequence, or something new was put in
    // somewhere other than the end.
    const bOrder = b.filter(Boolean).map((i) => i.id).filter((id) => cMap.has(id));
    const cOrder = c.filter(Boolean).map((i) => i.id);
    const cKnown = cOrder.filter((id) => bMap.has(id));
    const appendedOnly = same(cOrder.slice(0, cKnown.length), cKnown);
    const order = same(bOrder, cKnown) && appendedOnly ? undefined : cOrder;
    if (up.length || del.length || order) patch.lists[key] = { up, del, ...(order ? { order } : {}) };
  }
  const bc = (base && base.checkins) || {}, cc = (cur && cur.checkins) || {};
  for (const d of Object.keys(cc)) if (!same(bc[d], cc[d])) patch.checkins.set[d] = clone(cc[d]);
  for (const d of Object.keys(bc)) if (!(d in cc)) patch.checkins.del.push(d);
  return patch;
}

export function isEmptyPatch(p) {
  return !p || (!Object.keys(p.lists || {}).length
    && !Object.keys((p.checkins && p.checkins.set) || {}).length
    && !((p.checkins && p.checkins.del) || []).length);
}

// Apply a patch to a state, in place, and return it. Safe to apply twice.
//   - a change to a task that no longer exists here (deleted on another device) is dropped
//   - a new task replaces one with the same id (two devices rolling the same task forward)
//   - order puts the sent ids first, in that order; anything only this side has keeps its
//     place after them
// With opts.track (the server), deleted ids are remembered in state.gone, so a device
// still holding one can't add it back. A task moved between lists is a delete in one and
// an add in the other within the same patch, and isn't remembered as deleted.
export function applyPatch(state, patch, opts = {}) {
  const s = state && typeof state === 'object' ? state : {};
  if (!s.days || typeof s.days !== 'object') s.days = {};
  for (const k of LISTS) if (!Array.isArray(s[k])) s[k] = [];
  if (!s.checkins || typeof s.checkins !== 'object' || Array.isArray(s.checkins)) s.checkins = {};
  if (!patch || typeof patch !== 'object') return s;
  if (opts.track && (!s.gone || typeof s.gone !== 'object')) s.gone = {};
  const gone = s.gone && typeof s.gone === 'object' ? s.gone : null;

  const listsPatch = patch.lists && typeof patch.lists === 'object' ? patch.lists : {};
  const addedHere = new Set();
  for (const p of Object.values(listsPatch)) {
    for (const u of (p && Array.isArray(p.up) ? p.up : [])) if (u && u.item) addedHere.add(u.id);
  }
  for (const key of Object.keys(listsPatch)) {
    const p = listsPatch[key] || {};
    let arr;
    if (key.startsWith('days/')) {
      const d = key.slice(5);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
      arr = Array.isArray(s.days[d]) ? s.days[d] : (s.days[d] = []);
    } else if (LISTS.includes(key)) {
      arr = s[key];
    } else continue;

    const del = new Set(Array.isArray(p.del) ? p.del : []);
    if (opts.track) for (const id of del) if (!addedHere.has(id)) gone[id] = opts.now || 1;
    let next = arr.filter((i) => i && !del.has(i.id));
    for (const u of Array.isArray(p.up) ? p.up : []) {
      if (!u || u.id == null) continue;
      const at = next.findIndex((i) => i.id === u.id);
      if (u.item && typeof u.item === 'object') {
        if (gone && gone[u.id]) continue;              // deleted on another device
        const item = clone({ ...u.item, id: u.id });
        if (at >= 0) next[at] = item; else next.push(item);
      } else if (at >= 0) {
        const item = { ...next[at] };
        for (const [f, v] of Object.entries(u.set || {})) { if (f !== 'id') item[f] = clone(v); }
        for (const f of Array.isArray(u.unset) ? u.unset : []) { if (f !== 'id') delete item[f]; }
        next[at] = item;
      }
    }
    if (Array.isArray(p.order)) {
      const rank = new Map(p.order.map((id, i) => [id, i]));
      const placed = next.filter((i) => rank.has(i.id)).sort((a, b) => rank.get(a.id) - rank.get(b.id));
      const rest = next.filter((i) => !rank.has(i.id));
      next = [...placed, ...rest];
    }
    if (key.startsWith('days/')) s.days[key.slice(5)] = next; else s[key] = next;
  }

  const c = patch.checkins || {};
  for (const [d, v] of Object.entries(c.set || {})) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && v && typeof v === 'object') s.checkins[d] = clone(v);
  }
  for (const d of Array.isArray(c.del) ? c.del : []) delete s.checkins[d];
  return s;
}
