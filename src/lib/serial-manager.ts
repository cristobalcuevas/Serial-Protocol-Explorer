import type { UartConfig } from './protocols';

type DataHandler = (chunk: Uint8Array) => void;
type ErrorHandler = (error: Error) => void;

export class BrowserSerialManager {
  port: any = null;
  reader: any = null;
  readerTask: Promise<void> | null = null;
  closing = false;
  rxQueue: number[] = [];
  collectingTransaction = false;
  transactionActive = false;
  lastRxAt = 0;
  receiveOverflow = false;
  onData: DataHandler | null = null;
  onError: ErrorHandler | null = null;
  openedConfig: UartConfig | null = null;

  supported(): boolean {
    return typeof navigator !== 'undefined' && 'serial' in navigator;
  }

  async choosePort(): Promise<any> {
    if (!this.supported()) throw new Error('Este navegador no soporta Web Serial. Usa Chrome o Edge de escritorio.');
    // Must be invoked directly from a user gesture (button click).
    this.port = await (navigator as any).serial.requestPort();
    return this.port;
  }

  async permittedPorts(): Promise<any[]> {
    if (!this.supported()) return [];
    return await (navigator as any).serial.getPorts();
  }

  portDescription(): string {
    if (!this.port) return 'No se ha seleccionado un puerto.';
    const info = this.port.getInfo?.() ?? {};
    const vid = info.usbVendorId == null ? '—' : `0x${info.usbVendorId.toString(16).padStart(4, '0').toUpperCase()}`;
    const pid = info.usbProductId == null ? '—' : `0x${info.usbProductId.toString(16).padStart(4, '0').toUpperCase()}`;
    return `Puerto serie autorizado · VID ${vid} · PID ${pid}. El navegador no expone el nombre COM de Windows.`;
  }

  isOpen(): boolean {
    return !!this.port?.readable && !!this.port?.writable;
  }

  async open(config: UartConfig): Promise<void> {
    if (!this.port) throw new Error('Primero selecciona el puerto serie.');
    if (this.isOpen()) await this.close();
    this.closing = false;
    this.rxQueue = [];
    await this.port.open({
      baudRate: config.baudRate,
      dataBits: config.dataBits,
      parity: config.parity,
      stopBits: config.stopBits,
      flowControl: 'none',
      bufferSize: 4096,
    });
    this.openedConfig = config;
    this.readerTask = this.readLoop();
  }

  private async readLoop(): Promise<void> {
    while (!this.closing && this.port?.readable) {
      const reader = this.port.readable.getReader();
      this.reader = reader;
      try {
        while (!this.closing) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value?.length) {
            const chunk = new Uint8Array(value);
            this.lastRxAt = performance.now();
            if (this.collectingTransaction) {
              if (this.rxQueue.length + chunk.length > 65536) {
                this.receiveOverflow = true;
              } else {
                for (const byte of chunk) this.rxQueue.push(byte);
              }
            }
            this.onData?.(chunk);
          }
        }
      } catch (cause) {
        if (!this.closing) this.onError?.(cause instanceof Error ? cause : new Error(String(cause)));
      } finally {
        try { reader.releaseLock(); } catch { /* already released */ }
        if (this.reader === reader) this.reader = null;
      }
      break;
    }
  }

  async close(): Promise<void> {
    if (!this.port) return;
    this.closing = true;
    if (this.reader) {
      try { await this.reader.cancel(); } catch { /* stream already closed */ }
    }
    if (this.readerTask) {
      try { await this.readerTask; } catch { /* ignore close race */ }
    }
    this.readerTask = null;
    this.reader = null;
    if (this.port.readable || this.port.writable) {
      try { await this.port.close(); } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        if (!/already closed|closed/i.test(message)) throw cause;
      }
    }
    this.openedConfig = null;
    this.rxQueue = [];
    this.collectingTransaction = false;
  }

  async send(data: Uint8Array): Promise<void> {
    if (!this.isOpen()) throw new Error('El puerto no está abierto.');
    if (this.transactionActive) throw new Error('Hay una consulta en curso; espera a que termine antes de transmitir.');
    await this.write(data);
  }

  private async write(data: Uint8Array): Promise<void> {
    const writer = this.port.writable.getWriter();
    try {
      await writer.write(data);
    } finally {
      writer.releaseLock();
    }
  }

  async transact(data: Uint8Array, timeoutMs: number, idleGapMs: number, suppressEcho = true): Promise<Uint8Array> {
    if (!this.isOpen()) throw new Error('El puerto no está abierto.');
    if (this.transactionActive) throw new Error('Ya hay una consulta serie en curso.');
    this.transactionActive = true;
    const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    try {
      // Drain the line to a quiet state before starting a new request, so late
      // bytes from the previous response are not attributed to this one.
      while (performance.now() - this.lastRxAt < idleGapMs) await wait(Math.min(4, idleGapMs));
      this.rxQueue = [];
      this.receiveOverflow = false;
      this.collectingTransaction = true;
      await this.write(data);
      const started = performance.now();
      let seenLength = 0;
      let lastByteAt = 0;
      while (performance.now() - started < timeoutMs) {
        if (this.rxQueue.length > seenLength) {
          seenLength = this.rxQueue.length;
          lastByteAt = this.lastRxAt;
        }
        if (this.receiveOverflow) throw new Error('La respuesta excedió el límite de 65.536 bytes y se descartó.');
        if (this.rxQueue.length && lastByteAt && performance.now() - lastByteAt >= idleGapMs) break;
        await wait(4);
      }
      let received = new Uint8Array(this.rxQueue);
      this.collectingTransaction = false;
      this.rxQueue = [];
      if (suppressEcho && received.length === data.length && received.every((value, i) => value === data[i])) return new Uint8Array();
      if (suppressEcho && received.length > data.length && data.every((value, i) => received[i] === value)) received = received.slice(data.length);
      return received;
    } finally {
      this.collectingTransaction = false;
      this.transactionActive = false;
      this.rxQueue = [];
    }
  }
}
