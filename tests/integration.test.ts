import assert from 'node:assert/strict';
import net from 'node:net';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { credentials, loadPackageDefinition, status as grpcStatus, type GrpcObject, type ServiceClientConstructor } from '@grpc/grpc-js';
import { loadSync } from '@grpc/proto-loader';

const GATEWAY_URL = process.env.GATEWAY_URL ?? 'http://127.0.0.1:3000';
const GATEWAY_GRPC_URL = process.env.GATEWAY_GRPC_URL ?? '127.0.0.1:50050';
const WEB_URL = process.env.WEB_URL ?? 'http://127.0.0.1:3001';
const ADMIN_URL = process.env.ADMIN_URL ?? 'http://127.0.0.1:3002';
const FLOCI_URL = process.env.FLOCI_URL ?? 'http://127.0.0.1:4566';
const LIVEKIT_URL = process.env.LIVEKIT_URL ?? 'http://127.0.0.1:7880';
const REDIS_HOST = process.env.REDIS_HOST ?? '127.0.0.1';
const REDIS_PORT = Number(process.env.REDIS_PORT ?? '6379');
const MEDIA_BUCKET = process.env.MEDIA_BUCKET ?? 'circleup-media';

const PROTO_ROOT = resolve(__dirname, '../packages/proto');

const BACKEND_GRPC_TARGETS: ReadonlyArray<{ name: string; address: string }> = [
  { name: 'core', address: process.env.CORE_GRPC_ADDRESS ?? '127.0.0.1:50051' },
  { name: 'notifications', address: process.env.NOTIFICATIONS_GRPC_ADDRESS ?? '127.0.0.1:50053' },
  { name: 'location', address: process.env.LOCATION_GRPC_ADDRESS ?? '127.0.0.1:50054' },
  { name: 'calls', address: process.env.CALLS_GRPC_ADDRESS ?? '127.0.0.1:50055' },
  { name: 'expenses', address: process.env.EXPENSES_GRPC_ADDRESS ?? '127.0.0.1:50056' },
  { name: 'media', address: process.env.MEDIA_GRPC_ADDRESS ?? '127.0.0.1:50057' },
  { name: 'events', address: process.env.EVENTS_GRPC_ADDRESS ?? '127.0.0.1:50058' },
];

