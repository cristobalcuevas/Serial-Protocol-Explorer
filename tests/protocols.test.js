import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildModbusRtu, bytesToHex, classifyResponse, crc16Modbus, makePayload,
  decodeFixedWidthFrame, DEVICE_FRAME_FIELDS, makeDelimitedPayload, parseHex,
  parseUartFormat, validateModbusRtu,
} from '../src/lib/protocols.ts';

test('parsea HEX con separadores y rechaza bytes incompletos', () => {
  assert.equal(bytesToHex(parseHex('0x01, 03-00_0A')), '01 03 00 0A');
  assert.throws(() => parseHex('ABC'), /HEX inválido/);
});

test('construye una consulta Modbus RTU con CRC16 en orden low-high', () => {
  const frame = buildModbusRtu(1, 3, 0, 1);
  assert.equal(bytesToHex(frame), '01 03 00 00 00 01 84 0A');
  assert.deepEqual(crc16Modbus(frame.slice(0, -2)), frame.slice(-2));
  assert.match(validateModbusRtu(new Uint8Array([1, 3, 2, 0, 42, 0x39, 0x9b]), 1), /VÁLIDO/);
});

test('rechaza direcciones Modbus no consultables y configura UART', () => {
  assert.throws(() => buildModbusRtu(0, 3, 0, 1), /dirección 1–247/);
  assert.deepEqual(parseUartFormat('8E1'), { dataBits: 8, parity: 'even', stopBits: 1, baudRate: 9600 });
});

test('genera payload ASCII con terminación y checksum', () => {
  assert.equal(bytesToHex(makePayload('A', 'ascii', 'xor', 'crlf')), '41 41 0D 0A');
});

test('construye una trama delimitada con sensor opcional', () => {
  const frame = makeDelimitedPayload(new TextEncoder().encode('32'), '@', '*', 1, 'L');
  assert.equal(new TextDecoder().decode(frame), '@01L32*');
  assert.equal(new TextDecoder().decode(makeDelimitedPayload(new TextEncoder().encode('dato'), '[', ']', null)), '[dato]');
  assert.throws(() => makeDelimitedPayload(new Uint8Array(), '@', '*', 30), /01 y 29/);
});

test('decodifica dirección decimal y medidas HEX de ancho fijo', () => {
  const frame = decodeFixedWidthFrame('@01ABC123FFF*', DEVICE_FRAME_FIELDS);
  assert.deepEqual(frame.fields.map(({ name, raw, value }) => ({ name, raw, value })), [
    { name: 'address', raw: '01', value: 1 },
    { name: 'voltage', raw: 'ABC', value: 2748 },
    { name: 'temperature', raw: '123', value: 291 },
    { name: 'level', raw: 'FFF', value: 4095 },
  ]);
  assert.throws(() => decodeFixedWidthFrame('@1ABC123FFF*', DEVICE_FRAME_FIELDS), /Longitud de datos incorrecta/);
  assert.throws(() => decodeFixedWidthFrame('@01ABZ123FFF*', DEVICE_FRAME_FIELDS), /Voltaje/);
  assert.throws(() => decodeFixedWidthFrame('01ABC123FFF', DEVICE_FRAME_FIELDS), /comenzar/);
});

test('clasifica como inválida una respuesta Modbus con CRC alterado', () => {
  assert.match(validateModbusRtu(new Uint8Array([1, 3, 2, 0, 42, 0, 0]), 1), /CRC no válido/);
});
