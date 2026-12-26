// Lists that archive themselves on a date: the form, the day it happens, and reopening.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer, loginAdmin, inviteAdmin, createList, joinList, pickableIds, wishlistOf, formFields } from './helpers.js';

const TZ = 'Europe/Lisbon';
const day = (offset) => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
  .format(new Date(Date.now() + offset * 86_400_000));
const PAST = day(-3);
const FUTURE = '2099-05-10';

let dataDir, server, admin;
const start = async () => {
  server = await startServer({ TZ }, { dataDir });
  admin = await loginAdmin(server.base);
};
/** Restart Giftly after changing its database (as if days had passed while it was off). */
async function restartAfter(change) {
  await server.stop();
  const db = new DatabaseSync(join(dataDir, 'current', 'giftly.db'));
  try { change(db); } finally { db.close(); }
  await start();
}
const row = (id) => {
  const db = new DatabaseSync(join(dataDir, 'current', 'giftly.db'), { readOnly: true });
  try { return { ...db.prepare('SELECT archived, archive_on FROM lists WHERE id = ?').get(id) }; } finally { db.close(); }
};
const save = (id, form) => admin.post(`/admin/lists/${id}`, form, { from: `/admin/lists/${id}/edit` });

before(async () => { dataDir = await mkdtemp(join(tmpdir(), 'giftly-test-')); await start(); });
after(async () => { await server?.stop(); await rm(dataDir, { recursive: true, force: true }); });

test('the date is set when creating or editing, shown to admins, and can be removed', async () => {
  const r = await admin.post('/admin/lists', { title: 'Wedding', archive_on: FUTURE }, { from: '/admin/lists/new' });
  const id = Number(/lists\/(\d+)/.exec(r.location)[1]);
  assert.deepEqual(row(id), { archived: 0, archive_on: FUTURE });
  assert.match((await admin.get(`/admin/lists/${id}`)).text, /Archives itself on 10 May 2099/);
  assert.match((await admin.get('/admin/lists')).text, /Archives itself on 10 May 2099/);
  assert.equal(formFields((await admin.get(`/admin/lists/${id}/edit`)).text, `/admin/lists/${id}`).archive_on, FUTURE);

  await save(id, { title: 'Wedding 2' });
  assert.equal(row(id).archive_on, FUTURE, 'a form without the field keeps the date');
  await save(id, { title: 'Wedding 2', archive_on: '' });
  assert.equal(row(id).archive_on, null);
  assert.ok(!(await admin.get(`/admin/lists/${id}`)).text.includes('Archives itself'));
});

test('only a real day after today is accepted, and nothing is saved otherwise', async () => {
  const { id } = await createList(admin, { title: 'Dates' });
  for (const bad of [PAST, day(0), '2099-02-30', 'soon']) {
    const r = await save(id, { title: 'Changed', archive_on: bad });
    assert.equal(r.status, 400, bad);
    assert.match(r.text, /must be after today/);
    assert.equal((await admin.post('/admin/lists', { title: 'Bad new', archive_on: bad }, { from: '/admin/lists/new' })).status, 400, bad);
  }
  assert.deepEqual(row(id), { archived: 0, archive_on: null });
  const page = (await admin.get('/admin/lists')).text;
  assert.ok(!page.includes('Changed') && !page.includes('Bad new'));
});

test('archiving by hand clears the date', async () => {
  const { id } = await createList(admin, { title: 'By hand' });
  await save(id, { title: 'By hand', archive_on: FUTURE });
  await save(id, { title: 'By hand', archive_on: FUTURE, archived: '1' });
  assert.deepEqual(row(id), { archived: 1, archive_on: null });
});

