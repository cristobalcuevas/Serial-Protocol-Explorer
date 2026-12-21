import { BrowserSerialManager } from '../lib/serial-manager';
import {
  buildAddressCandidates, buildJobs, bytesToAscii, bytesToHex,
  classifyResponse, decodeFixedWidthFrame, DEVICE_FRAME_FIELDS, makeDelimitedPayload,
  makePayload, parseHex, parseUartFormat, type ScanRecord, type UartFormat,
} from '../lib/protocols';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`No se encontró #${id}`);
  return node as T;
};
// Some tools are intentionally removable from the page. Optional controls must
// never prevent the rest of the application (especially Descubrimiento) from initializing.
const optional = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
  document.getElementById(id) as T | null;
const manager = new BrowserSerialManager();
let scanning = false;
let stopScan = false;
let stopPeriodic = false;
let activePayload = new Uint8Array();
let terminalRxBytes = 0;
let terminalTxFrames = 0;
let pendingRxChunks: Uint8Array[] = [];
let pendingRxTimer: ReturnType<typeof setTimeout> | undefined;
let rxLineBuffer: number[] = [];
let periodicRunning = false;
let testsThisSession = 0;
let responsesThisSession = 0;
let history = loadHistory();

function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
const chileDateTimeFormatter = new Intl.DateTimeFormat('es-CL', {
  timeZone: 'America/Santiago',
  day: '2-digit', month: '2-digit', year: 'numeric',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
  hourCycle: 'h23',
});
function formatChileDateTime(value: string | number | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const parts = chileDateTimeFormatter.formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? '';
  return `${part('day')}-${part('month')}-${part('year')} ${part('hour')}:${part('minute')}:${part('second')}`;
}
function timeLabel(): string { return formatChileDateTime(new Date()); }
function esc(value: unknown): string { return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c] ?? c); }
function log(target: HTMLElement, message: string, max = 500): void {
  const rows = (target.textContent ?? '').split('\n'); rows.push(`[${timeLabel()}] ${message}`);
  target.textContent = rows.slice(-max).join('\n');
}
const sysLog = (message: string): void => log($('global-log'), message);
function updateTerminalCounters(): void {
  const rx = optional('terminal-rx-count'); if (rx) rx.textContent = terminalRxBytes.toLocaleString('es-CL');
  const tx = optional('terminal-tx-count'); if (tx) tx.textContent = terminalTxFrames.toLocaleString('es-CL');
}
const monitorLog = (message: string, kind: 'rx' | 'tx' | 'system' = 'system'): void => {
  const target = optional<HTMLDivElement>('monitor-log');
  if (!target) { sysLog(message); return; }
  const timestamp = timeLabel();
  const color = kind === 'rx' ? 'text-emerald-300' : kind === 'tx' ? 'text-sky-300' : 'text-slate-400';
  for (const line of message.split('\n')) {
    const row = document.createElement('div');
    row.className = `mb-0.5 min-h-5 rounded px-1 py-px font-mono text-xs leading-5 whitespace-pre-wrap [overflow-wrap:anywhere] transition-colors hover:bg-slate-700/30 ${color}`;
    const time = document.createElement('span');
    time.className = 'text-slate-500';
    time.textContent = `[${timestamp}] `;
    row.append(time, document.createTextNode(line));
    target.appendChild(row);
  }
  while (target.children.length > 1500) target.firstElementChild?.remove();
  if (optional<HTMLInputElement>('monitor-autoscroll')?.checked ?? true) target.scrollTop = target.scrollHeight;
  const last = optional('terminal-last-event'); if (last) last.textContent = `${kind.toUpperCase()} · ${timeLabel()}`;
};
const HISTORY_STORAGE_KEY = 'serial-protocol-discovery-history';
const LEGACY_HISTORY_STORAGE_KEY = 'svb101-discovery-history';
function readSetting(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function writeSetting(key: string, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* Preferences are optional. */ }
}
function loadHistory(): ScanRecord[] {
  try {
    const saved = localStorage.getItem(HISTORY_STORAGE_KEY) ?? localStorage.getItem(LEGACY_HISTORY_STORAGE_KEY) ?? '[]';
    const parsed: unknown = JSON.parse(saved);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((row): row is ScanRecord => row && typeof row === 'object'
      && typeof row.timestamp === 'string' && typeof row.tx_hex === 'string'
      && typeof row.rx_hex === 'string' && typeof row.assessment === 'string').slice(-1000);
  } catch { return []; }
}
function saveHistory(): void {
  history = history.slice(-1000);
  try { localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(history)); }
  catch {
    history = history.slice(-500);
    try { localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(history)); }
    catch (e) { sysLog(`No se pudo guardar el historial local: ${String(e)}`); }
  }
}
function download(filename: string, content: string, type = 'text/plain;charset=utf-8'): void {
  const blob = new Blob([content], { type }); const url = URL.createObjectURL(blob); const a = document.createElement('a');
  a.href = url; a.download = filename; a.click(); URL.revokeObjectURL(url);
}
function csv(rows: ScanRecord[]): string {
  const cols: Array<keyof ScanRecord> = ['timestamp','baud','uart','protocol','address','tx_hex','rx_hex','assessment'];
  const q = (v: unknown) => `"${String(v ?? '').replaceAll('"','""')}"`;
  return '\uFEFF' + [cols.join(';'), ...rows.map((r) => cols.map((c) => q(r[c])).join(';'))].join('\r\n');
}
function uartConfig(prefix = '') {
  const baudRate = Number(($(`${prefix}baud`) as HTMLSelectElement).value);
  // The overview page uses 'uart-format'; the monitor uses 'monitor-format'.
  // Keep compatibility with older markup that used just 'format'.
  const formatId = prefix ? `${prefix}format` : (document.getElementById('uart-format') ? 'uart-format' : 'format');
  const format = ($(formatId) as HTMLSelectElement).value as UartFormat;
  return { ...parseUartFormat(format), baudRate, format };
}
function setConnected(open: boolean): void {
  ['sidebar-dot','header-dot'].forEach((id) => {
    const dot = optional(id);
    if (!dot) return;
    dot.classList.toggle('bg-emerald-500', open);
    dot.classList.toggle('bg-slate-400', !open);
    dot.classList.toggle('shadow-[0_0_8px_rgba(16,185,129,0.65)]', open);
  });
  $('sidebar-connection').textContent = open ? 'Puerto abierto' : 'Puerto desconectado';
  $('header-status').textContent = open ? 'Puerto abierto' : manager.port ? 'Puerto seleccionado' : 'Sin conexión';
  $('connect-btn').textContent = manager.port ? 'Conectar puerto' : 'Conectar puerto';
  ($('connect-btn') as HTMLButtonElement).disabled = manager.port;
  ($('disconnect-btn') as HTMLButtonElement).disabled = !manager.port;
  const genSend = optional<HTMLButtonElement>('gen-send-btn'); if (genSend) genSend.disabled = !manager.isOpen() || !activePayload.length || periodicRunning;
  const periodStart = optional<HTMLButtonElement>('period-start-btn'); if (periodStart) periodStart.disabled = !manager.isOpen() || periodicRunning || !activePayload.length;
  const periodStop = optional<HTMLButtonElement>('period-stop-btn'); if (periodStop) periodStop.disabled = !periodicRunning;
  const monitorClose = optional<HTMLButtonElement>('monitor-close-btn'); if (monitorClose) monitorClose.disabled = !manager.isOpen();
  const scanStart = optional<HTMLButtonElement>('scan-start-btn'); if (scanStart) scanStart.disabled = !manager.port || scanning;
  const terminalStatus = optional('terminal-status'); if (terminalStatus) terminalStatus.textContent = open ? 'Puerto abierto' : manager.port ? 'Puerto autorizado · cerrado' : 'Desconectado';
  const terminalIndicator = optional('terminal-indicator');
  if (terminalIndicator) {
    terminalIndicator.classList.toggle('bg-emerald-400', open);
    terminalIndicator.classList.toggle('bg-slate-500', !open);
    terminalIndicator.classList.toggle('shadow-[0_0_8px_rgba(52,211,153,0.65)]', open);
  }
  $('metric-port').textContent = manager.port ? 'Puerto autorizado' : 'No seleccionada';
}
function setUartMetric(baud: number, format: string): void { $('metric-uart').textContent = `${baud} · ${format}`; }
function updatePortInfo(message?: string): void { $('port-info').textContent = message ?? manager.portDescription(); }
function renderHistory(): void {
  const body = $('history-table');
  if (!history.length) { body.innerHTML = '<tr><td colspan="7" class="px-3 py-6 text-center text-slate-500">Sin resultados almacenados.</td></tr>'; return; }
  const cell = (value: unknown, mono = false) => `<td class="border-b border-slate-100 px-3 py-2 align-top text-slate-700 ${mono ? 'whitespace-nowrap font-mono tabular-nums text-slate-600' : ''}">${esc(value)}</td>`;
  body.innerHTML = history.slice(-300).reverse().map((r) => `<tr class="hover:bg-slate-50">${cell(formatChileDateTime(r.timestamp))}${cell(`${r.baud} ${r.uart}`)}${cell(r.protocol)}${cell(r.address)}${cell(r.tx_hex, true)}${cell(r.rx_hex || '—', true)}${cell(r.assessment)}</tr>`).join('');
}
function renderScanRow(record: ScanRecord): void {
  const body = $('scan-table'); if (body.querySelector('td[colspan="7"]')) body.innerHTML = '';
  const tr = document.createElement('tr');
  tr.className = 'hover:bg-slate-50';
  const cell = (value: unknown, mono = false) => `<td class="border-b border-slate-100 px-3 py-2 align-top text-slate-700 ${mono ? 'whitespace-nowrap font-mono tabular-nums text-slate-600' : ''}">${esc(value)}</td>`;
  tr.innerHTML = `${cell(formatChileDateTime(record.timestamp))}${cell(`${record.baud} ${record.uart}`)}${cell(record.protocol)}${cell(record.address)}${cell(record.tx_hex, true)}${cell(record.rx_hex || '—', true)}${cell(record.assessment)}`;
  body.prepend(tr);
  if (body.children.length > 500) body.lastElementChild?.remove();
  const resultsScroller = optional<HTMLDivElement>('scan-results-scroll');
  const autoScroll = optional<HTMLInputElement>('scan-autoscroll');
  if (resultsScroller && (autoScroll?.checked ?? true)) resultsScroller.scrollTop = 0;
}
function refreshMetrics(): void { $('metric-tests').textContent = String(testsThisSession); $('metric-responses').textContent = String(responsesThisSession); }

