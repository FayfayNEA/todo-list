// A phone and a computer on the same list, through the real save endpoint. The phone
// holds an old copy; nothing it sends may undo what the computer did in the meantime.
process.env.AUTH_SECRET = 'x'.repeat(32);
process.env.APP_SECRET = 'test-passphrase';
process.env.BLOB_READ_WRITE_TOKEN = 'local-only';
delete process.env.NOTION_TOKEN;
delete process.env.LINEAR_API_KEY;

const sync = (await import('../api/sync.js')).default;
const { diffState, applyPatch, isEmptyPatch } = await import('../engine/patch.js');

const call = (method, body) => new Promise((ok) => {
  const res = {
    statusCode: 200, setHeader() {},
    status(c) { this.statusCode = c; return this; },
    json(o) { ok({ s: this.statusCode, d: o }); }, end() { ok({ s: this.statusCode }); },
  };
  sync({ method, body, query: {}, headers: { authorization: 'Bearer test-passphrase' } }, res);
});
const clone = (v) => JSON.parse(JSON.stringify(v));
const pick = (s) => ({ days: s.days, backlog: s.backlog, ideas: s.ideas, quotes: s.quotes, manifesto: s.manifesto, checkins: s.checkins });

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log('  ok   ' + name);
  else { failures++; console.log('  FAIL ' + name + (extra ? '  ' + JSON.stringify(extra) : '')); }
};

// A device: the copy on screen, and the server copy it was last based on.
const device = (state) => ({ cur: clone(state), synced: clone(state) });
async function save(dev) {
  const patch = diffState(dev.synced, dev.cur);
  if (isEmptyPatch(patch)) return pick(dev.synced);
  const r = await call('PUT', { patch });
  const fresh = pick(r.d.state);
  const left = diffState(dev.synced, dev.cur);
  dev.cur = applyPatch(clone(fresh), left);
  dev.synced = clone(fresh);
  return fresh;
}
const day = '2026-11-28';
const find = (s, id) => (s.days[day] || []).find((t) => t.id === id);

// Start: both devices load the same list.
const start = {
  days: { [day]: [
    { id: 't1', text: 'ship toast edition', done: false, category: 'work' },
    { id: 't2', text: 'contact horse person', done: false, category: 'personal' },
    { id: 't3', text: 'gym', done: false, category: 'personal' },
  ] },
  backlog: [{ id: 'b1', text: 'book flight', category: 'personal' }],
  ideas: [], quotes: [], manifesto: [], checkins: {},
};
await call('PUT', clone(start));
const loaded = pick((await call('GET')).d);
const web = device(loaded), phone = device(loaded);

console.log('the computer works, the phone sits on its old copy');
find(web.cur, 't1').done = true;
web.cur.days[day].push({ id: 't4', text: 'figma pass', done: false, category: 'work' });
web.cur.backlog = [];                                  // deleted the backlog item
await save(web);

console.log('the phone, still on the old copy, changes one thing');
find(phone.cur, 't3').text = 'gym, legs';
let after = await save(phone);
check('the tick from the computer survives', find(after, 't1') && find(after, 't1').done === true);
check('the task added on the computer survives', !!find(after, 't4'));
check('the backlog item deleted on the computer stays deleted', after.backlog.length === 0);
check('the phone\'s own edit lands', find(after, 't3').text === 'gym, legs');
check('the phone now shows the computer\'s work', find(phone.cur, 't1').done === true && !!find(phone.cur, 't4'));

console.log('both edit the same task');
find(web.cur, 't2').text = 'contact horse person for levi';
await save(web);
find(phone.cur, 't2').done = true;                     // phone hasn't seen the rename
after = await save(phone);
check('rename from one and tick from the other both kept', find(after, 't2').text === 'contact horse person for levi' && find(after, 't2').done === true);

console.log('deleted on one, edited on the other');
web.cur.days[day] = web.cur.days[day].filter((t) => t.id !== 't3');
await save(web);
find(phone.cur, 't3').text = 'gym, arms';
after = await save(phone);
check('an edit to a task deleted elsewhere does not bring it back', !find(after, 't3'));

console.log('reordering');
const order = (s) => s.days[day].map((t) => t.id);
phone.cur.days[day] = [find(phone.cur, 't4'), ...phone.cur.days[day].filter((t) => t.id !== 't4')];
after = await save(phone);
check('order from the phone is kept', order(after)[0] === 't4', order(after));

console.log('a page from before this change sends its whole, old copy');
const before = clone(pick((await call('GET')).d));
const stale = clone(start);
stale.days[day].push({ id: 't9', text: 'added on the old page', done: false, category: 'work' });
await call('PUT', stale);
after = pick((await call('GET')).d);
check('it adds what it has that is new', !!find(after, 't9'));
check('it does not untick anything', find(after, 't1').done === true && find(after, 't2').done === true);
check('it does not bring back deleted things', !find(after, 't3') && after.backlog.length === 0);
check('it does not undo renames', find(after, 't2').text === 'contact horse person for levi');
check('everything else is as it was', before.days[day].every((t) => !!find(after, t.id)));

console.log('saving the same change twice is harmless');
const p = diffState(start, before);
const twice = applyPatch(applyPatch(clone(start), p), p);
check('applying a patch twice gives the same list', JSON.stringify(twice.days) === JSON.stringify(applyPatch(clone(start), p).days));

console.log(failures ? `\n${failures} failed` : '\nall passed');
process.exit(failures ? 1 : 0);