test('when the day comes the link closes; other lists stay open; it can be reopened for good', async () => {
  const due = await createList(admin, { title: 'Due', gifts: ['Vase'] });
  const later = await createList(admin, { title: 'Later', gifts: ['Lamp'] });
  const never = await createList(admin, { title: 'Never', gifts: ['Book'] });
  for (const l of [due, later]) await save(l.id, { title: 'T', archive_on: FUTURE });
  const guest = await joinList(server.base, due.token, 'Ana');
  const [gift] = await pickableIds(guest, due.token);
  const opened = formFields((await admin.get(`/admin/lists/${due.id}/edit`)).text, `/admin/lists/${due.id}`);

  await restartAfter((db) => db.prepare('UPDATE lists SET archive_on = ? WHERE id = ?').run(PAST, due.id));
  guest.base = server.base;
  assert.deepEqual(row(due.id), { archived: 1, archive_on: null });
  assert.equal((await guest.get(`/l/${due.token}`)).status, 404);
  assert.equal((await guest.request(`/l/${due.token}/pick/${gift}`, { method: 'POST', form: {} })).status, 303, 'no picks either');
  assert.deepEqual(row(later.id), { archived: 0, archive_on: FUTURE });
  assert.equal((await guest.get(`/l/${later.token}`)).status, 200);
  assert.equal((await guest.get(`/l/${never.token}`)).status, 200);

  // An edit page opened before it closed (its date has passed by now) must not reopen it.
  assert.equal((await admin.post(`/admin/lists/${due.id}`, { ...opened, _csrf: undefined, archive_on: PAST }, { from: '/admin/lists/new' })).status, 400);
  assert.equal(row(due.id).archived, 1);

  await save(due.id, { title: 'Due', archive_on: '' });
  await restartAfter(() => {});
  assert.deepEqual(row(due.id), { archived: 0, archive_on: null }, 'reopened: not archived again');
});

test('a list from a wishlist takes a date too, and its reserved items become received', async () => {
  const maria = await inviteAdmin(server.base, admin, { username: 'maria', name: 'Maria' });
  await maria.post('/admin/wishlist/visibility', { visibility: 'admins' }, { from: '/admin/wishlist' });
  await maria.post('/admin/wishlist/items', { title: 'Blue scarf' }, { from: '/admin/wishlist' });
  await maria.post('/admin/wishlist/items', { title: 'Red hat' }, { from: '/admin/wishlist' });
  const w = await wishlistOf(admin, 'Maria');
  const page = `/admin/wishlists/${w}/new-list`;
  const items = [...(await admin.get(page)).text.matchAll(/name="items" value="(\d+)"/g)].map((m) => m[1]);
  assert.equal(items.length, 2);
  assert.equal((await admin.post(page, { title: 'For Maria', archive_on: PAST, items: items[0] })).status, 400);
  const ids = [];
  for (const i of items) {
    const r = await admin.post(page, { title: `For Maria ${i}`, archive_on: FUTURE, items: i });
    ids.push(Number(/lists\/(\d+)/.exec(r.location)[1]));
  }
  assert.equal(row(ids[0]).archive_on, FUTURE);
  const token = /\/l\/([A-Za-z0-9_-]{22})/.exec((await admin.get(`/admin/lists/${ids[0]}`)).text)[1];
  const guest = await joinList(server.base, token, 'Rui');
  const [gift] = await pickableIds(guest, token);
  await guest.post(`/l/${token}/pick/${gift}`, {}, { from: `/l/${token}` });

  await restartAfter((db) => db.prepare('UPDATE lists SET archive_on = ? WHERE id IN (?, ?)').run(PAST, ...ids));
  const db = new DatabaseSync(join(dataDir, 'current', 'giftly.db'), { readOnly: true });
  try {
    assert.deepEqual(db.prepare('SELECT title, status FROM wishlist_items ORDER BY id').all().map((r) => ({ ...r })),
      [{ title: 'Blue scarf', status: 'received' }, { title: 'Red hat', status: 'active' }]);
  } finally { db.close(); }
});

test('archived from the start of the day itself, not the day before', async () => {
  process.env.DATA_DIR = await mkdtemp(join(tmpdir(), 'giftly-unit-archive-'));
  process.env.TZ = TZ;
  const { lists } = await import('../src/db.js');
  const { runAutoArchive } = await import('../src/autoArchive.js');
  const id = lists.create({ title: 'Unit', description: '', archive_on: '2099-05-10' });
  assert.equal(runAutoArchive('2099-05-09'), 0);
  assert.equal(lists.get(id).archived, 0);
  assert.equal(runAutoArchive('2099-05-10'), 1);
  assert.equal(lists.get(id).archived, 1);
  assert.equal(runAutoArchive('2099-05-11'), 0, 'once');
});
