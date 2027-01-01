import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';
const require = createRequire(new URL('../apps/web/package.json', import.meta.url));
const { createClient } = require('@connectrpc/connect');
const { createGrpcWebTransport } = require('@connectrpc/connect-web');
const { GroupsService } = require('@circleup/generated/web/groups/v1/groups_pb');
const { EventsService } = require('@circleup/generated/web/events/v1/events_pb');
const { ExpensesService } = require('@circleup/generated/web/expenses/v1/expenses_pb');
const { MediaService } = require('@circleup/generated/web/media/v1/media_pb');
const groupId = process.env.CIRCLEUP_BENCHMARK_GROUP;
const token = process.env.CIRCLEUP_BENCHMARK_TOKEN;
const baseUrl = process.env.CIRCLEUP_BENCHMARK_GATEWAY || 'http://localhost:3000';
if (!groupId || !token) throw new Error('Set CIRCLEUP_BENCHMARK_GROUP and CIRCLEUP_BENCHMARK_TOKEN.');
const transport = createGrpcWebTransport({ baseUrl });
const groups = createClient(GroupsService, transport);
const events = createClient(EventsService, transport);
const expenses = createClient(ExpensesService, transport);
const media = createClient(MediaService, transport);
const auth = { headers: { authorization: 'Bearer ' + token }, timeoutMs: 45000 };
const write = () => ({ ...auth, headers: { ...auth.headers, 'idempotency-key': randomUUID() } });
const albumId = process.env.CIRCLEUP_BENCHMARK_ALBUM || undefined;
const samples = {};
async function timed(name, fn) { const start = performance.now(); const value = await fn(); (samples[name] ??= []).push(performance.now() - start); return value; }
async function download(url) { const response = await fetch(url); if (!response.ok) throw new Error('Storage HTTP ' + response.status); return (await response.arrayBuffer()).byteLength; }
for (let i = 0; i < 5; i++) {
  await timed('group_chat_rpc', () => groups.listMessages({ groupId }, auth));
  if (process.env.CIRCLEUP_BENCHMARK_PEER) await timed('direct_chat_rpc', () => groups.listDirectMessages({ peerId: process.env.CIRCLEUP_BENCHMARK_PEER }, auth));
  await timed('events_rpc', () => events.listEvents({ groupId }, auth));
  await timed('expenses_rpc', () => expenses.getBalances({ groupId, currency: 'INR' }, auth));
  const result = await timed('album_metadata_rpc', () => media.listPhotos({ groupId, albumId }, auth));
  const photo = result.photos.find(item => item.contentType.startsWith('image/') && item.thumbnail);
  if (photo) {
    await timed('thumbnail_download', () => download(photo.thumbnail));
    await timed('photo_view_download', () => download(photo.previewUrl || photo.url));
  }
}
const file = process.env.CIRCLEUP_BENCHMARK_FILE;
if (file) {
  const bytes = await readFile(file);
  const mime = { '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.png':'image/png', '.webp':'image/webp' }[extname(file).toLowerCase()];
  if (!mime) throw new Error('Use a JPEG, PNG or WebP fixture.');
  for (let i = 0; i < 3; i++) {
    const assetId = await timed('upload_total', async () => {
      const upload = await timed('upload_sign', () => media.createUpload({ groupId, albumId, filename:basename(file), contentType:mime, sizeBytes:BigInt(bytes.length) }, write()));
      await timed('upload_put', async () => { const response = await fetch(upload.uploadUrl, { method:'PUT', headers:{'content-type':mime}, body:bytes }); if (!response.ok) throw new Error('PUT HTTP '+response.status); });
      const done = await timed('upload_confirm', () => media.completeUpload({ uploadId:upload.uploadId }, write()));
      return done.assetId;
    });
    await media.deletePhoto({ assetId }, write());
  }
}
console.table(Object.entries(samples).map(([operation, values]) => { const sorted = values.slice().sort((a,b)=>a-b); return { operation, samples:values.length, median_ms:Math.round(sorted[Math.floor(sorted.length/2)]), max_ms:Math.round(sorted.at(-1)) }; }));