function loadGrpcService(protoFile: string, pkgPath: string, serviceName: string): ServiceClientConstructor {
  const definition = loadSync(resolve(PROTO_ROOT, protoFile), {
    includeDirs: [PROTO_ROOT],
    keepCase: false,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const loaded = loadPackageDefinition(definition);
  let cursor: GrpcObject | unknown = loaded;
  for (const part of pkgPath.split('.')) {
    assert.ok(cursor && typeof cursor === 'object' && part in cursor, `Missing proto package ${pkgPath}`);
    cursor = (cursor as Record<string, unknown>)[part];
  }
  assert.ok(cursor && typeof cursor === 'object' && serviceName in cursor, `Missing service ${serviceName}`);
  return (cursor as Record<string, ServiceClientConstructor>)[serviceName];
}

function unaryCall<TReq, TRes>(client: InstanceType<ServiceClientConstructor>, method: string, req: TReq): Promise<TRes> {
  return new Promise((resolveCall, rejectCall) => {
    const fn = (client as unknown as Record<string, Function>)[method];
    assert.equal(typeof fn, 'function', `Missing gRPC method ${method}`);
    fn.call(client, req, { deadline: new Date(Date.now() + 5000) }, (err: Error | null, res: TRes) => {
      if (err) rejectCall(err);
      else resolveCall(res);
    });
  });
}

test('Redis responds to PING', async () => {
  const response = await new Promise<string>((resolvePing, rejectPing) => {
    const socket = net.createConnection({ host: REDIS_HOST, port: REDIS_PORT });
    socket.setTimeout(3000);
    socket.on('connect', () => {
      socket.write('*1\r\n$4\r\nPING\r\n');
    });
    socket.on('data', (chunk) => {
      socket.destroy();
      resolvePing(chunk.toString('utf8'));
    });
    socket.on('timeout', () => {
      socket.destroy();
      rejectPing(new Error('Redis PING timed out'));
    });
    socket.on('error', rejectPing);
  });
  assert.match(response, /\+PONG/);
});

test('LiveKit HTTP endpoint is reachable', async () => {
  const res = await fetch(LIVEKIT_URL);
  assert.ok(res.status < 500, `Unexpected LiveKit status: ${res.status}`);
});

test('Floci health and S3 bucket read/write/delete work', async () => {
  const health = await fetch(`${FLOCI_URL}/_floci/health`);
  assert.equal(health.status, 200, `Floci health returned ${health.status}`);

  const key = `integration-smoke-${Date.now()}.txt`;
  const objectUrl = `${FLOCI_URL}/${MEDIA_BUCKET}/${key}`;
  const payload = 'circleup-integration-smoke-payload';

  const putRes = await fetch(objectUrl, {
    method: 'PUT',
    headers: { 'content-type': 'text/plain' },
    body: payload,
  });
  assert.ok(putRes.ok, `Floci PUT failed with status ${putRes.status}`);

  const getRes = await fetch(objectUrl);
  assert.equal(getRes.status, 200, `Floci GET failed with status ${getRes.status}`);
  assert.equal(await getRes.text(), payload);

  const delRes = await fetch(objectUrl, { method: 'DELETE' });
  assert.ok(delRes.ok, `Floci DELETE failed with status ${delRes.status}`);
});

for (const svc of BACKEND_GRPC_TARGETS) {
  test(`gRPC HealthService/Check passes for ${svc.name} (${svc.address})`, async () => {
    const HealthService = loadGrpcService('common/v1/health.proto', 'common.v1', 'HealthService');
    const client = new HealthService(svc.address, credentials.createInsecure());
    try {
      const res = await unaryCall<Record<string, never>, { status: string | number }>(client, 'check', {});
      assert.ok(
        res.status === 'SERVING_STATUS_SERVING' || res.status === 'SERVING' || res.status === 1,
        `${svc.name} health status was ${String(res.status)}`,
      );
    } finally {
      client.close();
    }
  });
}

test('Gateway HTTP health and Core gRPC relay succeed', async () => {
  const localRes = await fetch(`${GATEWAY_URL}/api/v1/health`);
  assert.equal(localRes.status, 200);
  const localJson = (await localRes.json()) as { status: string };
  assert.equal(localJson.status, 'ok');

  const coreRes = await fetch(`${GATEWAY_URL}/api/v1/health/core`);
  assert.equal(coreRes.status, 200);
  const coreJson = (await coreRes.json()) as { status: string | number };
  assert.ok(coreJson.status === 'SERVING' || coreJson.status === 1);
});

test('Gateway native gRPC server responds to HealthService/Check', async () => {
  const HealthService = loadGrpcService('common/v1/health.proto', 'common.v1', 'HealthService');
  const client = new HealthService(GATEWAY_GRPC_URL.replace(/^https?:\/\//, ''), credentials.createInsecure());
  try {
    const res = await unaryCall<Record<string, never>, { status: string | number }>(client, 'check', {});
    assert.ok(res.status === 'SERVING_STATUS_SERVING' || res.status === 'SERVING' || res.status === 1);
  } finally {
    client.close();
  }
});

test('Gateway auth guard rejects unauthenticated GetMe and Login queries Core DB', async () => {
  const target = GATEWAY_GRPC_URL.replace(/^https?:\/\//, '');
  const IdentityService = loadGrpcService('identity/v1/identity.proto', 'identity.v1', 'IdentityService');
  const LoginService = loadGrpcService('identity/v1/login.proto', 'identity.v1', 'LoginService');

  const idClient = new IdentityService(target, credentials.createInsecure());
  const loginClient = new LoginService(target, credentials.createInsecure());
  try {
    await assert.rejects(
      () => unaryCall(idClient, 'getMe', {}),
      (err: { code?: number }) => err.code === grpcStatus.UNAUTHENTICATED,
    );

    await assert.rejects(
      () => unaryCall(loginClient, 'login', { email: 'nonexistent@example.com', password: 'wrong-password-123' }),
      (err: { code?: number }) =>
        err.code === grpcStatus.UNAUTHENTICATED ||
        err.code === grpcStatus.NOT_FOUND ||
        err.code === grpcStatus.PERMISSION_DENIED,
    );
  } finally {
    idClient.close();
    loginClient.close();
  }
});

test('Web and Admin Next.js apps are available', async () => {
  const [webRes, adminRes] = await Promise.all([fetch(WEB_URL), fetch(ADMIN_URL)]);
  assert.ok(webRes.status < 500, `Web returned ${webRes.status}`);
  assert.ok(adminRes.status < 500, `Admin returned ${adminRes.status}`);
  const webHtml = await webRes.text();
  const adminHtml = await adminRes.text();
  assert.match(webHtml, /<html/i);
  assert.match(adminHtml, /<html/i);
});
