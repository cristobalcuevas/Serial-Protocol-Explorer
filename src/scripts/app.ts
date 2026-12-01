import { BrowserSerialManager } from '../lib/serial-manager';
import {
  BAUD_OPTIONS, UART_FORMATS, buildAddressCandidates, buildJobs, bytesToAscii, bytesToHex,
  classifyResponse, endingBytes, makePayload, parseHex, parseUartFormat, type ScanRecord, type UartFormat,
} from '../lib/protocols';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`No se encontró #${id}`);
  return node as T;
};
const manager = new BrowserSerialManager();
let scanning = false;
let stopScan = false;
let stopPeriodic = false;
let activePayload = new Uint8Array();
let testsThisSession = 0;
let responsesThisSession = 0;
let history = loadHistory();

function sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
function timeLabel(): string { return new Date().toLocaleTimeString('es-CL', { hour12: false }); }
function esc(value: unknown): string { return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c] ?? c); }
function log(target: HTMLElement, message: string, max = 500): void {
  const rows = (target.textContent ?? '').split('\n'); rows.push(`[${timeLabel()}] ${message}`);
  target.textContent = rows.slice(-max).join('\n');
  if (target.id === 'monitor-log' && ($('monitor-autoscroll') as HTMLInputElement).checked) target.scrollTop = target.scrollHeight;
}
const sysLog = (message: string): void => log($('global-log'), message);
const monitorLog = (message: string): void => log($('monitor-log'), message, 1000);
function loadHistory(): ScanRecord[] { try { return JSON.parse(localStorage.getItem('svb101-discovery-history') || '[]') as ScanRecord[]; } catch { return []; } }
function saveHistory(): void { try { localStorage.setItem('svb101-discovery-history', JSON.stringify(history.slice(-5000))); } catch (e) { sysLog(`No se pudo guardar historial: ${String(e)}`); } }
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
  const format = ($(`${prefix}format`) as HTMLSelectElement).value as UartFormat;
  return { ...parseUartFormat(format), baudRate, format };
}
function setConnected(open: boolean): void {
  ['sidebar-dot','header-dot'].forEach((id) => $(id).classList.toggle('online', open));
  $('sidebar-connection').textContent = open ? 'Puerto abierto' : 'Puerto desconectado';
  $('header-status').textContent = open ? 'Puerto abierto' : manager.port ? 'Puerto seleccionado' : 'Sin conexión';
  $('connect-btn').textContent = manager.port ? 'Aplicar configuración' : 'Conectar puerto';
  ($('disconnect-btn') as HTMLButtonElement).disabled = !manager.port;
  ($('manual-send-btn') as HTMLButtonElement).disabled = !manager.isOpen();
  ($('gen-send-btn') as HTMLButtonElement).disabled = !manager.isOpen() || !activePayload.length;
  ($('period-start-btn') as HTMLButtonElement).disabled = !manager.isOpen();
  ($('monitor-close-btn') as HTMLButtonElement).disabled = !manager.isOpen();
  ($('scan-start-btn') as HTMLButtonElement).disabled = !manager.port || scanning;
  $('metric-port').textContent = manager.port ? 'Puerto autorizado' : 'No seleccionada';
}
function setUartMetric(baud: number, format: string): void { $('metric-uart').textContent = `${baud} · ${format}`; }
function updatePortInfo(message?: string): void { $('port-info').textContent = message ?? manager.portDescription(); }
function renderHistory(): void {
  const body = $('history-table');
  if (!history.length) { body.innerHTML = '<tr><td colspan="7" class="text-center text-slate-500">Sin resultados almacenados.</td></tr>'; return; }
  body.innerHTML = history.slice(-300).reverse().map((r) => `<tr><td>${esc(r.timestamp)}</td><td>${esc(`${r.baud} ${r.uart}`)}</td><td>${esc(r.protocol)}</td><td>${esc(r.address)}</td><td class="mono">${esc(r.tx_hex)}</td><td class="mono">${esc(r.rx_hex || '—')}</td><td>${esc(r.assessment)}</td></tr>`).join('');
}
function renderScanRow(record: ScanRecord): void {
  const body = $('scan-table'); if (body.querySelector('td[colspan="7"]')) body.innerHTML = '';
  const tr = document.createElement('tr');
  tr.innerHTML = `<td>${esc(record.timestamp)}</td><td>${esc(`${record.baud} ${record.uart}`)}</td><td>${esc(record.protocol)}</td><td>${esc(record.address)}</td><td class="mono">${esc(record.tx_hex)}</td><td class="mono">${esc(record.rx_hex || '—')}</td><td>${esc(record.assessment)}</td>`;
  body.prepend(tr); if (body.children.length > 500) body.lastElementChild?.remove();
}
function refreshMetrics(): void { $('metric-tests').textContent = String(testsThisSession); $('metric-responses').textContent = String(responsesThisSession); }

