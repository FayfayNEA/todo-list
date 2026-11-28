import {
  authorize, accountFor, getState, putState, getInbox, putInbox, newId, readBody,
  mayOpen, workOnly, followerMaySee,
} from './_lib.js';
import { notionReady, syncMarked, pullFromNotion } from './_notion.js';
import { linearReady, pullFromLinear, pushDoneToLinear } from './_linear.js';
import { applyPatch, isEmptyPatch } from '../engine/patch.js';

// GET  /api/sync[?uid=]  -> drains the agent inbox into the day map, returns the whole state
// PUT  /api/sync[?uid=]  -> replaces stored state with the posted { days, backlog, ideas, quotes, manifesto, checkins }
//
// `uid` opens somebody else's board, and only one they handed over. A guest reads the
// work half of it and nothing else, and cannot write to it at all: what they can do is
// leave a note on it, which is /api/comments. The filtering lives here rather than in the
// page, so a borrowed token can't reach past it either.

function storedIdeas(state) {
  if (Array.isArray(state && state.ideas)) return state.ideas;
  if (Array.isArray(state && state.likes)) return state.likes;
  return [];
}
function storedQuotes(state) {
  return Array.isArray(state && state.quotes) ? state.quotes : [];
}
function storedManifesto(state) {
  return Array.isArray(state && state.manifesto) ? state.manifesto : [];
}
const isMap = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
function storedCheckins(state) {
  return isMap(state && state.checkins) ? state.checkins : {};
}
// Turn a whole posted copy into "add only what's missing".
function wholeCopyAsAdditions(current, body) {
  const patch = { lists: {}, checkins: { set: {}, del: [] } };
  const addMissing = (key, have, sent) => {
    if (!Array.isArray(sent)) return;
    const known = new Set((have || []).map((i) => i && i.id));
    for (const id of Object.keys(current.gone || {})) known.add(id);
    const up = sent.filter((i) => i && i.id != null && !known.has(i.id)).map((i) => ({ id: i.id, item: i }));
    if (up.length) patch.lists[key] = { up, del: [] };
  };
  for (const k of ['backlog', 'ideas', 'quotes', 'manifesto']) addMissing(k, current[k], body[k]);
  const days = body.days && typeof body.days === 'object' ? body.days : {};
  for (const d of Object.keys(days)) addMissing('days/' + d, current.days[d], days[d]);
  if (isMap(body.checkins)) {
    for (const [d, v] of Object.entries(body.checkins)) if (!(d in current.checkins)) patch.checkins.set[d] = v;
  }
  return patch;
}

