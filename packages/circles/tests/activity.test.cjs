const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  allocate,
  minor,
  time,
  local,
  safeLink,
  client,
} = require('../dist/api');
test('minor units stay exact and invalid amounts are rejected', () => {
  assert.equal(minor('900719925474099.13'), 90071992547409913n);
  for (const input of ['-5', '0.222', '1e3', 'NaN', ''])
    assert.throws(() => minor(input));
});
test('split previews preserve every paisa across all modes', () => {
  const ids = ['a', 'b', 'c'];
  assert.deepEqual(allocate(ids, {}, 1, 10000n).preview, [3334n, 3333n, 3333n]);
  assert.deepEqual(
    allocate(ids, { a: '1', b: '0.50', c: '1.25' }, 2, 275n).preview,
    [100n, 50n, 125n],
  );
  for (let n = 1n; n <= 1000n; n++) {
    const result = allocate(ids, { a: '33.33', b: '33.33', c: '33.34' }, 3, n);
    assert.equal(
      result.preview.reduce((a, b) => a + b),
      n,
    );
  }
  assert.throws(() => allocate(ids, { a: '40' }, 3, 1n));
  assert.throws(() => allocate(ids, { a: '1' }, 2, 1n));
});
test('date and storage inputs are validated', () => {
  const date = '2028-03-10T11:25';
  assert.equal(local(Number(time(date).seconds) * 1000), date);
  assert.throws(() => time('2028-02-31T12:00'));
  assert.throws(() => safeLink('javascript:alert(1)'));
  assert.equal(
    safeLink('https://example.com/image'),
    'https://example.com/image',
  );
});
test('ambiguous retries use the same key and successful submits get a fresh key', async () => {
  let seq = 0;
  const api = client({}, () => String(++seq));
  const keys = [];
  async function send({ headers }) {
    keys.push(headers['idempotency-key']);
    if (keys.length === 1) throw Error('Timeout');
  }
  await assert.rejects(api.write('expense', { n: 1n }, send));
  await api.write('expense', { n: 1n }, send);
  await api.write('expense', { n: 1n }, send);
  assert.deepEqual(keys, ['1', '1', '2']);
});
const { mergeLatest, mergeAfter } = require('../dist/conversation');
const { cacheKey, scopedQueryKey, encodeCacheValue, decodeCacheValue, CircleCache } = require('../dist/cache');
const { loadBatchedPhoto, clearPhotoBatchCache } = require('../dist/photo-batch');
test('conversation cache keys isolate group and direct IDs', () => {
  assert.notEqual(cacheKey('chat','group','same'), cacheKey('chat','direct','same'));
  assert.notEqual(cacheKey('photos','a','b'), cacheKey('photos','b','a'));
  assert.notDeepEqual(scopedQueryKey('user-a', cacheKey('group','1')), scopedQueryKey('user-b', cacheKey('group','1')));
});
test('cache codec preserves bigint and Date values across persistence', () => {
  const created = new Date('2027-01-01T12:00:00.000Z');
  const encoded = encodeCacheValue({ amount: 90071992547409913n, timestamp: { seconds: 1798765432n, nanos: 500 }, created });
  const decoded = decodeCacheValue(encoded);
  assert.equal(decoded.amount, 90071992547409913n);
  assert.equal(decoded.timestamp.seconds, 1798765432n);
  assert.equal(decoded.timestamp.nanos, 500);
  assert.equal(decoded.created.toISOString(), created.toISOString());
});
test('TanStack Query cache deduplicates concurrent fetches and clears on logout', async () => {
  const saved = new Map();
  const storage = {
    read: user => saved.get(user) ?? null,
    write: (user, data) => { saved.set(user, data); },
    remove: user => { saved.delete(user); },
  };
  const cache = new CircleCache('user-1', storage);
  let calls = 0;
  const loader = async () => {
    calls += 1;
    await new Promise(resolve => setTimeout(resolve, 10));
    return { total: 42n };
  };
  const [a, b] = await Promise.all([cache.fetch(cacheKey('expenses', 'g1'), loader), cache.fetch(cacheKey('expenses', 'g1'), loader)]);
  assert.equal(calls, 1);
  assert.equal(a.total, 42n);
  assert.equal(b.total, 42n);
  assert.equal(cache.read(cacheKey('expenses', 'g1')).total, 42n);
  await cache.clear();
  assert.equal(cache.read(cacheKey('expenses', 'g1')), undefined);
  assert.equal(saved.has('user-1'), false);
});
test('latest messages merge without dropping loaded history or duplicating messages', () => {
  const message = (id, body = id) => ({ messageId:id, body, createdAt:'2027-01-01T00:00:0' + id + 'Z' });
  const old = { messages:[message('1'), message('2'), message('3')], more:false };
  const fresh = { messages:[message('2','edited'), message('4')], more:true };
  const result = mergeLatest(old, fresh);
  assert.deepEqual(result.messages.map(row => [row.messageId,row.body]), [['1','1'],['2','edited'],['4','4']]);
  assert.equal(result.more,false);
  assert.deepEqual(mergeLatest(old, { messages:[message('4')], more:false }).messages, [message('4')]);
});
test('incremental after-delta merges new and updated messages in place', () => {
  const message = (id, body = id) => ({ messageId:id, body, createdAt:'2027-01-01T00:00:0' + id + 'Z' });
  const old = { messages:[message('1'), message('2')], more:true };
  const result = mergeAfter(old, [message('2', 'updated'), message('3', 'new')]);
  assert.deepEqual(result.messages.map(row => [row.messageId, row.body]), [['1','1'],['2','updated'],['3','new']]);
  assert.equal(result.more, true);
});
test('batched photo loader coalesces concurrent lookups into one RPC', async () => {
  clearPhotoBatchCache();
  let batchCalls = 0;
  const fakeClient = {
    async batchGetGroupPhotos({ assetIds }) {
      batchCalls += 1;
      return { photos: assetIds.map(assetId => ({ assetId, url: 'https://example.com/' + assetId, thumbnail: '', previewUrl: '', contentType: 'image/webp' })) };
    },
  };
  const [p1, p2, p3] = await Promise.all([
    loadBatchedPhoto({ client: fakeClient, scope: { kind: 'group', id: 'g1' }, assetId: 'a1' }),
    loadBatchedPhoto({ client: fakeClient, scope: { kind: 'group', id: 'g1' }, assetId: 'a2' }),
    loadBatchedPhoto({ client: fakeClient, scope: { kind: 'group', id: 'g1' }, assetId: 'a1' }),
  ]);
  assert.equal(batchCalls, 1);
  assert.equal(p1.assetId, 'a1');
  assert.equal(p2.assetId, 'a2');
  assert.equal(p3.assetId, 'a1');
  clearPhotoBatchCache();
});
