import {
  authorize, getProfiles, putProfiles, getFollows, putFollows, getStickers, putStickers,
  followerMaySee, getState, readBody, getAsks, putAsks, getSessions, putSessions, newId,
  getPins, putPins, getPhoto, putPhoto, moodsOf,
} from './_lib.js';

// GET  /api/people[?today=]            -> your profile, requests, followers, following (with today's mood)
// GET  /api/people?q=name              -> people whose name matches
// GET  /api/people?group=1&date=       -> the work day of everyone you follow who shows it
// GET  /api/people?assigned=1&date=    -> tasks people in your group put your name on, for that day
// GET  /api/people?stickers=<uid>      -> someone's sticker board, if they show it to you
// GET  /api/people?look=<uid>          -> their colours, title and background (yours with your own id)
// PUT  /api/people { name?, showDay?, showStickers?, stickers?, pins?, photo?, theme? }
// POST /api/people { action: follow | unfollow | approve | deny | remove, uid }
// POST /api/people { action: ask, uid, date, text, kind? }   ask to add to their day, or (kind: collab) to work on something together
// POST /api/people { action: ask_done, id }                  you added it, or said no
// POST /api/people { action: session_new, uids, task: { id?, text, date?, owner? } }   a collab, always about a task
// POST /api/people { action: session_time, id, date, time, place }  propose when and where
// POST /api/people { action: session_accept, id }            agree to the proposal
// POST /api/people { action: session_delete | session_restore, id }   done with it, for everyone (with an undo)
// POST /api/people { action: session_note, id, text }        write in one
// POST /api/people { action: session_unnote, id, noteId }    take your note back
// POST /api/people { action: session_leave, id }
//
// Nothing is visible to anyone until its owner switches it on, and even then only to
// followers they've approved. A search result is a name and nothing else.
const MAX_NAME = 40;
const MAX_STICKERS = 200;
const MAX_PINS = 40;
const MAX_PHOTO = 2_500_000;                       // characters of data URL; a background is the largest
const PHOTO_ID = /^[a-f0-9]{16,64}$/;
const PHOTO_SRC = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;

const nameOf = (profiles, uid, fallback) =>
  (profiles[uid] && profiles[uid].name) || fallback || 'someone';

const isWork = (t) => t && t.category !== 'personal';
const MAX_TEXT = 600;
const cleanText = (v) => String(v || '').trim().slice(0, MAX_TEXT);

// Your group: anyone either of you has approved. Sessions are only started inside it.
function groupOf(follows, me) {
  const out = new Set();
  for (const f of follows) {
    if (f.status !== 'approved') continue;
    if (f.from === me) out.add(f.to);
    if (f.to === me) out.add(f.from);
  }
  return out;
}