// Main navigation
for (const button of Array.from(document.querySelectorAll<HTMLButtonElement>('.tab-btn'))) {
  button.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
    button.classList.add('active'); $(`tab-${button.dataset.tab}`).classList.add('active');
  });
}

// Serial monitor callbacks. The browser receives only the adapter's RX stream, not the MCU GPIOs DI/DE.
manager.onData = (chunk) => {
  if (scanning) return;
  const view = ($('monitor-view') as HTMLSelectElement).value;
  const formatted = view === 'hex' ? bytesToHex(chunk) : view === 'ascii' ? bytesToAscii(chunk) : `${bytesToHex(chunk)}   | ${bytesToAscii(chunk)}`;
  monitorLog(`RX  ${formatted}`); sysLog(`RX ${bytesToHex(chunk)}`);
};
manager.onError = (error) => { sysLog(`Error RX: ${error.message}`); updatePortInfo(`Error de lectura: ${error.message}`); };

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
  setConnected(false); updatePortInfo(manager.port ? manager.portDescription() : 'Puerto cerrado.'); sysLog('Puerto cerrado.');
}
$('choose-port-btn').addEventListener('click', choosePort);
$('connect-btn').addEventListener('click', openOverview);
$('open-port-btn').addEventListener('click', openOverview);
$('disconnect-btn').addEventListener('click', disconnect);
$('refresh-ports-btn').addEventListener('click', async () => {
  try { const ports = await manager.permittedPorts(); updatePortInfo(`${ports.length} puerto(s) autorizado(s). Pulsa «Elegir puerto serie» para seleccionar. Web Serial no expone el nombre COM de Windows.`); }
  catch (e) { updatePortInfo(String(e)); }
});

// DIP bit calculator. First physical switch is wired to PA0; PA0 is bit 0.
function dipValues(): number[] {
  return Array.from(document.querySelectorAll<HTMLButtonElement>('[data-dip]')).sort((a,b) => Number(a.dataset.dip)-Number(b.dataset.dip)).map((b) => b.classList.contains('one') ? 1 : 0);
}
function refreshDip(): void {
  const bits = dipValues(); const raw = bits.reduce((acc, bit, i) => acc | (bit << i), 0);
  const lo = raw & 15, hi = (raw >> 4) & 15;
  $('dip-binary').textContent = bits.slice().reverse().join('');
  $('dip-raw').textContent = `0x${raw.toString(16).padStart(2,'0').toUpperCase()} · ${raw}`;
  $('dip-bcd').textContent = (lo <= 9 && hi <= 9) ? `${hi}${lo} decimal` : 'BCD inválido';
}
document.querySelectorAll<HTMLButtonElement>('[data-dip]').forEach((button) => button.addEventListener('click', () => {
  button.classList.toggle('one'); button.textContent = button.classList.contains('one') ? '1' : '0'; refreshDip();
}));
$('dip-reset').addEventListener('click', () => {
  const bits = [1,1,1,0,1,0,0,0];
  document.querySelectorAll<HTMLButtonElement>('[data-dip]').forEach((button) => {
    const one = bits[Number(button.dataset.dip)] === 1; button.classList.toggle('one', one); button.textContent = one ? '1' : '0';
  }); refreshDip();
});
$('dip-add-address').addEventListener('click', () => {
  ($('address-mode') as HTMLSelectElement).value = 'dip';
  (document.querySelector('[data-tab="discovery"]') as HTMLButtonElement).click();
  sysLog('Se seleccionó el perfil de direcciones DIP directo + BCD.');
});
refreshDip();

