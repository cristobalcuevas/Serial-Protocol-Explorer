export type UartFormat = '8N1' | '8E1' | '8O1' | '8N2' | '7E1' | '7O1' | '7N2';
export type UartConfig = { baudRate: number; dataBits: 7 | 8; parity: 'none' | 'even' | 'odd'; stopBits: 1 | 2 };
export type ProtocolKind = 'Modbus RTU 03' | 'Modbus RTU 04' | 'Modbus ASCII 03' | 'ASCII exploratorio' | 'Binario experimental' | 'Plantilla personalizada';
export type ScanJob = { uart: UartConfig; uartLabel: UartFormat; protocol: string; address: number | null; tx: Uint8Array; kind: 'rtu' | 'ascii-modbus' | 'text' | 'binary' | 'custom'; functionCode?: number };
export type ScanRecord = { timestamp: string; baud: number; uart: string; protocol: string; address: string; tx_hex: string; rx_hex: string; assessment: string };
export type FixedWidthField = { name: string; label: string; width: number; radix: 10 | 16 };
export type DecodedField = FixedWidthField & { raw: string; value: number };
export type DecodedFrame = { raw: string; fields: DecodedField[] };

export const BAUD_OPTIONS = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400];
export const UART_FORMATS: UartFormat[] = ['8N1', '8E1', '8O1', '8N2', '7E1', '7O1', '7N2'];
export const DEVICE_FRAME_FIELDS: FixedWidthField[] = [
  { name: 'address', label: 'Dirección', width: 2, radix: 10 },
  { name: 'voltage', label: 'Voltaje', width: 3, radix: 16 },
  { name: 'temperature', label: 'Temperatura', width: 3, radix: 16 },
  { name: 'level', label: 'Nivel', width: 3, radix: 16 },
];

export function parseUartFormat(format: UartFormat): UartConfig {
  const match = /^(7|8)(N|E|O)(1|2)$/.exec(format);
  if (!match) throw new Error(`Formato UART no válido: ${format}`);
  return {
    dataBits: Number(match[1]) as 7 | 8,
    parity: match[2] === 'N' ? 'none' : match[2] === 'E' ? 'even' : 'odd',
    stopBits: Number(match[3]) as 1 | 2,
    baudRate: 9600,
  };
}

export function parseHex(input: string): Uint8Array {
  const cleaned = input.replace(/0x/gi, '').replace(/[\s,:;_-]+/g, '');
  if (!cleaned) return new Uint8Array();
  if (!/^[0-9a-f]+$/i.test(cleaned) || cleaned.length % 2 !== 0) {
    throw new Error('HEX inválido: usa pares de dígitos, separados opcionalmente por espacios.');
  }
  const out = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(data: ArrayLike<number>): string {
  return Array.from(data, (b) => Number(b).toString(16).padStart(2, '0').toUpperCase()).join(' ');
}

export function bytesToAscii(data: ArrayLike<number>): string {
  return Array.from(data, (b) => b >= 32 && b <= 126 ? String.fromCharCode(b) : '.').join('');
}

export function crc16Modbus(data: ArrayLike<number>): Uint8Array {
  let crc = 0xffff;
  for (const value of Array.from(data)) {
    crc ^= value;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 1) ? ((crc >>> 1) ^ 0xa001) : (crc >>> 1);
  }
  return new Uint8Array([crc & 0xff, (crc >>> 8) & 0xff]);
}

export function xorChecksum(data: ArrayLike<number>): number {
  return Array.from(data).reduce((acc, value) => acc ^ value, 0);
}
export function sumChecksum(data: ArrayLike<number>): number {
  return Array.from(data).reduce((acc, value) => (acc + value) & 0xff, 0);
}
export function lrcChecksum(data: ArrayLike<number>): number {
  return (-sumChecksum(data)) & 0xff;
}

export function buildModbusRtu(address: number, fn: 3 | 4, register: number, quantity: number): Uint8Array {
  if (address < 1 || address > 247) throw new Error('Para Modbus RTU de lectura usa dirección 1–247. La dirección 0 es broadcast y no se espera respuesta.');
  if (register < 0 || register > 0xffff) throw new Error('Registro fuera de rango (0–65535).');
  if (quantity < 1 || quantity > 125) throw new Error('Cantidad Modbus válida: 1–125 registros.');
  const body = new Uint8Array([address, fn, register >>> 8, register & 0xff, quantity >>> 8, quantity & 0xff]);
  const crc = crc16Modbus(body);
  return new Uint8Array([...body, ...crc]);
}

