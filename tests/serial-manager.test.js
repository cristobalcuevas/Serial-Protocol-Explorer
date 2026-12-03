import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserSerialManager } from '../src/lib/serial-manager.ts';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const uart = { baudRate: 9600, dataBits: 8, parity: 'none', stopBits: 1 };

function fakePort(respond) {
  let controller;
  const readable = new ReadableStream({ start(value) { controller = value; } });
  const writable = new WritableStream({
    write(bytes) {
      const response = respond(new Uint8Array(bytes));
      if (response) setTimeout(() => controller.enqueue(response), 2);
    },
  });
  return {
    readable, writable, open: async () => {}, close: async () => {},
    inject(bytes) { controller.enqueue(new Uint8Array(bytes)); },
  };
}

test('transact captura solo la respuesta de la consulta activa', async () => {
  const manager = new BrowserSerialManager();
  manager.port = fakePort((tx) => new Uint8Array([tx[0], 0x90]));
  await manager.open(uart);
  const response = await manager.transact(new Uint8Array([0x11]), 100, 10, false);
  assert.deepEqual([...response], [0x11, 0x90]);
  assert.equal(manager.rxQueue.length, 0);
  await manager.close();
});

test('descarta bytes previos tras esperar silencio antes de una nueva consulta', async () => {
  const manager = new BrowserSerialManager();
  const port = fakePort(() => new Uint8Array([0x22]));
  manager.port = port;
  await manager.open(uart);
  port.inject([0xEE]);
  await delay(2);
  const response = await manager.transact(new Uint8Array([0x01]), 100, 10);
  assert.deepEqual([...response], [0x22]);
  await manager.close();
});

test('impide transacciones serie simultáneas', async () => {
  const manager = new BrowserSerialManager();
  manager.port = fakePort(() => null);
  await manager.open(uart);
  const first = manager.transact(new Uint8Array([1]), 80, 10);
  await assert.rejects(manager.transact(new Uint8Array([2]), 80, 10), /Ya hay una consulta/);
  await first;
  await manager.close();
});
