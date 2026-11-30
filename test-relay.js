'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { WebSocket } = require('ws');
const path = require('node:path');

const port = 18787;
const child = spawn(process.execPath, ['server.js'], {
  cwd: __dirname,
  env: { ...process.env, PORT: String(port) },
  stdio: ['ignore', 'pipe', 'pipe']
});

function waitForServer() {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server start timeout')), 6000);
    child.stdout.on('data', data => {
      if (String(data).includes('listening')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', code => reject(new Error(`server exited ${code}`)));
  });
}

function connect() {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });
}

function next(socket, predicate, timeout = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('message timeout')), timeout);
    const handler = raw => {
      const value = JSON.parse(raw.toString());
      if (!predicate(value)) return;
      clearTimeout(timer);
      socket.off('message', handler);
      resolve(value);
    };
    socket.on('message', handler);
  });
}

(async () => {
  await waitForServer();
  const desktopA = await connect();
  const phoneA = await connect();
  const desktopB = await connect();
  const roomA = 'aaaaaaaaaaaaaaaaaaaa';
  const roomB = 'bbbbbbbbbbbbbbbbbbbb';
  const registered = Promise.all([
    next(desktopA, message => message.type === 'service-info'),
    next(phoneA, message => message.type === 'service-info'),
    next(desktopB, message => message.type === 'service-info')
  ]);
  desktopA.send(JSON.stringify({ type: 'register-desktop', v: 1, publicId: roomA }));
  phoneA.send(JSON.stringify({ type: 'register-phone', v: 1, publicId: roomA }));
  desktopB.send(JSON.stringify({ type: 'register-desktop', v: 1, publicId: roomB }));
  await registered;
  const request = { type: 'pair-request', v: 1, publicId: roomA, deviceId: 'phone-a', proof: 'opaque-proof' };
  const receivedA = next(desktopA, message => message.type === 'pair-request');
  let crossed = false;
  desktopB.once('message', raw => { if (JSON.parse(raw.toString()).type === 'pair-request') crossed = true; });
  phoneA.send(JSON.stringify(request));
  assert.equal((await receivedA).deviceId, 'phone-a');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(crossed, false, 'cross-user relay isolation failed');
  desktopA.close(); phoneA.close(); desktopB.close();
  console.log('signaling relay isolation check passed');
})().finally(() => {
  child.kill('SIGTERM');
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