// Monitor TX/RX, manual sender and periodic sender.
async function openMonitor(): Promise<void> {
  if (!manager.port) { await choosePort(); if (!manager.port) return; }
  try { const cfg = uartConfig('monitor-'); await manager.open(cfg); setConnected(true); setUartMetric(cfg.baudRate,cfg.format); monitorLog(`Puerto abierto · ${cfg.baudRate} ${cfg.format}`); }
  catch (error) { monitorLog(`ERROR: ${String(error)}`); }
}
$('monitor-open-btn').addEventListener('click', openMonitor);
$('monitor-close-btn').addEventListener('click', disconnect);
$('monitor-clear-btn').addEventListener('click', () => { $('monitor-log').textContent = ''; });
$('monitor-export-btn').addEventListener('click', () => download('svb101-monitor.txt', $('monitor-log').textContent ?? ''));
$('manual-send-btn').addEventListener('click', async () => {
  try {
    const data = new Uint8Array([...parseHex(($('manual-hex') as HTMLInputElement).value), ...endingBytes(($('manual-ending') as HTMLSelectElement).value)]);
    if (!data.length) throw new Error('Trama vacía.');
    if (($('manual-confirm') as HTMLInputElement).checked && !confirm(`Transmitir ${bytesToHex(data)}? Confirma que es una prueba de banco.`)) return;
    await manager.send(data); monitorLog(`TX  ${bytesToHex(data)} | ${bytesToAscii(data)}`); sysLog(`TX ${bytesToHex(data)}`);
  } catch (error) { sysLog(`Error TX: ${String(error)}`); }
});
$('period-start-btn').addEventListener('click', async () => {
  if (!manager.isOpen()) return;
  let data: Uint8Array;
  try { data = new Uint8Array([...parseHex(($('manual-hex') as HTMLInputElement).value), ...endingBytes(($('manual-ending') as HTMLSelectElement).value)]); }
  catch (error) { sysLog(String(error)); return; }
  const interval = Number(($('period-interval') as HTMLInputElement).value);
  const count = Number(($('period-repetitions') as HTMLInputElement).value);
  if (interval < 50 || !Number.isFinite(interval) || count < 0 || !Number.isInteger(count)) { sysLog('Intervalo/repeticiones inválidos.'); return; }
  if (($('manual-confirm') as HTMLInputElement).checked && !confirm(`Enviar ${bytesToHex(data)} cada ${interval} ms. Repeticiones: ${count || 'continuas'}. ¿Continuar?`)) return;
  stopPeriodic = false; ($('period-start-btn') as HTMLButtonElement).disabled = true; ($('period-stop-btn') as HTMLButtonElement).disabled = false;
  let sent = 0;
  while (!stopPeriodic && manager.isOpen() && (!count || sent < count)) {
    try { await manager.send(data); sent++; monitorLog(`TX periódico #${sent} ${bytesToHex(data)}`); }
    catch (error) { sysLog(`Error TX periódico: ${String(error)}`); break; }
    await sleep(interval);
  }
  ($('period-start-btn') as HTMLButtonElement).disabled = !manager.isOpen(); ($('period-stop-btn') as HTMLButtonElement).disabled = true;
  sysLog(`Transmisión periódica finalizada: ${sent} envío(s).`);
});
$('period-stop-btn').addEventListener('click', () => { stopPeriodic = true; });