// Main navigation
for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('.tab-btn'))) {
  button.addEventListener('click', () => {
    document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((tab) => {
      const selected = tab === button;
      tab.classList.toggle('border-sky-200', selected);
      tab.classList.toggle('bg-sky-100', selected);
      tab.classList.toggle('text-sky-800', selected);
      tab.classList.toggle('border-transparent', !selected);
      tab.classList.toggle('text-slate-600', !selected);
      if (selected) tab.setAttribute('aria-current', 'page');
      else tab.removeAttribute('aria-current');
    });
    document.querySelectorAll<HTMLElement>('.tab-pane').forEach((pane) => {
      pane.classList.toggle('hidden', pane.id !== `tab-${button.dataset.tab}`);
    });
  });
}

// Serial monitor callbacks. Web Serial reports the adapter byte stream, not external GPIO signals.
function flushMonitorRx(): void {
  pendingRxTimer = undefined;
  if (!pendingRxChunks.length) return;
  const length = pendingRxChunks.reduce((total, chunk) => total + chunk.length, 0);
  const data = new Uint8Array(length);
  let offset = 0;
  for (const chunk of pendingRxChunks) {
    data.set(chunk, offset);
    offset += chunk.length;
  }
  pendingRxChunks = [];
  const view = optional<HTMLSelectElement>('monitor-view')?.value ?? 'both';
  const formatSegment = (bytes: Uint8Array): string => {
    const ascii = Array.from(bytes, (byte) => byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : '.').join('');
    if (view === 'ascii') return ascii;
    if (view === 'hex') return bytesToHex(bytes);
    return `${bytesToHex(bytes).padEnd(47)}   | ${ascii}`;
  };
  const ending = optional<HTMLSelectElement>('monitor-line-ending')?.value ?? 'crlf';
  if (ending === 'none') {
    for (let start = 0; start < data.length; start += 16) {
      monitorLog(formatSegment(data.subarray(start, Math.min(start + 16, data.length))), 'rx');
    }
    return;
  }

  for (const byte of data) rxLineBuffer.push(byte);
  const delimiter = ending === 'cr' ? [13]
    : ending === 'lf' ? [10]
    : ending === 'crlf' ? [13, 10]
    : ending === 'null' ? [0] : [3];
  let segmentStart = 0;
  for (let i = 0; i <= rxLineBuffer.length - delimiter.length;) {
    const matches = delimiter.every((byte, index) => rxLineBuffer[i + index] === byte);
    if (!matches) { i++; continue; }
    const segment = new Uint8Array(rxLineBuffer.slice(segmentStart, i));
    monitorLog(formatSegment(segment), 'rx');
    i += delimiter.length;
    segmentStart = i;
  }
  rxLineBuffer = rxLineBuffer.slice(segmentStart);
}
const rxLineEndingControl = optional<HTMLSelectElement>('monitor-line-ending');
if (rxLineEndingControl) {
  const savedEnding = readSetting('serial-monitor-rx-line-ending');
  if (savedEnding && Array.from(rxLineEndingControl.options).some((option) => option.value === savedEnding)) {
    rxLineEndingControl.value = savedEnding;
  }
  rxLineEndingControl.addEventListener('change', () => {
    rxLineBuffer = [];
    writeSetting('serial-monitor-rx-line-ending', rxLineEndingControl.value);
  });
}
let liveFrameCapture = '';
let capturingLiveFrame = false;
function decodeDisplayedFrame(raw: string, source: 'live' | 'manual' = 'manual'): void {
  const input = $('decoder-input') as HTMLTextAreaElement;
  const status = $('decoder-status');
  const result = $('decoder-result');
  input.value = raw;
  try {
    const decoded = decodeFixedWidthFrame(raw.trim(), DEVICE_FRAME_FIELDS);
    result.replaceChildren();
    for (const field of decoded.fields) {
      const item = document.createElement('div');
      item.className = 'rounded-lg border border-slate-200 bg-slate-50 p-3';
      const label = document.createElement('dt');
      label.className = 'text-xs font-semibold text-slate-600';
      label.textContent = field.label;
      const value = document.createElement('dd');
      value.className = 'mt-1 font-mono text-sm font-bold text-slate-950';
      value.textContent = field.name === 'address'
        ? `${field.raw} (dirección ${field.value})`
        : `${field.raw} HEX = ${field.value} decimal`;
      item.append(label, value);
      result.append(item);
    }
    status.textContent = source === 'live' ? 'Trama detectada en recepción.' : 'Trama decodificada.';
    status.className = 'text-xs font-medium text-emerald-800';
  } catch (error) {
    result.replaceChildren();
    status.textContent = error instanceof Error ? error.message : String(error);
    status.className = 'text-xs font-medium text-rose-800';
  }
}
function inspectIncomingFrame(chunk: Uint8Array): void {
  for (const byte of chunk) {
    if (byte === 0x40) {
      capturingLiveFrame = true;
      liveFrameCapture = '@';
      continue;
    }
    if (!capturingLiveFrame) continue;
    if (byte < 0x20 || byte > 0x7e) {
      capturingLiveFrame = false;
      liveFrameCapture = '';
      continue;
    }
    liveFrameCapture += String.fromCharCode(byte);
    if (byte === 0x2a) {
      decodeDisplayedFrame(liveFrameCapture, 'live');
      capturingLiveFrame = false;
      liveFrameCapture = '';
    } else if (liveFrameCapture.length > 128) {
      capturingLiveFrame = false;
      liveFrameCapture = '';
    }
  }
}
$('decoder-run-btn').addEventListener('click', () => decodeDisplayedFrame(($('decoder-input') as HTMLTextAreaElement).value));
$('decoder-clear-btn').addEventListener('click', () => {
  ($('decoder-input') as HTMLTextAreaElement).value = '';
  $('decoder-result').replaceChildren();
  $('decoder-status').textContent = 'Esperando una trama completa.';
  $('decoder-status').className = 'text-xs font-medium text-slate-700';
});
$('decoder-input').addEventListener('keydown', (event) => {
  if (event.ctrlKey && event.key === 'Enter') { event.preventDefault(); decodeDisplayedFrame(($('decoder-input') as HTMLTextAreaElement).value); }
});
manager.onData = (chunk) => {
  if (scanning) return;
  inspectIncomingFrame(chunk);
  terminalRxBytes += chunk.length; updateTerminalCounters();
  pendingRxChunks.push(chunk.slice());
  if (pendingRxTimer) clearTimeout(pendingRxTimer);
  pendingRxTimer = setTimeout(flushMonitorRx, 40);
  sysLog(`RX ${bytesToHex(chunk)}`);
};
manager.onError = (error) => { sysLog(`Error RX: ${error.message}`); updatePortInfo(`Error de lectura: ${error.message}`); const status=optional('terminal-status'); if(status) status.textContent='Error de recepción'; monitorLog(`ERROR RX · ${error.message}`); };