export default async function handler(req, res) {
  const auth = authorize(req);
  if (!auth) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }

  const asked = (req.query && (req.query.uid || req.query.u)) || '';
  const uid = asked ? String(asked) : auth.userId;
  const guest = uid !== auth.userId;
  // Someone who shows their stickers but not their day can still be looked at: the board
  // opens with its arrangement and an empty list.
  const dayVisible = !guest || (await mayOpen(auth, uid));
  if (!dayVisible && !(await followerMaySee(auth.userId, uid, 'showStickers'))) {
    // Same answer whether the board doesn't exist or simply wasn't shared.
    res.status(403).json({ error: 'that board has not been shared with you' });
    return;
  }
  if (!dayVisible && req.method === 'GET') {
    res.status(200).json({ ...workOnly({}), account: accountFor(auth), board: { uid, guest: true } });
    return;
  }

  try {
    if (req.method === 'GET') {
      const state = await getState(uid);

      // Notion fills this list as well as reading from it: priorities the team put on
      // the board become Backlog rows, and open Backlog rows become tasks here. It goes
      // through the same queue the agent API uses, so there is one path into a day. A
      // guest is looking at somebody else's board and never sets any of it going.
      // Linear is read the same way, and directly: the mirror that copies it into Notion
      // only carries what somebody else filed, so work raised from here never came back.
      let pulled;
      let fromLinear;
      if (!guest) {
        const queued = [];
        if (notionReady()) {
          try {
            pulled = await pullFromNotion(uid, state);
            queued.push(...(pulled.items || []));
          } catch (e) {
            console.error('notion pull', e);
            pulled = { configured: true, failed: 1, errors: [String((e && e.message) || e)] };
          }
        }
        if (linearReady()) {
          try {
            fromLinear = await pullFromLinear(uid, state);
            queued.push(...(fromLinear.items || []));
          } catch (e) {
            console.error('linear pull', e);
            fromLinear = { configured: true, failed: 1, errors: [String((e && e.message) || e)] };
          }
        }
        // One write, so two sources cannot race each other into the same queue.
        if (queued.length) await putInbox(uid, (await getInbox(uid)).concat(queued));
      }

      const inbox = await getInbox(uid);

      if (Array.isArray(inbox) && inbox.length) {
        state.days = state.days || {};
        for (const entry of inbox) {
          if (!entry || !entry.text) continue;
          const date = entry.date || new Date().toISOString().slice(0, 10);
          if (!state.days[date]) state.days[date] = [];
          state.days[date].push({
            id: newId(),
            text: String(entry.text).slice(0, 500),
            done: false,
            category: entry.category === 'personal' ? 'personal' : 'work',
            addedAt: entry.at || new Date().toISOString(),
          });
        }
        await putState(uid, state);
        await putInbox(uid, []);
      }

      if (guest) {
        res.status(200).json({ ...workOnly(state), account: accountFor(auth), board: { uid, guest: true } });
        return;
      }

      res.status(200).json({
        days: state.days || {},
        backlog: state.backlog || [],
        // `likes` was this list's original key; read it forward so nothing is lost.
        ideas: storedIdeas(state),
        quotes: storedQuotes(state),
        manifesto: storedManifesto(state),
        checkins: storedCheckins(state),
        // Only worth saying when it actually did something; a skipped pull is noise.
        ...(pulled && !pulled.skipped && pulled.configured ? { notion: pulled } : {}),
        ...(fromLinear && !fromLinear.skipped && fromLinear.configured ? { linear: fromLinear } : {}),
        // Who this token belongs to: the app shows it, and uses it to tell whose
        // board it is looking at.
        account: accountFor(auth),
        board: { uid, guest: false },
      });
      return;
    }

    if (req.method === 'PUT' || req.method === 'POST') {
      if (guest) {
        // Only the owner rearranges their own day. A guest who wants something moved says
        // so in a comment.
        res.status(403).json({ error: 'this board is read-only, leave a note instead' });
        return;
      }

      const body = await readBody(req);
      // A save is a list of changes, applied to the list as it stands now, so a device
      // holding an old copy can't put the old copy back. See engine/patch.js.
      const stored = await getState(uid);
      const current = {
        days: (stored && typeof stored.days === 'object' && stored.days) || {},
        backlog: (stored && stored.backlog) || [],
        ideas: storedIdeas(stored),
        quotes: storedQuotes(stored),
        manifesto: storedManifesto(stored),
        checkins: storedCheckins(stored),
        gone: (stored && isMap(stored.gone)) ? stored.gone : {},
      };
      if (body && body.patch) {
        if (!isEmptyPatch(body.patch)) applyPatch(current, body.patch, { track: true, now: Date.now() });
      } else {
        // A page from before saves were changes sends its whole copy. It may be days old,
        // so it only adds what it has that isn't stored; it never replaces or removes
        // anything. Its tab reloads itself onto the new page shortly after.
        applyPatch(current, wholeCopyAsAdditions(current, body || {}));
      }
      // What was deleted is remembered for two months, which is longer than any device
      // sits on an old copy; a list of ids, so it stays small.
      const cutoff = Date.now() - 60 * 86400000;
      for (const [id, t] of Object.entries(current.gone)) if (t !== 1 && t < cutoff) delete current.gone[id];
      await putState(uid, current);
      const { days, backlog } = current;
      // Starred work tasks go on to Notion. The save has already happened by this point
      // and nothing here is allowed to undo it: a Notion outage shows up as a line in
      // the response, never as a list that failed to save.
      let notion;
      if (notionReady()) {
        try {
          notion = await syncMarked(uid, { days, backlog });
        } catch (e) {
          console.error('notion sync', e);
          notion = { configured: true, failed: 1, errors: [String(e.message || e)] };
        }
      }
      // Ticking off a task that came from Linear closes the issue it came from. Same
      // rule as Notion: the save already happened and nothing here may undo it.
      let linear;
      if (linearReady()) {
        try {
          linear = await pushDoneToLinear(uid, { days, backlog });
        } catch (e) {
          console.error('linear close', e);
          linear = { configured: true, failed: 1, errors: [String((e && e.message) || e)] };
        }
      }
      // The list as it now stands, so the device that saved can show what everyone else
      // did in the meantime without asking again.
      const { gone, ...shown } = current;
      res.status(200).json({ ok: true, state: shown, ...(notion ? { notion } : {}), ...(linear ? { linear } : {}) });
      return;
    }

    res.setHeader('Allow', 'GET, PUT');
    res.status(405).json({ error: 'method not allowed' });
  } catch (e) {
    console.error('sync error', e);
    res.status(500).json({ error: 'server error' });
  }
}
