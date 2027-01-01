import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';

const prefix = '/api/v1/album-storage/';
const photoKey = /^photos\/[0-9a-f-]{36}(?:\.thumb|\.thumb\.webp|\.preview\.webp)?$/i;
const uploadKey = /^staging\/[0-9a-f-]{36}$/i;
const maxUploadBytes = 50 * 1024 * 1024;

export function albumStorage(origin: string, bucket: string) {
  const upstream = new URL(origin);
  if (!['http:', 'https:'].includes(upstream.protocol) || upstream.pathname !== '/' ||
    upstream.username || upstream.password || upstream.search || upstream.hash || !/^[a-z0-9.-]+$/.test(bucket)) {
    throw new Error('Configure MEDIA_STORAGE_ORIGIN as an HTTP(S) origin and MEDIA_BUCKET as a bucket name.');
  }
  const send = upstream.protocol === 'https:' ? httpsRequest : httpRequest;

  return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    if (!req.url?.startsWith(prefix)) return next();
    const target = new URL(req.url, 'http://gateway.invalid');
    const key = target.pathname.slice(prefix.length);
    const put = req.method === 'PUT' && uploadKey.test(key);
    const get = req.method === 'GET' && photoKey.test(key);
    if (!(put || get) || !target.searchParams.has('X-Amz-Signature')) {
      res.writeHead(404).end();
      return;
    }

    const length = Number(req.headers['content-length']);
    const mime = req.headers['content-type'];
    if (put && (!Number.isInteger(length) || length <= 0 || !mime || length > maxUploadBytes)) {
      res.writeHead(length > maxUploadBytes ? 413 : 400).end();
      return;
    }

    const url = new URL('/' + bucket + '/' + key + target.search, upstream);
    const outgoing = send(url, {
      method: req.method,
      headers: put ? { 'content-type': mime, 'content-length': length } : undefined,
      timeout: 30000,
    }, result => {
      res.statusCode = result.statusCode ?? 502;
      res.setHeader('Cache-Control', get && result.statusCode === 200 ? 'private, max-age=120' : 'private, no-store');
      for (const header of ['content-type', 'content-length', 'etag']) {
        const value = result.headers[header];
        if (value !== undefined) res.setHeader(header, value);
      }
      result.once('error', error => res.destroy(error));
      result.pipe(res);
    });
    outgoing.once('timeout', () => outgoing.destroy(new Error('Photo storage timed out.')));
    outgoing.once('error', () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
    res.once('close', () => { if (!res.writableEnded) outgoing.destroy(); });
    if (put) req.pipe(outgoing);
    else outgoing.end();
  };
}