async function choosePort(): Promise<void> {
  if (!manager.supported()) { updatePortInfo('Web Serial no está disponible. Usa Chrome o Edge de escritorio en HTTPS o localhost.'); return; }
  try { await manager.choosePort(); updatePortInfo(); sysLog(`Puerto seleccionado. ${manager.portDescription()}`); setConnected(false); }
  catch (error) { if ((error as DOMException)?.name !== 'NotFoundError') sysLog(`Selección cancelada/error: ${String(error)}`); }
}
async function openOverview(): Promise<void> {
  if (!manager.port) { await choosePort(); if (!manager.port) return; }
  try {
    const cfg = uartConfig(); await manager.open(cfg); setUartMetric(cfg.baudRate,cfg.format); setConnected(true);
    updatePortInfo(`${manager.portDescription()} · abierto a ${cfg.baudRate} ${cfg.format}`); sysLog(`Puerto abierto: ${cfg.baudRate} ${cfg.format}`);
  } catch (error) { sysLog(`No se pudo abrir: ${String(error)}`); updatePortInfo(String(error)); }
}
async function disconnect(): Promise<void> {
  stopScan = true; stopPeriodic = true;
  try { await manager.close(); } catch (error) { sysLog(`Cierre: ${String(error)}`); }
  setConnected(false); updatePortInfo(manager.port ? manager.portDescription() : 'Puerto cerrado.');
  monitorLog('SYS · Puerto cerrado.'); sysLog('Puerto cerrado.');
}
$('choose-port-btn').addEventListener('click', choosePort);
$('connect-btn').addEventListener('click', openOverview);
$('open-port-btn').addEventListener('click', openOverview);
$('disconnect-btn').addEventListener('click', disconnect);
$('refresh-ports-btn').addEventListener('click', async () => {
  try { const ports = await manager.permittedPorts(); updatePortInfo(`${ports.length} puerto(s) autorizado(s). Pulsa «Elegir puerto serie» para seleccionar. Web Serial no expone el nombre COM de Windows.`); }
  catch (e) { updatePortInfo(String(e)); }
});