// Frame generator with optional checksum and terminator.
function previewPayload(): Uint8Array {
  const data = makePayload(($('gen-payload') as HTMLTextAreaElement).value, ($('gen-mode') as HTMLSelectElement).value,
    ($('gen-checksum') as HTMLSelectElement).value, ($('gen-ending') as HTMLSelectElement).value);
  activePayload = data;
  $('gen-preview').textContent = `${data.length} byte(s)\nHEX: ${bytesToHex(data)}\nASCII: ${bytesToAscii(data)}`;
  ($('gen-send-btn') as HTMLButtonElement).disabled = !manager.isOpen() || !data.length;
  return data;
}
$('gen-preview-btn').addEventListener('click', () => { try { previewPayload(); } catch (e) { $('gen-preview').textContent = String(e); } });
$('gen-copy-btn').addEventListener('click', async () => { try { await navigator.clipboard.writeText(bytesToHex(previewPayload())); sysLog('HEX copiado.'); } catch (e) { sysLog(`No se pudo copiar: ${String(e)}`); } });
$('gen-send-btn').addEventListener('click', async () => {
  try { const data = activePayload.length ? activePayload : previewPayload(); if (!manager.isOpen()) throw new Error('Abre el puerto primero.'); if (!confirm(`Transmitir ${bytesToHex(data)}?`)) return; await manager.send(data); monitorLog(`TX generador ${bytesToHex(data)}`); }
  catch (e) { sysLog(`Generador TX: ${String(e)}`); }
});

// Byte-by-byte frame comparison.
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

// Discovery profiles and job matrix.
function selected(selector: string): HTMLInputElement[] { return Array.from(document.querySelectorAll<HTMLInputElement>(selector)).filter((el) => el.checked); }
function setChecked(selector: string, values: string[]): void { document.querySelectorAll<HTMLInputElement>(selector).forEach((el) => { el.checked = values.includes(el.value); }); }
$('quick-profile-btn').addEventListener('click', () => {
  setChecked('.baud-check',['1200','2400','4800','9600','19200','38400']); setChecked('.format-check',['8N1','8E1','8N2','7E1']);
  ($('address-mode') as HTMLSelectElement).value='documented'; sysLog('Perfil rápido aplicado: direcciones 1–18, 1200–38400, 8N1/8E1/8N2/7E1.');
});
$('full-profile-btn').addEventListener('click', () => {
  setChecked('.baud-check',BAUD_OPTIONS.map(String)); setChecked('.format-check',[...UART_FORMATS]);
  ($('address-mode') as HTMLSelectElement).value='all'; ($('address-start') as HTMLInputElement).value='0'; ($('address-end') as HTMLInputElement).value='255';
  sysLog('Perfil extendido aplicado: todas las velocidades y direcciones 0–255.');
});
$('address-mode').addEventListener('change', () => {
  const mode = ($('address-mode') as HTMLSelectElement).value;
  if (mode==='documented') { ($('address-start') as HTMLInputElement).value='1'; ($('address-end') as HTMLInputElement).value='18'; }
  if (mode==='all') { ($('address-start') as HTMLInputElement).value='0'; ($('address-end') as HTMLInputElement).value='255'; }
});
function readScanConfig() {
  const bauds = selected('.baud-check').map((el)=>Number(el.value));
  const formats = selected('.format-check').map((el)=>el.value as UartFormat);
  const protocols = selected('.protocol-check').map((el)=>el.value);
  if (!bauds.length || !formats.length || !protocols.length) throw new Error('Selecciona velocidades, formatos UART y al menos un protocolo.');
  if (bauds.some((b)=>b>250000)) throw new Error('La velocidad supera el límite especificado de 250 kbps del MAX1480B.');
  const mode = ($('address-mode') as HTMLSelectElement).value;
  const addresses = buildAddressCandidates(mode, Number(($('address-start') as HTMLInputElement).value), Number(($('address-end') as HTMLInputElement).value), dipValues(), ($('dip-candidate-mode') as HTMLSelectElement).value);
  const regText = ($('scan-register') as HTMLInputElement).value.trim();
  const register = Number(regText.toLowerCase().startsWith('0x') ? Number.parseInt(regText,16) : Number.parseInt(regText,10));
  const quantity = Number(($('scan-quantity') as HTMLInputElement).value);
  if (!Number.isInteger(register)||register<0||register>65535) throw new Error('Registro inicial inválido (0–65535).');
  if (!Number.isInteger(quantity)||quantity<1||quantity>125) throw new Error('Cantidad Modbus válida: 1–125.');
  return { bauds, formats, protocols, addresses, register, quantity,
    customTemplate: ($('custom-template') as HTMLInputElement).value,
    customChecksum: ($('custom-checksum') as HTMLSelectElement).value };
}

