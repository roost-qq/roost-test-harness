import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { allocateExtApiPort } from '../mock-live/v040/ext-provision.mjs';

function hold(port = 0) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen({ host: '127.0.0.1', port, exclusive: true }, () => resolve({
      port: srv.address().port,
      close: () => new Promise(r => srv.close(() => r())),
    }));
  });
}

async function withEnvPort(value, fn) {
  const prev = process.env.ROOST_EXT_API_PORT;
  if (value === undefined) delete process.env.ROOST_EXT_API_PORT;
  else process.env.ROOST_EXT_API_PORT = value;
  try { return await fn(); } finally {
    if (prev === undefined) delete process.env.ROOST_EXT_API_PORT;
    else process.env.ROOST_EXT_API_PORT = prev;
  }
}

test('首选端口被占用时回退到可用端口', async () => {
  const held = await hold(0);
  try {
    const port = await withEnvPort(undefined, () => allocateExtApiPort(held.port));
    assert.notEqual(port, held.port);
    assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
  } finally {
    await held.close();
  }
});

test('环境变量指定可用端口时优先采用', async () => {
  const probe = await hold(0);
  const freePort = probe.port;
  await probe.close();
  const port = await withEnvPort(String(freePort), () => allocateExtApiPort());
  assert.equal(port, freePort);
});

test('环境变量指定端口被占用时自动另选', async () => {
  const held = await hold(0);
  try {
    const port = await withEnvPort(String(held.port), () => allocateExtApiPort());
    assert.notEqual(port, held.port);
  } finally {
    await held.close();
  }
});