// No device-specific DIP-switch assumptions: address candidates are generic 0–255 or a user range.

// Unified Hterm-like terminal: RX monitor + frame generator + one-shot/periodic TX.
async function openMonitor(): Promise<void> {
  if (!manager.port) { await choosePort(); if (!manager.port) return; }
  try {
    const cfg = uartConfig('monitor-');
    await manager.open(cfg);
    setConnected(true); setUartMetric(cfg.baudRate, cfg.format);
    monitorLog(`SYS · Puerto abierto · ${cfg.baudRate} ${cfg.format}`);
    updatePortInfo(`${manager.portDescription()} · abierto a ${cfg.baudRate} ${cfg.format}`);
  } catch (error) {
    monitorLog(`ERROR · ${String(error)}`); updatePortInfo(String(error));
  }
}
$('monitor-open-btn').addEventListener('click', openMonitor);
$('monitor-close-btn').addEventListener('click', disconnect);
$('monitor-clear-btn').addEventListener('click', () => {
  $('monitor-log').innerHTML = '';
  const last = optional('terminal-last-event'); if (last) last.textContent = 'Monitor limpiado';
});
$('monitor-export-btn').addEventListener('click', () => download('serial-terminal.txt', $('monitor-log').innerText ?? ''));

function previewPayload(): Uint8Array {
  let data = makePayload(
    ($('gen-payload') as HTMLTextAreaElement).value,
    ($('gen-mode') as HTMLSelectElement).value,
    ($('gen-checksum') as HTMLSelectElement).value,
    ($('gen-ending') as HTMLSelectElement).value,
  );
  if (($('gen-frame-mode') as HTMLSelectElement).value === 'delimited') {
    const sensor = optional<HTMLInputElement>('gen-frame-sensor-enabled')?.checked
      ? Number(($('gen-frame-sensor') as HTMLInputElement).value)
      : null;
    data = makeDelimitedPayload(
      data,
      ($('gen-frame-start') as HTMLInputElement).value,
      ($('gen-frame-end') as HTMLInputElement).value,
      sensor,
      ($('gen-frame-middle') as HTMLInputElement).value,
    );
  }
  activePayload = data;
  $('gen-preview').textContent = `${data.length} byte(s)\nHEX: ${bytesToHex(data)}\nASCII: ${bytesToAscii(data)}`;
  const send = optional<HTMLButtonElement>('gen-send-btn'); if (send) send.disabled = !manager.isOpen() || !data.length || periodicRunning;
  const periodic = optional<HTMLButtonElement>('period-start-btn'); if (periodic) periodic.disabled = !manager.isOpen() || !data.length || periodicRunning;
  return data;
}
function refreshPreviewSafe(): void {
  try { previewPayload(); }
  catch (error) {
    activePayload = new Uint8Array();
    $('gen-preview').textContent = `Error de trama: ${error instanceof Error ? error.message : String(error)}`;
    const send = optional<HTMLButtonElement>('gen-send-btn'); if (send) send.disabled = true;
    const periodic = optional<HTMLButtonElement>('period-start-btn'); if (periodic) periodic.disabled = true;
  }
}
async function sendGeneratedOnce(): Promise<void> {
  try {
    if (scanning) throw new Error('Detén el descubrimiento antes de transmitir desde el terminal.');
    const data = previewPayload();
    if (!data.length) throw new Error('La trama está vacía.');
    if (!manager.isOpen()) throw new Error('Abre el puerto serie primero.');
    if ((optional<HTMLInputElement>('tx-confirm')?.checked ?? true) && !confirm(`Transmitir ${bytesToHex(data)}? Confirma que es una prueba de banco.`)) return;
    await manager.send(data);
    terminalTxFrames++; updateTerminalCounters();
    monitorLog(`${bytesToHex(data)}   | ${bytesToAscii(data)}`, 'tx');
    sysLog(`TX ${bytesToHex(data)}`);
  } catch (error) {
    monitorLog(`ERROR TX · ${error instanceof Error ? error.message : String(error)}`);
    sysLog(`Error TX: ${String(error)}`);
  }
}
$('gen-preview-btn').addEventListener('click', refreshPreviewSafe);
$('gen-frame-mode').addEventListener('change', () => {
  $('gen-frame-options').classList.toggle('hidden', ($('gen-frame-mode') as HTMLSelectElement).value !== 'delimited');
  refreshPreviewSafe();
});
$('gen-payload').addEventListener('input', refreshPreviewSafe);
$('gen-mode').addEventListener('change', refreshPreviewSafe);
$('gen-checksum').addEventListener('change', refreshPreviewSafe);
$('gen-ending').addEventListener('change', refreshPreviewSafe);
for (const id of ['gen-frame-start', 'gen-frame-end', 'gen-frame-middle', 'gen-frame-sensor', 'gen-frame-sensor-enabled']) {
  $(id).addEventListener('input', refreshPreviewSafe);
  $(id).addEventListener('change', refreshPreviewSafe);
}
$('gen-payload').addEventListener('keydown', (event) => {
  if (event.ctrlKey && event.key === 'Enter') { event.preventDefault(); void sendGeneratedOnce(); }
});
$('gen-copy-btn').addEventListener('click', async () => {
  try { const data=previewPayload(); await navigator.clipboard.writeText(bytesToHex(data)); sysLog('HEX de la trama generado copiado.'); }
  catch (error) { sysLog(`No se pudo copiar: ${String(error)}`); }
});
$('gen-send-btn').addEventListener('click', sendGeneratedOnce);