$('scan-start-btn').addEventListener('click', async () => {
  if (scanning) return;
  if (!manager.port) { await choosePort(); if (!manager.port) return; }
  if (!($('scan-confirm-safety') as HTMLInputElement).checked) { alert('Confirma que la placa está aislada de una instalación operativa.'); return; }
  let cfg: ReturnType<typeof readScanConfig>; let jobs: ReturnType<typeof buildJobs>;
  try { cfg=readScanConfig(); jobs=buildJobs(cfg); if (!jobs.length) throw new Error('No se generaron consultas.'); }
  catch (e) { alert(String(e)); return; }
  const timeout = Number(($('scan-timeout') as HTMLInputElement).value);
  const pause = Number(($('scan-pause') as HTMLInputElement).value);
  const settle = Number(($('scan-settle') as HTMLInputElement).value);
  if (!(timeout>=50&&timeout<=5000) || !(pause>=0&&pause<=3000) || !(settle>=20&&settle<=2000)) { alert('Revisa timeout, pausa y tiempo de estabilización.'); return; }
  const estimate = jobs.length*(timeout+pause)/1000;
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
      const rx=await manager.transact(job.tx,timeout,Number(($('idle-gap') as HTMLInputElement).value),($('scan-suppress-echo') as HTMLInputElement).checked);
      const record: ScanRecord={ timestamp:new Date().toISOString(), baud:job.uart.baudRate, uart:job.uartLabel,
        protocol:job.protocol, address:job.address===null?'—':String(job.address), tx_hex:bytesToHex(job.tx), rx_hex:bytesToHex(rx), assessment:classifyResponse(rx,job) };
      history.push(record); renderScanRow(record); testsThisSession++;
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
  if (scanning) return; history=[]; saveHistory(); renderHistory(); $('scan-table').innerHTML='<tr><td colspan="7" class="text-center text-slate-500">Todavía no hay resultados.</td></tr>';
  $('scan-total').textContent='0'; $('scan-rx-count').textContent='0'; $('scan-progress-text').textContent='Resultados limpiados';
});
$('scan-export-btn').addEventListener('click', () => download('svb101-discovery.csv',csv(history),'text/csv;charset=utf-8'));
$('results-export-btn').addEventListener('click', () => download('svb101-discovery.csv',csv(history),'text/csv;charset=utf-8'));
$('results-clear-btn').addEventListener('click', () => { if (!confirm('¿Borrar historial local?')) return; history=[]; saveHistory(); renderHistory(); });
$('clear-global-log').addEventListener('click', () => { $('global-log').textContent=''; });

// Initial render and Web Serial capability detection.
renderHistory();
if (!manager.supported()) {
  updatePortInfo('Web Serial no disponible. Usa Google Chrome o Microsoft Edge de escritorio con HTTPS o localhost.');
  ($('choose-port-btn') as HTMLButtonElement).disabled=true; ($('connect-btn') as HTMLButtonElement).disabled=true;
} else if (!window.isSecureContext) {
  updatePortInfo('Web Serial requiere un contexto seguro: HTTPS o localhost.');
}
setConnected(false);
window.addEventListener('beforeunload', () => { if (manager.isOpen()) void manager.close(); });