export default async function handler(req, res) {
  const auth = authorize(req);
  if (!auth) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  const me = auth.userId;

  try {
    if (req.method === 'GET') {
      const q = req.query || {};
      const profiles = await getProfiles();
      const follows = await getFollows();
      const statusWith = (uid) => {
        const f = follows.find((x) => x.from === me && x.to === uid);
        return f ? f.status : 'none';
      };

      if (q.q != null) {
        const term = String(q.q).trim().toLowerCase();
        if (term.length < 2) { res.status(200).json({ results: [] }); return; }
        const results = Object.entries(profiles)
          .filter(([uid, p]) => uid !== me && p.name && p.name.toLowerCase().includes(term))
          .slice(0, 20)
          .map(([uid, p]) => ({ uid, name: p.name, status: statusWith(uid) }));
        res.status(200).json({ results });
        return;
      }

      if (q.group) {
        const date = String(q.date || '').slice(0, 10);
        const approved = follows.filter((f) => f.from === me && f.status === 'approved')
          .map((f) => f.to)
          .filter((uid) => profiles[uid] && profiles[uid].showDay);
        const group = await Promise.all(approved.map(async (uid) => {
          const state = await getState(uid);
          const day = (state && state.days && state.days[date]) || [];
          return {
            uid,
            name: nameOf(profiles, uid),
            // Only the work half, and only what's actually on that day, not what rolled on.
            tasks: day.filter((t) => isWork(t) && !t.movedTo).map((t) => ({ text: t.text, done: !!t.done })),
            backlog: ((state && state.backlog) || []).filter(isWork).map((t) => ({ text: t.text })),
          };
        }));
        res.status(200).json({ date, group });
        return;
      }

      if (q.assigned) {
        // Only people you're connected with can put you on a task, and only the task
        // itself travels: its words, when it's due, and whether it's done.
        const date = String(q.date || '').slice(0, 10);
        const out = [];
        for (const uid of groupOf(follows, me)) {
          const st = await getState(uid);
          const day = (st && st.days && st.days[date]) || [];
          for (const t of day) {
            if (!t || t.movedTo || !Array.isArray(t.assignees) || !t.assignees.includes(me)) continue;
            out.push({
              owner: uid, ownerName: nameOf(profiles, uid), id: t.id, text: String(t.text || ''),
              done: !!t.done, deadline: /^\d{4}-\d{2}-\d{2}$/.test(String(t.deadline || '')) ? t.deadline : null,
              with: t.assignees.map((u) => (u === 'self' ? uid : u)).filter((u) => u !== me).map((u) => nameOf(profiles, u)),
            });
          }
        }
        res.status(200).json({ date, assigned: out });
        return;
      }

      if (q.look) {
        const uid = q.look === 'me' ? me : String(q.look);
        const allowed = uid === me
          || (await followerMaySee(me, uid, 'showDay'))
          || (await followerMaySee(me, uid, 'showStickers'));
        if (!allowed) { res.status(403).json({ error: 'not shared with you' }); return; }
        const theme = (profiles[uid] && profiles[uid].theme) || {};
        const bg = theme.bg ? await getPhoto(uid, theme.bg) : null;
        const card = theme.cardBg ? await getPhoto(uid, theme.cardBg) : null;
        res.status(200).json({ theme, bg: bg && bg.src ? bg.src : null, cardBg: card && card.src ? card.src : null });
        return;
      }

      if (q.stickers) {
        const uid = q.stickers === 'me' ? me : String(q.stickers);
        if (!(await followerMaySee(me, uid, 'showStickers'))) {
          res.status(403).json({ error: "they haven't shared their stickers with you" });
          return;
        }
        const layout = await getPins(uid);
        const pins = (await Promise.all(layout.map(async (p) => {
          const photo = await getPhoto(uid, p.photo);
          return photo && photo.src ? { src: photo.src, rot: p.rot, dx: p.dx, top: p.top, w: p.w } : null;
        }))).filter(Boolean);
        res.status(200).json({ uid, name: nameOf(profiles, uid), stickers: await getStickers(uid), pins });
        return;
      }

      const mine = profiles[me] || {};
      const person = (uid, fallback) => {
        const p = profiles[uid] || {};
        return { uid, name: nameOf(profiles, uid, fallback), showDay: !!p.showDay, showStickers: !!p.showStickers };
      };
      const asks = await getAsks();
      // Deleted ones are kept a while for undo, but never shown.
      const sessions = (await getSessions()).filter((x) => x.members.includes(me) && !x.deletedAt);
      res.status(200).json({
        me: { name: mine.name || '', showDay: !!mine.showDay, showStickers: !!mine.showStickers, approveFirst: !!mine.approveFirst, theme: mine.theme || {} },
        asks: asks.filter((a) => a.to === me).map((a) => ({ ...a, fromName: nameOf(profiles, a.from, a.fromEmail) })),
        sessions: sessions.map((x) => ({
          ...x,
          memberNames: x.members.map((u) => (u === me ? 'you' : nameOf(profiles, u))),
          ownerName: x.task ? (x.task.owner === me ? 'you' : nameOf(profiles, x.task.owner)) : null,
          whenByName: x.when ? (x.when.by === me ? 'you' : nameOf(profiles, x.when.by)) : null,
          // Who has said yes to the proposed time, who hasn't yet, and whether that's everyone.
          iAccepted: !!(x.when && (x.when.accepted || []).includes(me)),
          waitingOn: x.when ? x.members.filter((u) => !(x.when.accepted || []).includes(u)).map((u) => (u === me ? 'you' : nameOf(profiles, u))) : [],
          agreed: !!(x.when && x.members.every((u) => (x.when.accepted || []).includes(u))),
          notes: x.notes.map((n) => ({ ...n, byName: n.by === me ? 'you' : nameOf(profiles, n.by), mine: n.by === me })),
        })),
        requests: follows.filter((f) => f.to === me && f.status === 'pending').map((f) => person(f.from, f.fromEmail)),
        followers: follows.filter((f) => f.to === me && f.status === 'approved').map((f) => person(f.from, f.fromEmail)),
        following: await Promise.all(follows.filter((f) => f.from === me).map(async (f) => {
          const out = { ...person(f.to), status: f.status };
          // Today's mood, only for people whose day you can see. "today" is the caller's
          // own date, since the server's clock is in a different place from anyone's day.
          const today = String(q.today || '').slice(0, 10);
          if (today && f.status === 'approved' && out.showDay) {
            const mood = moodsOf(await getState(f.to))[today];
            if (mood) out.mood = mood.stress;
          }
          return out;
        })),
      });
      return;
    }

    if (req.method === 'PUT') {
      const body = await readBody(req);
      const profiles = await getProfiles();
      const p = { ...(profiles[me] || {}) };
      if (body.name != null) {
        const name = String(body.name).replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
        if (name) p.name = name; else delete p.name;
      }
      if (body.showDay != null) p.showDay = !!body.showDay;
      if (body.showStickers != null) p.showStickers = !!body.showStickers;
      if (body.approveFirst != null) p.approveFirst = !!body.approveFirst;
      // How the board looks: a hue (null is the original blue), how saturated, the title
      // at the top, and a background photo stored like any other.
      if (body.theme && typeof body.theme === 'object') {
        const t = body.theme, out = { ...(p.theme || {}) };
        if ('hue' in t) { if (Number.isFinite(t.hue)) out.hue = Math.round(((t.hue % 360) + 360) % 360); else delete out.hue; }
        if ('sat' in t) { if (Number.isFinite(t.sat)) out.sat = Math.min(1.4, Math.max(0, t.sat)); else delete out.sat; }
        if ('title' in t) { const title = String(t.title || '').replace(/\s+/g, ' ').trim().slice(0, 40); if (title) out.title = title; else delete out.title; }
        if ('bg' in t) { if (PHOTO_ID.test(String(t.bg || ''))) out.bg = t.bg; else delete out.bg; }
        if ('card' in t) { if (['plain', 'glass', 'photo'].includes(t.card)) out.card = t.card; else delete out.card; }
        if ('cardBg' in t) { if (PHOTO_ID.test(String(t.cardBg || ''))) out.cardBg = t.cardBg; else delete out.cardBg; }
        p.theme = out;
      }
      profiles[me] = p;
      await putProfiles(profiles);
      if (Array.isArray(body.stickers)) await putStickers(me, body.stickers.slice(0, MAX_STICKERS));
      if (body.photo && PHOTO_ID.test(String(body.photo.id || ''))) {
        const src = String(body.photo.src || '');
        if (src.length > MAX_PHOTO || !PHOTO_SRC.test(src)) { res.status(400).json({ error: 'that photo is too big or not an image' }); return; }
        await putPhoto(me, body.photo.id, src);
      }
      if (Array.isArray(body.pins)) {
        const num = (v) => (Number.isFinite(v) ? Math.round(v) : 0);
        await putPins(me, body.pins.slice(0, MAX_PINS)
          .filter((p) => p && PHOTO_ID.test(String(p.photo || '')))
          .map((p) => ({ photo: p.photo, rot: String(p.rot || '0deg').slice(0, 12), dx: num(p.dx), top: num(p.top), w: Number.isFinite(p.w) ? Math.min(300, Math.max(60, Math.round(p.w))) : undefined })));
      }
      res.status(200).json({ ok: true, me: { name: p.name || '', showDay: !!p.showDay, showStickers: !!p.showStickers, approveFirst: !!p.approveFirst, theme: p.theme || {} } });
      return;
    }

    if (req.method === 'POST') {
      const body = await readBody(req);
      const uid = String(body.uid || '');
      const action = String(body.action || '');

      if (action === 'ask') {
        const text = cleanText(body.text);
        const date = String(body.date || '').slice(0, 10);
        if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(date)) { res.status(400).json({ error: 'say what, and for which day' }); return; }
        if (!uid || uid === me || !(await followerMaySee(me, uid, 'showDay'))) {
          res.status(403).json({ error: "you can only ask people whose day you can see" });
          return;
        }
        const asks = await getAsks();
        if (asks.filter((a) => a.to === uid).length >= 100) { res.status(409).json({ error: 'they have a lot waiting already' }); return; }
        asks.push({
          id: newId(), from: me, fromEmail: auth.email || null, to: uid, date, text,
          kind: body.kind === 'collab' ? 'collab' : 'task', at: new Date().toISOString(),
          // A collab asked for from one of their tasks remembers which, so the session
          // can point back at it.
          taskId: body.kind === 'collab' && body.taskId ? String(body.taskId).slice(0, 64) : undefined,
        });
        await putAsks(asks);
        res.status(200).json({ ok: true });
        return;
      }
      if (action === 'ask_done') {
        // The page adds the task through its own save, so the list it holds can't later
        // overwrite a copy written here behind its back. This only clears the request.
        const asks = await getAsks();
        await putAsks(asks.filter((a) => !(a.id === body.id && a.to === me)));
        res.status(200).json({ ok: true });
        return;
      }

      if (action.startsWith('session_')) {
        let sessions = await getSessions();
        if (action === 'session_new') {
          const group = groupOf(await getFollows(), me);
          const uids = [...new Set((Array.isArray(body.uids) ? body.uids : []).map(String))].filter((u) => group.has(u));
          if (!uids.length) { res.status(400).json({ error: 'pick someone from your group' }); return; }
          // A collab is always about something to do: a task, or one being asked for.
          const t = body.task && typeof body.task === 'object' ? body.task : null;
          const taskText = cleanText(t && t.text).slice(0, 200);
          if (!taskText) { res.status(400).json({ error: 'collabs start from a task' }); return; }
          const members = [me, ...uids];
          const owner = t.owner && members.includes(String(t.owner)) ? String(t.owner) : me;
          const session = {
            id: newId(), title: taskText.slice(0, 80),
            task: {
              id: t.id ? String(t.id).slice(0, 64) : null,
              text: taskText,
              date: /^\d{4}-\d{2}-\d{2}$/.test(String(t.date || '')) ? t.date : null,
              owner,
            },
            members, createdBy: me, at: new Date().toISOString(), notes: [],
          };
          sessions.push(session);
          await putSessions(sessions);
          res.status(200).json({ ok: true, id: session.id });
          return;
        }
        const session = sessions.find((x) => x.id === body.id && x.members.includes(me));
        if (!session) { res.status(404).json({ error: 'no such session' }); return; }
        if (action === 'session_note') {
          const text = cleanText(body.text);
          if (!text) { res.status(400).json({ error: 'write something' }); return; }
          if (session.notes.length >= 500) { res.status(409).json({ error: 'this session is full' }); return; }
          session.notes.push({ id: newId(), by: me, text, at: new Date().toISOString() });
        } else if (action === 'session_unnote') {
          session.notes = session.notes.filter((n) => !(n.id === body.noteId && n.by === me));
        } else if (action === 'session_time') {
          const date = String(body.date || '');
          const time = String(body.time || '');
          const place = cleanText(body.place).slice(0, 80);
          if (!date && !time && !place) delete session.when;
          else {
            if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) { res.status(400).json({ error: 'which day?' }); return; }
            if (time && !/^\d{2}:\d{2}$/.test(time)) { res.status(400).json({ error: 'what time?' }); return; }
            // A new proposal starts the agreeing over; whoever proposed it has agreed.
            session.when = { date: date || null, time: time || null, place: place || null, by: me, at: new Date().toISOString(), accepted: [me] };
          }
        } else if (action === 'session_accept') {
          if (!session.when) { res.status(400).json({ error: 'nothing proposed yet' }); return; }
          const acc = new Set(session.when.accepted || []);
          acc.add(me);
          session.when.accepted = [...acc];
        } else if (action === 'session_delete') {
          session.deletedAt = new Date().toISOString();
          session.deletedBy = me;
        } else if (action === 'session_restore') {
          delete session.deletedAt;
          delete session.deletedBy;
        } else if (action === 'session_leave') {
          session.members = session.members.filter((u) => u !== me);
          if (!session.members.length) sessions = sessions.filter((x) => x !== session);
        } else {
          res.status(400).json({ error: 'unknown action' });
          return;
        }
        // Anything deleted more than a week ago is gone for good.
        const weekAgo = Date.now() - 7 * 86400000;
        sessions = sessions.filter((x) => !x.deletedAt || Date.parse(x.deletedAt) > weekAgo);
        await putSessions(sessions);
        res.status(200).json({ ok: true });
        return;
      }

      if (!uid || uid === me) { res.status(400).json({ error: 'who?' }); return; }
      let follows = await getFollows();
      const profiles = await getProfiles();

      if (action === 'follow') {
        // Only people who've put a name up can be found, so only they can be asked.
        if (!profiles[uid] || !profiles[uid].name) { res.status(404).json({ error: 'no one by that id' }); return; }
        if (!follows.some((f) => f.from === me && f.to === uid)) {
          follows.push({
            from: me, fromEmail: auth.email || null, to: uid,
            status: profiles[uid].approveFirst ? 'pending' : 'approved', at: new Date().toISOString(),
          });
        }
      } else if (action === 'unfollow') {
        follows = follows.filter((f) => !(f.from === me && f.to === uid));
      } else if (action === 'approve') {
        const f = follows.find((x) => x.from === uid && x.to === me);
        if (f) { f.status = 'approved'; f.approvedAt = new Date().toISOString(); }
      } else if (action === 'deny' || action === 'remove') {
        follows = follows.filter((f) => !(f.from === uid && f.to === me));
      } else {
        res.status(400).json({ error: 'unknown action' });
        return;
      }
      await putFollows(follows);
      res.status(200).json({ ok: true });
      return;
    }

    res.setHeader('Allow', 'GET, PUT, POST');
    res.status(405).json({ error: 'method not allowed' });
  } catch (e) {
    console.error('people error', e);
    res.status(500).json({ error: 'server error' });
  }
}