$('period-start-btn').addEventListener('click', async () => {
  if (!manager.isOpen() || periodicRunning || scanning) return;
  let data: Uint8Array;
  try { data = previewPayload(); }
  catch (error) { monitorLog(`ERROR TX periódico · ${String(error)}`); return; }
  if (!data.length) { monitorLog('ERROR · La trama está vacía.'); return; }
  const interval = Number(($('period-interval') as HTMLInputElement).value);
  const count = Number(($('period-repetitions') as HTMLInputElement).value);
  if (!Number.isFinite(interval) || interval < 50 || interval > 3600000 || !Number.isInteger(count) || count < 0) {
    alert('Intervalo válido: 50–3.600.000 ms. Repeticiones: entero mayor o igual a cero.'); return;
  }
  if ((optional<HTMLInputElement>('tx-confirm')?.checked ?? true) && !confirm(`Enviar ${bytesToHex(data)} cada ${interval} ms. Repeticiones: ${count || 'continuas'}. ¿Continuar?`)) return;

  stopPeriodic = false; periodicRunning = true; setConnected(true);
  const start = optional<HTMLButtonElement>('period-start-btn'); if (start) start.disabled = true;
  const stop = optional<HTMLButtonElement>('period-stop-btn'); if (stop) stop.disabled = false;
  let sent = 0;
  monitorLog(`SYS · TX periódico iniciado · intervalo ${interval} ms · repeticiones ${count || 'continuas'}`);
  try {
    while (!stopPeriodic && manager.isOpen() && (!count || sent < count)) {
      await manager.send(data); sent++; terminalTxFrames++; updateTerminalCounters();
      monitorLog(`${bytesToHex(data)}   | ${bytesToAscii(data)}`, 'tx');
      await sleep(interval);
    }
  } catch (error) {
    monitorLog(`ERROR TX periódico · ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    periodicRunning = false;
    const stop = optional<HTMLButtonElement>('period-stop-btn'); if (stop) stop.disabled = true;
    const start = optional<HTMLButtonElement>('period-start-btn'); if (start) start.disabled = !manager.isOpen() || !activePayload.length;
    const send = optional<HTMLButtonElement>('gen-send-btn'); if (send) send.disabled = !manager.isOpen() || !activePayload.length;
    sysLog(`Transmisión periódica finalizada: ${sent} envío(s).`);
    monitorLog(`SYS · TX periódico finalizado · ${sent} envío(s)`);
  }
});
$('period-stop-btn').addEventListener('click', () => { stopPeriodic = true; });

// Generate the initial preview so one-shot and periodic buttons reflect the current payload.
refreshPreviewSafe();

// Optional byte-by-byte frame comparison. The entire module can be removed from index.astro.
const compareIds = ['compare-btn','compare-a','compare-b','compare-result','compare-clear-btn'];
if (compareIds.every((id) => optional(id))) {
  $('compare-btn').addEventListener('click', () => {
    try {
      const a = parseHex(($('compare-a') as HTMLTextAreaElement).value), b = parseHex(($('compare-b') as HTMLTextAreaElement).value);
      const lines = [`Longitud A: ${a.length}`, `Longitud B: ${b.length}`, '', 'OFFSET    A     B     ESTADO'];
      for (let i=0; i<Math.max(a.length,b.length); i++) {
        const av = i<a.length ? a[i].toString(16).padStart(2,'0').toUpperCase() : '--';
        const bv = i<b.length ? b[i].toString(16).padStart(2,'0').toUpperCase() : '--';
        lines.push(`${String(i).padStart(4,'0')}      ${av}    ${bv}    ${av===bv?'IGUAL':'DISTINTO'}`);
      }
      lines.push('', a.length===b.length && a.every((v,i)=>v===b[i]) ? 'Las tramas son idénticas.' : 'Las tramas presentan diferencias.');
      $('compare-result').textContent = lines.join('\n');
    } catch (e) { $('compare-result').textContent = String(e); }
  });
  $('compare-clear-btn').addEventListener('click', () => { ($('compare-a') as HTMLTextAreaElement).value=''; ($('compare-b') as HTMLTextAreaElement).value=''; $('compare-result').textContent=''; });
}

// Discovery settings. Quick/full preset buttons and DIP controls are not required.
function selected(selector: string): HTMLInputElement[] {
  return Array.from(document.querySelectorAll<HTMLInputElement>(selector)).filter((el) => el.checked);
}
function syncAddressRange(): void {
  const mode = ($('address-mode') as HTMLSelectElement).value;
  const custom = mode === 'range';
  const from = $('address-start') as HTMLInputElement;
  const to = $('address-end') as HTMLInputElement;
  from.disabled = !custom;
  to.disabled = !custom;
  if (!custom) {
    from.value = '0';
    to.value = '255';
  } else {
    if (!from.value) from.value = '0';
    if (!to.value) to.value = '255';
  }
}
$('address-mode').addEventListener('change', syncAddressRange);
syncAddressRange();

function readScanConfig() {
  const bauds = selected('.baud-check').map((el)=>Number(el.value));
  const customBaudText = optional<HTMLInputElement>('custom-baud-rate')?.value.trim() ?? '';
  if (customBaudText) {
    const customBaud = Number(customBaudText);
    if (!Number.isInteger(customBaud) || customBaud < 1 || customBaud > 4000000) {
      throw new Error('Baud rate personalizado inválido. Usa un entero entre 1 y 4.000.000.');
    }
    bauds.push(customBaud);
  }
  const uniqueBauds = [...new Set(bauds)];
  const formats = selected('.format-check').map((el)=>el.value as UartFormat);
  const protocols = selected('.protocol-check').map((el)=>el.value);
  if (!uniqueBauds.length || !formats.length || !protocols.length) throw new Error('Selecciona al menos una velocidad, un formato UART y un tipo de consulta.');
  const mode = ($('address-mode') as HTMLSelectElement).value;
  const start = Number(($('address-start') as HTMLInputElement).value);
  const end = Number(($('address-end') as HTMLInputElement).value);
  const addresses = buildAddressCandidates(mode, start, end);
  const usesModbus = protocols.some((p) => ['rtu03','rtu04','ascii-modbus'].includes(p));
  const regText = optional<HTMLInputElement>('scan-register')?.value.trim() ?? '0';
  const register = Number(regText.toLowerCase().startsWith('0x') ? Number.parseInt(regText,16) : Number.parseInt(regText,10));
  const quantity = Number(optional<HTMLInputElement>('scan-quantity')?.value ?? '1');
  if (usesModbus && (!Number.isInteger(register)||register<0||register>65535)) throw new Error('Registro inicial inválido (0–65535).');
  if (usesModbus && (!Number.isInteger(quantity)||quantity<1||quantity>125)) throw new Error('Cantidad Modbus válida: 1–125.');
  const customTemplate = optional<HTMLInputElement>('custom-template')?.value ?? '';
  const customChecksum = optional<HTMLSelectElement>('custom-checksum')?.value ?? 'none';
  return { bauds: uniqueBauds, formats, protocols, addresses, register: usesModbus ? register : 0,
    quantity: usesModbus ? quantity : 1, customTemplate, customChecksum };
}

$('scan-start-btn').addEventListener('click', async () => {
  if (scanning) return;
  if (periodicRunning) { alert('Detén la transmisión periódica antes de iniciar el descubrimiento.'); return; }
  if (!manager.port) { await choosePort(); if (!manager.port) return; }
  if (!($('scan-confirm-safety') as HTMLInputElement).checked) { alert('Confirma que el dispositivo está aislado de una instalación operativa.'); return; }
  let cfg: ReturnType<typeof readScanConfig>; let jobs: ReturnType<typeof buildJobs>;
  try { cfg=readScanConfig(); jobs=buildJobs(cfg); if (!jobs.length) throw new Error('No se generaron consultas.'); }
  catch (e) { sysLog(`Configuración de barrido inválida: ${String(e)}`); alert(String(e)); return; }
  const timeout = Number(($('scan-timeout') as HTMLInputElement).value);
  const pause = Number(($('scan-pause') as HTMLInputElement).value);
  const settle = Number(($('scan-settle') as HTMLInputElement).value);
  const idleGap = Number(($('scan-idle-gap') as HTMLInputElement).value);
  if (!(timeout>=50&&timeout<=10000) || !(pause>=0&&pause<=10000) || !(settle>=0&&settle<=5000) || !(idleGap>=5&&idleGap<=2000)) {
    alert('Revisa el tiempo máximo, la pausa, la estabilización y el silencio de recepción.'); return;
  }
  const estimate = jobs.length*(timeout+pause+settle)/1000;
  const duration = estimate<60 ? `${Math.ceil(estimate)} segundos` : `${Math.ceil(estimate/60)} minutos`;
  if (!confirm(`Se ejecutarán ${jobs.length.toLocaleString('es-CL')} consultas. Duración máxima aproximada: ${duration}.\n\nModbus 03/04 son lecturas candidatas; ASCII/binario son hipótesis no documentadas. ¿Iniciar en banco?`)) return;
  scanning=true; stopScan=false; testsThisSession=0; responsesThisSession=0; refreshMetrics();
  ($('scan-start-btn') as HTMLButtonElement).disabled=true; ($('scan-stop-btn') as HTMLButtonElement).disabled=false;
  $('scan-total').textContent=jobs.length.toLocaleString('es-CL'); $('scan-rx-count').textContent='0'; $('scan-progress').style.width='0%'; $('scan-progress-text').textContent=`0 / ${jobs.length}`;
  const started=Date.now(); let rxCount=0; let currentKey='';
  sysLog(`Discovery iniciado: ${jobs.length} consultas.`);
  try {
    for (let i=0;i<jobs.length;i++) {
      if (stopScan) break;
      const job=jobs[i], key=`${job.uart.baudRate}/${job.uartLabel}`;
      if (key!==currentKey) {
        if (manager.isOpen()) await manager.close();
        await manager.open(job.uart); currentKey=key; setUartMetric(job.uart.baudRate,job.uartLabel); await sleep(settle);
      }
      const rx=await manager.transact(job.tx,timeout,Number(($('scan-idle-gap') as HTMLInputElement).value),($('scan-suppress-echo') as HTMLInputElement).checked);
      const record: ScanRecord={ timestamp:new Date().toISOString(), baud:job.uart.baudRate, uart:job.uartLabel,
        protocol:job.protocol, address:job.address===null?'—':String(job.address), tx_hex:bytesToHex(job.tx), rx_hex:bytesToHex(rx), assessment:classifyResponse(rx,job) };
       history.push(record); if (history.length > 1000) history.splice(0, history.length - 1000);
       renderScanRow(record); testsThisSession++;
      if (rx.length) { rxCount++; sysLog(`RX ${job.uart.baudRate}/${job.uartLabel} ${job.protocol} dir=${record.address}: ${bytesToHex(rx)}`); }
      responsesThisSession=rxCount; refreshMetrics();
      if (i%10===0 || i===jobs.length-1) saveHistory();
      const done=i+1; $('scan-progress').style.width=`${done/jobs.length*100}%`; $('scan-progress-text').textContent=`${done.toLocaleString('es-CL')} / ${jobs.length.toLocaleString('es-CL')}`;
      $('scan-rx-count').textContent=String(rxCount);
      const sec=Math.floor((Date.now()-started)/1000); $('scan-elapsed').textContent=`${String(Math.floor(sec/60)).padStart(2,'0')}:${String(sec%60).padStart(2,'0')}`;
      if (pause) await sleep(pause);
    }
  } catch (e) { sysLog(`Barrido interrumpido: ${String(e)}`); }
  finally {
    saveHistory(); renderHistory(); if (manager.isOpen()) { try { await manager.close(); } catch { /* close cleanup */ } }
    scanning=false; ($('scan-start-btn') as HTMLButtonElement).disabled=false; ($('scan-stop-btn') as HTMLButtonElement).disabled=true;
     $('scan-progress-text').textContent=stopScan?'Barrido detenido':'Barrido finalizado'; setConnected(false);
    sysLog(`Discovery finalizado: ${testsThisSession} pruebas; ${rxCount} con RX.`);
  }
});
$('scan-stop-btn').addEventListener('click', () => { stopScan=true; $('scan-progress-text').textContent='Deteniendo…'; });
$('scan-clear-btn').addEventListener('click', () => {
  if (scanning) return; history=[]; saveHistory(); renderHistory(); $('scan-table').innerHTML='<tr><td colspan="7" class="px-3 py-6 text-center text-slate-500">Todavía no hay resultados.</td></tr>'; 
  $('scan-total').textContent='0'; $('scan-rx-count').textContent='0'; $('scan-progress-text').textContent='Resultados limpiados';
});

const scanAutoScrollControl = optional<HTMLInputElement>('scan-autoscroll');
if (scanAutoScrollControl) {
  const savedAutoScroll = readSetting('serial-discovery-autoscroll');
  if (savedAutoScroll !== null) scanAutoScrollControl.checked = savedAutoScroll === 'true';
  scanAutoScrollControl.addEventListener('change', () => {
    writeSetting('serial-discovery-autoscroll', String(scanAutoScrollControl.checked));
  });
}

$('scan-export-btn').addEventListener('click', () => download('serial-discovery.csv',csv(history),'text/csv;charset=utf-8'));
$('results-export-btn').addEventListener('click', () => download('serial-discovery.csv',csv(history),'text/csv;charset=utf-8'));
$('results-clear-btn').addEventListener('click', () => { if (!confirm('¿Borrar historial local?')) return; history=[]; saveHistory(); renderHistory(); });
$('clear-global-log').addEventListener('click', () => { $('global-log').textContent=''; });

// Initial render and Web Serial capability detection.
renderHistory();
updateTerminalCounters();
if (!manager.supported()) {
  updatePortInfo('Web Serial no disponible. Usa Google Chrome o Microsoft Edge de escritorio con HTTPS o localhost.');
  ($('choose-port-btn') as HTMLButtonElement).disabled=true; ($('connect-btn') as HTMLButtonElement).disabled=true;
} else if (!window.isSecureContext) {
  updatePortInfo('Web Serial requiere un contexto seguro: HTTPS o localhost.');
}
setConnected(false);
window.addEventListener('beforeunload', () => { if (manager.isOpen()) void manager.close(); });