export function buildModbusAscii(address: number, fn: 3 | 4, register: number, quantity: number): Uint8Array {
  if (address < 1 || address > 247) throw new Error('Para Modbus ASCII de lectura usa dirección 1–247.');
  const body = new Uint8Array([address, fn, register >>> 8, register & 0xff, quantity >>> 8, quantity & 0xff]);
  const data = new Uint8Array([...body, lrcChecksum(body)]);
  return new TextEncoder().encode(`:${bytesToHex(data).replaceAll(' ', '')}\r\n`);
}

export function validateModbusRtu(rx: Uint8Array, address: number): string {
  if (rx.length < 5) return 'RX capturada; insuficiente para validar Modbus RTU';
  if (rx[0] !== address) return 'RX capturada; byte de dirección distinto';
  const fn = rx[1];
  if (![0x03, 0x04, 0x83, 0x84].includes(fn)) return 'RX capturada; función distinta de 03/04';
  const calculated = crc16Modbus(rx.slice(0, -2));
  if (calculated[0] === rx[rx.length - 2] && calculated[1] === rx[rx.length - 1]) {
    return (fn & 0x80) ? 'MODBUS RTU VÁLIDO · respuesta de excepción' : 'MODBUS RTU VÁLIDO · dirección, función y CRC';
  }
  return 'RX capturada; CRC no válido o trama parcial';
}

export function validateModbusAscii(rx: Uint8Array, address: number): string {
  try {
    const text = new TextDecoder().decode(rx).trim();
    if (!text.startsWith(':')) return 'RX capturada; no inicia con :';
    const data = parseHex(text.slice(1));
    if (data.length < 3) return 'RX capturada; trama ASCII demasiado corta';
    if (data[0] !== address) return 'RX capturada; dirección distinta';
    return sumChecksum(data) === 0 ? 'MODBUS ASCII VÁLIDO · LRC correcto' : 'RX capturada; LRC no válido';
  } catch {
    return 'RX capturada; formato Modbus ASCII no reconocido';
  }
}

export function buildAddressCandidates(mode: string, start: number, end: number): number[] {
  // Generic serial address search: all byte values, or an inclusive user-defined range.
  if (mode === 'all') return Array.from({ length: 256 }, (_, i) => i);
  if (mode !== 'range') throw new Error(`Modo de direcciones desconocido: ${mode}`);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > 255 || start > end) {
    throw new Error('Rango de dirección inválido. Debe estar entre 0 y 255.');
  }
  return Array.from({ length: end - start + 1 }, (_, i) => start + i);
}

export function buildJobs(args: {
  bauds: number[]; formats: UartFormat[]; addresses: number[]; protocols: string[];
  register: number; quantity: number; customTemplate?: string; customChecksum?: string;
}): ScanJob[] {
  const jobs: ScanJob[] = [];
  const texts = ['?\r', '?\r\n', 'ID?\r\n', 'VER?\r\n', 'STATUS?\r\n', 'HELP\r\n', 'INFO\r\n'];
  const customTemplate = args.customTemplate?.trim();
  for (const baud of args.bauds) for (const format of args.formats) {
    const uart = { ...parseUartFormat(format), baudRate: baud };
    for (const protocol of args.protocols) {
      if (protocol === 'rtu03' || protocol === 'rtu04') {
        const fn = protocol === 'rtu03' ? 3 : 4;
        for (const address of args.addresses) {
          if (address === 0 || address > 247) continue; // Modbus broadcast/reserved range is not useful for read polling.
          jobs.push({ uart, uartLabel: format, protocol: `Modbus RTU ${fn.toString().padStart(2, '0')}`, address, tx: buildModbusRtu(address, fn as 3 | 4, args.register, args.quantity), kind: 'rtu', functionCode: fn });
        }
      } else if (protocol === 'ascii-modbus') {
        for (const address of args.addresses) {
          if (address === 0 || address > 247) continue;
          jobs.push({ uart, uartLabel: format, protocol: 'Modbus ASCII 03', address, tx: buildModbusAscii(address, 3, args.register, args.quantity), kind: 'ascii-modbus', functionCode: 3 });
        }
      } else if (protocol === 'text') {
        for (const query of texts) jobs.push({ uart, uartLabel: format, protocol: `ASCII ${JSON.stringify(query)}`, address: null, tx: new TextEncoder().encode(query), kind: 'text' });
      } else if (protocol === 'binary') {
        for (const address of args.addresses) {
          const candidates: Array<[string, number[]]> = [
            ['STX ADDR ETX', [0x02, address, 0x03]],
            ['STX ADDR 01 ETX', [0x02, address, 0x01, 0x03]],
            ['SOH ADDR ENQ', [0x01, address, 0x05]],
            ['ENQ ADDR', [0x05, address]],
          ];
          for (const [label, bytes] of candidates) jobs.push({ uart, uartLabel: format, protocol: label, address, tx: new Uint8Array(bytes), kind: 'binary' });
        }
      } else if (protocol === 'custom' && customTemplate) {
        for (const address of args.addresses) {
          let body = parseHex(customTemplate.replaceAll('{ADDR}', address.toString(16).padStart(2, '0')));
          if (args.customChecksum === 'crc') body = new Uint8Array([...body, ...crc16Modbus(body)]);
          else if (args.customChecksum === 'xor') body = new Uint8Array([...body, xorChecksum(body)]);
          else if (args.customChecksum === 'sum') body = new Uint8Array([...body, sumChecksum(body)]);
          jobs.push({ uart, uartLabel: format, protocol: 'Plantilla personalizada', address, tx: body, kind: 'custom' });
        }
      }
    }
  }
  return jobs;
}

export function endingBytes(ending: string): Uint8Array {
  switch (ending) {
    case 'cr': return new Uint8Array([0x0d]);
    case 'lf': return new Uint8Array([0x0a]);
    case 'crlf': return new Uint8Array([0x0d, 0x0a]);
    case 'lfcr': return new Uint8Array([0x0a, 0x0d]);
    default: return new Uint8Array();
  }
}

export function makePayload(input: string, mode: string, checksum: string, ending: string): Uint8Array {
  let body = mode === 'ascii' ? new TextEncoder().encode(input) : parseHex(input);
  if (checksum !== 'none') {
    let tail: Uint8Array;
    switch (checksum) {
      case 'crc': tail = crc16Modbus(body); break;
      case 'xor': tail = new Uint8Array([xorChecksum(body)]); break;
      case 'sum': tail = new Uint8Array([sumChecksum(body)]); break;
      case 'lrc': tail = new Uint8Array([lrcChecksum(body)]); break;
      default: tail = new Uint8Array();
    }
    body = new Uint8Array([...body, ...tail]);
  }
  return new Uint8Array([...body, ...endingBytes(ending)]);
}

export function makeDelimitedPayload(
  payload: Uint8Array,
  start: string,
  end: string,
  sensor: number | null = null,
  beforePayload = '',
): Uint8Array {
  if (sensor !== null && (!Number.isInteger(sensor) || sensor < 1 || sensor > 29)) {
    throw new Error('El número de sensor debe estar entre 01 y 29.');
  }
  const encoder = new TextEncoder();
  const sensorBytes = sensor === null ? new Uint8Array() : encoder.encode(String(sensor).padStart(2, '0'));
  return new Uint8Array([
    ...encoder.encode(start),
    ...sensorBytes,
    ...encoder.encode(beforePayload),
    ...payload,
    ...encoder.encode(end),
  ]);
}

export function decodeFixedWidthFrame(
  frame: string,
  fields: FixedWidthField[],
  startMarker = '@',
  endMarker = '*',
): DecodedFrame {
  if (!startMarker || !endMarker) throw new Error('Los marcadores de inicio y final no pueden estar vacíos.');
  if (!frame.startsWith(startMarker) || !frame.endsWith(endMarker)) {
    throw new Error(`La trama debe comenzar con «${startMarker}» y terminar con «${endMarker}».`);
  }
  const content = frame.slice(startMarker.length, frame.length - endMarker.length);
  const expectedLength = fields.reduce((total, field) => total + field.width, 0);
  if (content.length !== expectedLength) {
    throw new Error(`Longitud de datos incorrecta: se esperaban ${expectedLength} caracteres y se recibieron ${content.length}.`);
  }
  let offset = 0;
  const decoded = fields.map((field) => {
    if (!field.name || !Number.isInteger(field.width) || field.width < 1) {
      throw new Error('La definición de campos contiene un nombre o ancho no válido.');
    }
    const raw = content.slice(offset, offset + field.width);
    offset += field.width;
    const valid = field.radix === 16 ? /^[0-9a-f]+$/i.test(raw) : field.radix === 10 ? /^\d+$/.test(raw) : false;
    if (!valid) throw new Error(`El campo «${field.label}» no contiene un valor válido en base ${field.radix}.`);
    return { ...field, raw, value: Number.parseInt(raw, field.radix) };
  });
  return { raw: frame, fields: decoded };
}

export function classifyResponse(rx: Uint8Array, job: ScanJob): string {
  if (!rx.length) return 'Sin respuesta RX (o solo eco local)';
  if (job.kind === 'rtu' && job.address !== null) return validateModbusRtu(rx, job.address);
  if (job.kind === 'ascii-modbus' && job.address !== null) return validateModbusAscii(rx, job.address);
  const ascii = bytesToAscii(rx);
  if (job.kind === 'text' && /[A-Za-z0-9]/.test(ascii)) return 'RX capturada · respuesta con caracteres imprimibles';
  return `RX capturada · ${rx.length} byte(s); correlacionar con DI/DE y repetir prueba`;
}
