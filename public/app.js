let latestConfig = null;
let latestHourly = [];
let selectedReportDate = '';

function getClientId() {
  let id = localStorage.getItem('scadaClientId');
  if (!id) {
    id = 'dev-' + Math.random().toString(36).slice(2, 10);
    localStorage.setItem('scadaClientId', id);
  }
  return id;
}
function getDeviceLabel() {
  if (window.Capacitor) return 'Android APK';
  return /Android|iPhone|iPad/i.test(navigator.userAgent) ? 'Mobile Web' : 'Desktop Web';
}

function getApiBase() {
  const saved = (localStorage.getItem('scadaApiBase') || '').trim().replace(/\/+$/, '');
  if (saved) return saved;
  // Inside Capacitor Android WebView, default directly to live Render cloud server
  if (window.Capacitor || (window.location.hostname === 'localhost' && !window.location.port)) {
    return 'https://farhan-vip-solar-scada.onrender.com';
  }
  return '';
}
function apiUrl(path) {
  const base = getApiBase();
  return base ? `${base}${path}` : path;
}
function apiFetch(path, opts) {
  const url = apiUrl(path);
  if ((window.Capacitor || (window.location.hostname === 'localhost' && !window.location.port)) && !getApiBase()) {
    return Promise.reject(new Error('Set Server URL in Settings'));
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5500);
  const merged = Object.assign({}, opts || {}, { signal: ctrl.signal });
  return fetch(url, merged).finally(() => clearTimeout(timer));
}
window.addEventListener('online', () => { try { fetchSolar(); } catch {} });
document.addEventListener('visibilitychange', () => { if (!document.hidden) try { fetchSolar(); } catch {} });

async function loadReportByDate() {
  const inp = document.getElementById('reportDateInput');
  selectedReportDate = inp ? inp.value : '';
  const today = new Date().toISOString().slice(0, 10);
  if (!selectedReportDate || selectedReportDate === today) {
    selectedReportDate = '';
    fetchSolar();
    return;
  }
  try {
    const res = await apiFetch(`/api/report?date=${encodeURIComponent(selectedReportDate)}`);
    const { entry } = await res.json();
    if (entry && entry.hourly24) {
      render24hChart(entry.hourly24);
      document.getElementById('report24Summary').innerHTML =
        `${entry.date} — PV: <strong>${entry.pvKwh} kWh</strong> • Grid Import: <strong>${entry.importKwh} kWh</strong> • Grid Export: <strong>${entry.exportKwh} kWh</strong> • Factory Load: <strong>${entry.loadKwh} kWh</strong>`;
    } else {
      alert(`No saved report for ${selectedReportDate}`);
    }
  } catch {}
}

function drawEffRing(pct) {
  const r = 44, circ = 2 * Math.PI * r;
  const len = (pct / 100) * circ;
  document.getElementById('effCycle').innerHTML = `
    <circle cx="60" cy="60" r="${r}" fill="none" stroke="#e2e8f0" stroke-width="15" />
    <circle cx="60" cy="60" r="${r}" fill="none" stroke="#16a34a" stroke-width="15" stroke-dasharray="${len} ${circ}" />
  `;
}

async function loadPorts(preferredPort) {
  try {
    const res = await apiFetch('/api/ports');
    const { ports } = await res.json();
    const sel = document.getElementById('cfgPort');
    if (!sel) return;
    const cur = preferredPort || sel.value || latestConfig?.serial?.port || '';
    const list = Array.isArray(ports) ? [...ports] : [];
    if (list.length === 0) {
      sel.innerHTML = '<option value="">No COM ports found</option>';
      return;
    }
    sel.innerHTML = list.map(p => `<option value="${p.path}">${p.name && p.name !== p.path ? p.path + ' — ' + p.name : p.path}</option>`).join('');
    if (cur && [...sel.options].some(o => o.value === cur)) {
      sel.value = cur;
    } else {
      sel.selectedIndex = 0;
    }
  } catch {}
}

async function toggleComConnect() {
  const btn = document.getElementById('comConnectBtn');
  if (btn && btn.classList.contains('connected')) {
    await apiFetch('/api/com/disconnect', { method: 'POST' });
    fetchSolar();
    return;
  }
  const portEl = document.getElementById('cfgPort');
  const baudEl = document.getElementById('cfgBaud');
  const port = (portEl && portEl.value) || latestConfig?.serial?.port || '';
  if (!port) { alert('Please select a COM port in Settings first.'); return; }
  const baudRate = Number((baudEl && baudEl.value) || latestConfig?.serial?.baudRate || 9600);
  const res = await apiFetch('/api/com/connect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ port, baudRate })
  });
  const data = await res.json();
  if (!res.ok) alert('COM Open Error: ' + (data.error || 'Access denied'));
  fetchSolar();
}

async function changePollTarget() {
  const target = document.getElementById('pollTargetSelect').value;
  await apiFetch('/api/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target })
  });
  fetchSolar();
}

async function toggleSimMode() {
  const next = latestConfig && document.getElementById('modeBtn').dataset.mode === 'simulation' ? 'live' : 'simulation';
  await apiFetch('/api/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: next })
  });
  fetchSolar();
}

async function exitApp() {
  if (!confirm('Close dashboard and release COM port?')) return;
  await apiFetch('/api/shutdown', { method: 'POST' });
  window.close();
}

function render24hChart(hourly) {
  latestHourly = hourly || [];
  const box = document.getElementById('chart24h');
  if (!box || !hourly) return;
  const maxVal = Math.max(1, ...hourly.map(h => Math.max(h.importKwh + h.pvKwh, 1)));
  box.innerHTML = hourly.map(h => {
    const impH = Math.round((h.importKwh / maxVal) * 88);
    const pvH = Math.round((h.pvKwh / maxVal) * 88);
    return `<div class="bar-col" title="${h.label} | PV:${h.pvKwh} Imp:${h.importKwh} Exp:${h.exportKwh} Load:${h.loadKwh} kWh">
      <div class="bar-stack">
        <div class="bar-imp" style="height:${impH}px"></div>
        <div class="bar-pv" style="height:${pvH}px"></div>
      </div>
      <span class="bar-lbl">${h.hour % 3 === 0 ? h.hour : ''}</span>
    </div>`;
  }).join('');
}

function renderStringsTable(strings) {
  const tbody = document.getElementById('stringsTbody');
  if (!tbody || !Array.isArray(strings)) return;
  tbody.innerHTML = strings.map(s => {
    const active = s.v > 10 || s.a > 0.1;
    const mppt = Math.ceil(s.id / 2);
    return `<tr>
      <td><strong>PV${s.id}</strong></td>
      <td><span class="mppt-tag">M${mppt}</span></td>
      <td style="color:#0284c7">${s.v.toFixed(1)} V</td>
      <td style="color:#9333ea">${s.a.toFixed(2)} A</td>
      <td style="color:#16a34a">${s.kw.toFixed(2)} kW</td>
      <td><span class="str-pill ${active ? 'on' : 'idle'}">${active ? 'ACTIVE' : 'IDLE'}</span></td>
    </tr>`;
  }).join('');
}

async function reset24hReport() {
  await apiFetch('/api/report/reset', { method: 'POST' });
  fetchSolar();
}

function export24hCsv() {
  const rows = ['Hour,Solar_PV_kWh,Grid_Import_kWh,Grid_Export_kWh,Total_Factory_Load_kWh,Avg_Grid_kW'];
  latestHourly.forEach(h => rows.push(`${h.label},${h.pvKwh},${h.importKwh},${h.exportKwh},${h.loadKwh},${h.avgGridKw}`));
  const blob = new Blob([rows.join('\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `farhan-24h-report-${selectedReportDate || new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
}

function export24hPdf() {
  const dt = selectedReportDate || new Date().toISOString().slice(0, 10);
  const totPv = latestHourly.reduce((s, h) => s + Number(h.pvKwh || 0), 0).toFixed(1);
  const totImp = latestHourly.reduce((s, h) => s + Number(h.importKwh || 0), 0).toFixed(1);
  const totExp = latestHourly.reduce((s, h) => s + Number(h.exportKwh || 0), 0).toFixed(1);
  const totLoad = latestHourly.reduce((s, h) => s + Number(h.loadKwh || 0), 0).toFixed(1);
  const rowsHtml = latestHourly.map(h =>
    `<tr><td>${h.label}</td><td>${h.pvKwh}</td><td>${h.importKwh}</td><td>${h.exportKwh}</td><td><strong>${h.loadKwh}</strong></td></tr>`
  ).join('');
  const win = window.open('', '_blank', 'width=820,height=900');
  if (!win) return alert('Popup blocked — please allow popups to save PDF.');
  win.document.write(`<!DOCTYPE html><html><head><title>Farhan Electronics 24h Report (${dt})</title><style>body{font-family:Segoe UI,sans-serif;padding:20px;color:#0f172a;}h2{margin:0 0 4px;}p{margin:0 0 14px;color:#475569;font-size:13px;}table{width:100%;border-collapse:collapse;font-size:12px;}th,td{border:1px solid #cbd5e1;padding:6px 8px;text-align:right;}th:first-child,td:first-child{text-align:left;}th{background:#f1f5f9;}tfoot td{background:#e0f2fe;font-weight:800;}.top-bar{display:flex;justify-content:space-between;align-items:center;gap:10px}@media print{.no-print{display:none!important}}</style></head><body><div class="top-bar"><div><h2>FARHAN ELECTRONICS — 24-Hour Solar, Grid &amp; Total Load Report</h2><p>Date: ${dt} • Phone: 0321-7600273</p></div><button class="no-print" onclick="window.close();history.back();" style="background:#dc2626;color:#fff;border:0;padding:8px 14px;border-radius:8px;font-weight:800;cursor:pointer;">✕ Close</button></div><table><thead><tr><th>Hour</th><th>Solar PV (kWh)</th><th>Grid Import (kWh)</th><th>Grid Export (kWh)</th><th>Total Load (kWh)</th></tr></thead><tbody>${rowsHtml}</tbody><tfoot><tr><td>TOTAL</td><td>${totPv}</td><td>${totImp}</td><td>${totExp}</td><td>${totLoad}</td></tr></tfoot></table><script>window.onload=()=>window.print();<\/script></body></html>`);
  win.document.close();
}

async function saveInlineBase(which) {
  const payload = {};
  if (which === 'month') {
    const v = document.getElementById('inlineMonthBase').value;
    if (v === '') return;
    payload.priorMonthPvKwh = Number(v);
    document.getElementById('inlineMonthBase').value = '';
  } else {
    const v = document.getElementById('inlineYearBase').value;
    if (v === '') return;
    payload.priorYearPvKwh = Number(v);
    document.getElementById('inlineYearBase').value = '';
  }
  await apiFetch('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  fetchSolar();
}

(function initPlantFromUrl() {
  try {
    const qp = new URLSearchParams(window.location.search);
    const p = qp.get('plant');
    const n = qp.get('name');
    if (p) localStorage.setItem('scadaDeviceId', p);
    if (n) localStorage.setItem('scadaPlantName', n);
  } catch {}
})();

async function fetchSolar() {
  try {
    const devId = localStorage.getItem('scadaDeviceId') || '';
    const res = await apiFetch(`/api/solar?clientId=${encodeURIComponent(getClientId())}&device=${encodeURIComponent(getDeviceLabel())}&deviceId=${encodeURIComponent(devId)}`, { cache: 'no-store' });
    const { data, config, txLog, hourly24, zeroExportWriteEnabled, pollTarget, manualLimitKw, realtimeMode, plants } = await res.json();
    latestConfig = config;
    updateBrandIdentity(plants);
    latestZeroExportEnabled = !!zeroExportWriteEnabled;
    latestManualLimitKw = (typeof manualLimitKw === 'number') ? manualLimitKw : null;

    const ptSel = document.getElementById('pollTargetSelect');
    if (ptSel && pollTarget && document.activeElement !== ptSel) ptSel.value = pollTarget;

    if (config.branding) {
      document.getElementById('brandCompany').textContent = config.branding.company || 'FARHAN ELECTRONICS';
      document.getElementById('brandPhone').textContent = config.branding.phone || '';
    }
    const lcEl = document.getElementById('liveClock');
    if (lcEl) lcEl.textContent = new Date().toLocaleString();

    const btn = document.getElementById('comConnectBtn');
    if (btn) {
      btn.textContent = data.comConnected ? '🔌 Disconnect' : '🔌 Connect';
      btn.classList.toggle('connected', !!data.comConnected);
    }

    const modeBtn = document.getElementById('modeBtn');
    if (typeof realtimeMode === 'boolean') {
      latestRealtimeMode = realtimeMode;
      renderRealtimeBtn();
    }
    if (modeBtn) {
      modeBtn.dataset.mode = data.mode;
      modeBtn.textContent = data.mode === 'simulation' ? '🧪 Sim ON' : '📡 Live';
    }

    document.getElementById('flowFox').textContent = `${data.foxPowerKw.toFixed(2)} kW`;
    document.getElementById('flowPvDay').textContent = `Daily: ${data.dailyFoxKwh.toFixed(1)} kWh`;
    document.getElementById('flowFoxOut').textContent = `Out: ${data.inverterOutputPct.toFixed(1)}%`;
    document.getElementById('flowFoxFault').textContent = data.foxFaultCode === 0 ? 'Fault: 0 (OK)' : `Fault: ${data.foxFaultCode}`;
    document.getElementById('flowLoad').textContent = `${data.loadPowerKw.toFixed(2)} kW`;
    document.getElementById('flowLoadDay').textContent = `Today: ${data.todayLoadKwh.toFixed(2)} kWh`;
    document.getElementById('flowGridImp').textContent = `Today Imp: ${data.todayImportKwh.toFixed(2)} kWh`;
    document.getElementById('pvPipe').classList.toggle('paused', data.foxPowerKw <= 0.05);
    document.getElementById('loadPipe').classList.toggle('paused', data.loadPowerKw <= 0.05);

    if (data.genActive) {
      document.getElementById('flowMeter').textContent = '0.00 kW';
      document.getElementById('flowMeterDir').textContent = 'Grid Off';
      document.getElementById('flowGen').textContent = `${Math.abs(data.meterPowerKw).toFixed(2)} kW`;
      document.getElementById('flowGenSub').textContent = 'SYNC ACTIVE';
      document.getElementById('genNode').classList.add('active');
      document.getElementById('genPipe').classList.remove('paused');
      document.getElementById('gridPipe').classList.add('paused');
    } else {
      document.getElementById('flowMeter').textContent = `${Math.abs(data.meterPowerKw).toFixed(2)} kW`;
      const isExporting = data.meterPowerKw > 0.1 && data.foxPowerKw > 0;
      document.getElementById('flowMeterDir').textContent = isExporting ? 'Exporting ↑' : 'Importing ↓';
      document.getElementById('flowGen').textContent = '0.00 kW';
      document.getElementById('flowGenSub').textContent = 'STANDBY';
      document.getElementById('genNode').classList.remove('active');
      document.getElementById('genPipe').classList.add('paused');
      const gp = document.getElementById('gridPipe');
      gp.className = 'flow-dot ' + (isExporting ? 'right' : 'left');
      if (!data.comConnected && data.mode !== 'simulation') gp.classList.add('paused');
    }

    document.getElementById('foxStatePill').textContent = data.foxState;
    document.getElementById('genBadge').textContent = data.genActive ? '⚙️ GENERATOR SYNC' : '⚡ GRID MODE';
    document.getElementById('genBadge').className = 'badge ' + (data.genActive ? 'gen' : 'sim');
    const mb = document.getElementById('modbusBadge');
    const isOnline = data.mode === 'simulation' || (!!data.comConnected && !!data.rxOk);
    mb.textContent = isOnline ? '● SYSTEM ONLINE' : '● SYSTEM OFFLINE';
    mb.className = 'badge ' + (isOnline ? 'ok' : 'warn');
    const lamp = document.getElementById('liveLamp');
    const lampTxt = document.getElementById('liveLampTxt');
    if (lamp) {
      lamp.style.background = isOnline ? '#22c55e' : '#dc2626';
      lamp.style.boxShadow = isOnline ? '0 0 8px #22c55e' : '0 0 6px #dc2626';
    }
    if (lampTxt) {
      lampTxt.textContent = isOnline ? 'ONLINE' : 'OFFLINE';
      lampTxt.style.color = isOnline ? '#15803d' : '#b91c1c';
    }
    if (typeof window.__lastRxCount !== 'number') {
      window.__lastRxCount = data.rxCount || 0;
      window.__lastRxAt = data.rxOk ? Date.now() : 0;
    } else if ((data.rxCount || 0) !== window.__lastRxCount) {
      window.__lastRxCount = data.rxCount || 0;
      window.__lastRxAt = Date.now();
    }
    const rxFlowing = data.mode === 'simulation' || (!!data.comConnected && !!data.rxOk && (Date.now() - (window.__lastRxAt || 0) < 5500));
    const rxLamp = document.getElementById('rxTxLamp');
    const rxLampTxt = document.getElementById('rxTxLampTxt');
    if (rxLamp) rxLamp.className = 'rxtx-lamp ' + (rxFlowing ? 'rxtx-green' : 'rxtx-red');
    if (rxLampTxt) {
      rxLampTxt.textContent = rxFlowing ? 'RX/TX' : 'NO RX';
      rxLampTxt.style.color = rxFlowing ? '#15803d' : '#b91c1c';
    }
    const rxp = document.getElementById('rxTxPill');
    if (rxp) rxp.textContent = `TX: ${data.txCount} | RX: ${data.rxCount}`;
    document.getElementById('dailyProdBadge').textContent = `Daily PV: ${data.dailyFoxKwh.toFixed(1)} kWh`;

    const rawEff = Number(data.inverterOutputPct || 0) > 0
      ? Number(data.inverterOutputPct)
      : (data.foxPowerKw > 0 ? (data.foxPowerKw / (data.ratedKw || 125)) * 100 : 0);
    const eff = data.foxPowerKw > 0 ? Math.max(1, Math.min(100, Math.round(rawEff))) : 0;
    drawEffRing(eff);
    document.getElementById('effVal').textContent = `${eff}%`;
    const effKw = document.getElementById('effKwVal');
    if (effKw) effKw.textContent = `${data.foxPowerKw.toFixed(2)} kW`;

    document.getElementById('todayUnits').textContent = `${data.dailyFoxKwh.toFixed(1)}`;
    document.getElementById('monthUnits').textContent = `${data.monthFoxKwh.toFixed(1)}`;
    document.getElementById('yearUnits').textContent = `${data.yearFoxKwh.toFixed(1)}`;
    document.getElementById('totPvKwh').textContent = `${Math.round(data.totalFoxKwh)}`;

    document.getElementById('todayImpVal').textContent = `${data.todayImportKwh.toFixed(2)} kWh`;
    document.getElementById('todayLoadVal').textContent = `${data.todayLoadKwh.toFixed(2)} kWh`;
    document.getElementById('totImpKwh').textContent = `${data.totalImportKwh} kWh`;

    if (!selectedReportDate) {
      const rdi = document.getElementById('reportDateInput');
      if (rdi && !rdi.value) rdi.value = new Date().toISOString().slice(0, 10);
      document.getElementById('report24Summary').innerHTML =
        `Today — PV: <strong>${data.dailyFoxKwh} kWh</strong> • Grid Import: <strong>${data.todayImportKwh.toFixed(2)} kWh</strong> • Grid Export: <strong>${data.todayExportKwh} kWh</strong> • Factory Load: <strong>${data.todayLoadKwh.toFixed(2)} kWh</strong>`;
      render24hChart(hourly24);
    }
    renderStringsTable(data.pvStrings);
    const fStr = `${(data.gridFreqHz || 50.0).toFixed(2)} Hz`;
    const ph = data.acPhases || { v1: 0, v2: 0, v3: 0, a1: 0, a2: 0, a3: 0, pf1: 1, pf2: 1, pf3: 1 };
    const avgV = ((ph.v1 || 0) + (ph.v2 || 0) + (ph.v3 || 0)) / 3 || 230;
    const pfVal = Number(data.powerFactor ?? 1.0);
    const loadKw = Number(data.loadPowerKw || 0);
    const loadAmps = avgV > 10 ? Math.round((loadKw * 1000) / (1.732 * avgV * Math.max(0.5, pfVal))) : 0;
    const tlb = document.getElementById('totalLoadAmpBadge');
    if (tlb) tlb.textContent = `Total: ${loadKw.toFixed(1)} kW (${loadAmps} A)`;
    const foxKw = Number(data.foxPowerKw || 0);
    const isImporting = loadKw >= foxKw;
    const calcInvA = (v) => (foxKw * 1000) / (3 * Math.max(180, v || 230));
    const calcTotA = (v, gridA) => Math.max(0, calcInvA(v) + (isImporting ? 1 : -1) * (gridA || 0));
    document.getElementById('pfTotalBadge').textContent = `PF: ${pfVal.toFixed(2)}`;
    document.getElementById('ph1Volt').textContent = `${ph.v1.toFixed(1)} V`;
    document.getElementById('ph1Amp').textContent = `Grid: ${ph.a1.toFixed(1)} A`;
    const i1 = document.getElementById('ph1InvAmp'); if (i1) i1.textContent = `Inverter: ${calcInvA(ph.v1).toFixed(1)} A`;
    const t1 = document.getElementById('ph1TotAmp'); if (t1) t1.textContent = `Total: ${calcTotA(ph.v1, ph.a1).toFixed(1)} A`;
    document.getElementById('ph1Meta').textContent = `${fStr} • PF ${(ph.pf1 ?? 1).toFixed(2)}`;
    document.getElementById('ph2Volt').textContent = `${ph.v2.toFixed(1)} V`;
    document.getElementById('ph2Amp').textContent = `Grid: ${ph.a2.toFixed(1)} A`;
    const i2 = document.getElementById('ph2InvAmp'); if (i2) i2.textContent = `Inverter: ${calcInvA(ph.v2).toFixed(1)} A`;
    const t2 = document.getElementById('ph2TotAmp'); if (t2) t2.textContent = `Total: ${calcTotA(ph.v2, ph.a2).toFixed(1)} A`;
    document.getElementById('ph2Meta').textContent = `${fStr} • PF ${(ph.pf2 ?? 1).toFixed(2)}`;
    document.getElementById('ph3Volt').textContent = `${ph.v3.toFixed(1)} V`;
    document.getElementById('ph3Amp').textContent = `Grid: ${ph.a3.toFixed(1)} A`;
    const i3 = document.getElementById('ph3InvAmp'); if (i3) i3.textContent = `Inverter: ${calcInvA(ph.v3).toFixed(1)} A`;
    const t3 = document.getElementById('ph3TotAmp'); if (t3) t3.textContent = `Total: ${calcTotA(ph.v3, ph.a3).toFixed(1)} A`;
    document.getElementById('ph3Meta').textContent = `${fStr} • PF ${(ph.pf3 ?? 1).toFixed(2)}`;

    document.getElementById('txLogBox').textContent = (txLog && txLog.length) ? txLog.join('\n') : 'Port free. Click Connect to start reading.';
    document.getElementById('rxStatusText').textContent = data.rxInfo;

    document.getElementById('stripState').textContent = data.foxState;
    document.getElementById('stripFault').textContent = data.foxFaultCode === 0 ? 'NORMAL (0)' : `FAULT ${data.foxFaultCode}`;
    document.getElementById('stripCt').textContent = `${data.ctValue} / ${data.ptValue}`;
    document.getElementById('stripPi').textContent = data.piIntegral;
    const updTime = data.lastUpdated ? new Date(data.lastUpdated).toLocaleTimeString() : '--';
    document.getElementById('diagTime').textContent = updTime;
    const pvt = document.getElementById('pvUpdateTime');
    if (pvt) pvt.textContent = updTime;

    const wlt = document.getElementById('writeLimitToggle');
    if (wlt) wlt.checked = !!zeroExportWriteEnabled;
    const lst = document.getElementById('limitStatusText');
    if (lst) lst.textContent = data.limitWriteStatus || (zeroExportWriteEnabled ? 'ACTIVE' : 'OFF (blank = Auto PI)');
    const sgr = document.getElementById('simGenRow');
    if (sgr) sgr.style.display = data.mode === 'simulation' ? 'flex' : 'none';
  } catch {}
}

async function saveSetpoints() {
  const res = await apiFetch('/api/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      gridSetpointKw: Number(document.getElementById('gridSpInput').value),
      genSetpointKw: Number(document.getElementById('genSpInput').value)
    })
  });
  if (res.ok) {
    const b = document.getElementById('saveSpBtn');
    if (b) { b.textContent = '✓ Saved'; setTimeout(() => { b.textContent = 'Set'; }, 1200); }
  }
  fetchSolar();
}

async function saveManualLimit() {
  const raw = document.getElementById('manualLimitInput').value;
  const clamped = raw === '' ? null : Math.max(0, Number(raw));
  if (clamped !== null) document.getElementById('manualLimitInput').value = clamped;
  const payload = { limitKw: clamped };
  if (clamped !== null) {
    payload.zeroExportWrite = true;
    const tgl = document.getElementById('writeLimitToggle');
    if (tgl) tgl.checked = true;
  }
  const res = await apiFetch('/api/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok) {
    const b = document.getElementById('saveLimitBtn');
    if (data.writeStatus && data.writeStatus.startsWith('ERR')) {
      if (b) { b.textContent = '⚠ ERR'; setTimeout(() => { b.textContent = 'Apply'; }, 2000); }
      alert('Fox Limit Write Error: ' + data.writeStatus);
    } else if (b) {
      b.textContent = '✓ Applied';
      setTimeout(() => { b.textContent = 'Apply'; }, 1200);
    }
  }
  fetchSolar();
}

async function toggleZeroWrite() {
  const checked = document.getElementById('writeLimitToggle').checked;
  const raw = document.getElementById('manualLimitInput').value;
  const payload = { zeroExportWrite: checked };
  if (checked && raw !== '') payload.limitKw = Math.max(0, Number(raw));
  await apiFetch('/api/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  fetchSolar();
}

async function toggleSimGen() {
  await apiFetch('/api/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ simGen: document.getElementById('simGenToggle').checked })
  });
  fetchSolar();
}

async function scanFoxStrings() {
  const btn = document.getElementById('scanFoxBtn');
  const banner = document.getElementById('scanResultBanner');
  if (btn) { btn.disabled = true; btn.textContent = 'Scanning...'; }
  if (banner) {
    banner.style.display = 'block';
    banner.textContent = 'Scanning Fox registers (0x9C40..0x9CE0 & 39070..39090)... please wait ~8s';
  }
  try {
    const res = await apiFetch('/api/fox/scan-strings', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) {
      if (banner) banner.textContent = data.error || 'Connect COM port first.';
      alert(data.error || 'Connect COM port first.');
    } else {
      if (banner) {
        banner.style.display = 'block';
        banner.textContent = 'SCAN RESULT: ' + (data.scanResultText || 'No data');
      }
      openTxModal();
      fetchSolar();
    }
  } catch (e) {
    if (banner) banner.textContent = 'Scan Error: ' + e.message;
    alert(e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🔍 Scan Strings'; }
  }
}

function openTxModal() { document.getElementById('txModal').classList.remove('hidden'); }
function closeTxModal() { document.getElementById('txModal').classList.add('hidden'); }

let latestZeroExportEnabled = false;
let latestManualLimitKw = null;
let latestRealtimeMode = false;

async function saveDongleWifiBle() {
  const ssid = (document.getElementById('bleWifiSsid')?.value || '').trim();
  const pass = (document.getElementById('bleWifiPass')?.value || '').trim();
  const msg = document.getElementById('bleWifiMsg');
  if (!ssid) { alert('Please enter Wi-Fi Name (SSID)'); return; }
  if (navigator.bluetooth) {
    try {
      if (msg) msg.textContent = 'Scanning Bluetooth Dongle...';
      const dev = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: ['4fafc201-1fb5-459e-8fcc-c5c9c331914b'] });
      const srv = await dev.gatt.connect();
      const svc = await srv.getPrimaryService('4fafc201-1fb5-459e-8fcc-c5c9c331914b');
      const ch = await svc.getCharacteristic('beb5483e-36e1-4688-b7f5-ea07361b26a8');
      await ch.writeValue(new TextEncoder().encode(JSON.stringify({ ssid, pass })));
      if (msg) msg.textContent = '✅ Saved to Dongle via Bluetooth!';
      return;
    } catch (e) {
      if (msg) msg.textContent = 'Opening Dongle Setup (192.168.4.1)...';
    }
  }
  window.open('http://192.168.4.1/setup', '_blank');
}

function renderRealtimeBtn() {
  const btn = document.getElementById('realtimeToggleBtn');
  if (!btn) return;
  btn.style.background = latestRealtimeMode ? '#16a34a' : '#dc2626';
  btn.textContent = latestRealtimeMode ? '⚡ Real-Time: ON' : '⚡ Real-Time: OFF';
}

async function toggleRealtimeMode() {
  try {
    const res = await apiFetch('/api/esp32/realtime', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: !latestRealtimeMode })
    });
    const j = await res.json();
    if (j && typeof j.realtimeMode === 'boolean') {
      latestRealtimeMode = j.realtimeMode;
      renderRealtimeBtn();
    }
  } catch (e) {
    alert('Real-Time toggle error: ' + e.message);
  }
}

function handleExportFormat(sel) {
  const val = sel ? sel.value : '';
  if (sel) sel.value = '';
  if (val === 'pdf') export24hPdf();
  else if (val === 'excel') export24hCsv();
}

let latestMonthlyReport = null;

function exportMonthlyPdf() {
  if (!latestMonthlyReport || !Array.isArray(latestMonthlyReport.rows) || !latestMonthlyReport.rows.length) {
    return alert('Please click Load Report first.');
  }
  const { from, to, totals, rows } = latestMonthlyReport;
  const rowsHtml = rows.map(r =>
    `<tr><td>${r.date}</td><td>${r.pv_kwh ?? r.pvKwh ?? 0}</td><td>${r.import_kwh ?? r.importKwh ?? 0}</td><td>${r.export_kwh ?? r.exportKwh ?? 0}</td><td><strong>${r.load_kwh ?? r.loadKwh ?? 0}</strong></td></tr>`
  ).join('');
  const win = window.open('', '_blank', 'width=900,height=700');
  if (!win) return alert('Popup blocked — please allow popups to save PDF.');
  win.document.write(`<!DOCTYPE html><html><head><title>Farhan Electronics Monthly Report (${from} to ${to})</title><style>body{font-family:Segoe UI,sans-serif;padding:24px;color:#0f172a}h2{color:#0369a1;margin-bottom:4px}table{width:100%;border-collapse:collapse;margin-top:14px;font-size:12px}th,td{border:1px solid #cbd5e1;padding:6px 8px;text-align:center}th{background:#f1f5f9}.sum{margin-top:10px;font-weight:700;background:#f0f9ff;padding:10px;border-radius:8px}</style></head><body><h2>FARHAN ELECTRONICS — Monthly Energy Report (${from} → ${to})</h2><div class="sum">Solar PV: ${totals.pvKwh} kWh | Grid Import: ${totals.importKwh} kWh | Grid Export: ${totals.exportKwh} kWh | Factory Load: ${totals.loadKwh} kWh</div><table><thead><tr><th>Date</th><th>PV (kWh)</th><th>Import (kWh)</th><th>Export (kWh)</th><th>Load (kWh)</th></tr></thead><tbody>${rowsHtml}</tbody></table><script>window.onload=()=>window.print();<\/script></body></html>`);
  win.document.close();
}

function openMonthlyReport() {
  const today = new Date().toISOString().slice(0, 10);
  const first = today.slice(0, 8) + '01';
  const f = document.getElementById('mFromDate');
  const t = document.getElementById('mToDate');
  if (f && !f.value) f.value = first;
  if (t && !t.value) t.value = today;
  document.getElementById('monthlyModal').classList.remove('hidden');
  loadMonthlyReport();
}

function closeMonthlyReport() {
  document.getElementById('monthlyModal').classList.add('hidden');
}

async function loadMonthlyReport() {
  const from = document.getElementById('mFromDate').value;
  const to = document.getElementById('mToDate').value;
  const res = await apiFetch(`/api/reports/monthly?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
  const j = await res.json();
  latestMonthlyReport = { from, to, totals: j.totals || { pvKwh: 0, importKwh: 0, exportKwh: 0, loadKwh: 0 }, rows: j.rows || [] };
  const tot = latestMonthlyReport.totals;
  document.getElementById('mSummary').innerHTML = `Range (${from} → ${to}) — PV: <strong>${tot.pvKwh} kWh</strong> • Import: <strong>${tot.importKwh} kWh</strong> • Export: <strong>${tot.exportKwh} kWh</strong> • Load: <strong>${tot.loadKwh} kWh</strong>`;
  const tb = document.getElementById('mTbody');
  tb.innerHTML = (j.rows && j.rows.length)
    ? j.rows.map(r => `<tr><td style="padding:6px;border-bottom:1px solid #e2e8f0;">${r.date}</td><td style="padding:6px;text-align:right;border-bottom:1px solid #e2e8f0;">${r.pv_kwh}</td><td style="padding:6px;text-align:right;border-bottom:1px solid #e2e8f0;">${r.import_kwh}</td><td style="padding:6px;text-align:right;border-bottom:1px solid #e2e8f0;">${r.export_kwh}</td><td style="padding:6px;text-align:right;border-bottom:1px solid #e2e8f0;"><strong>${r.load_kwh}</strong></td></tr>`).join('')
    : '<tr><td colspan="5" style="padding:8px;color:#64748b;">No saved records in this date range yet.</td></tr>';
}

async function openSettings() {
  const pin = window.prompt('🔒 Enter Settings PIN:');
  if (pin === null) return;
  let ok = false;
  const knownPin = latestConfig?.appAuth?.settingsPin;
  if (knownPin) {
    ok = pin.trim() === String(knownPin).trim();
  } else {
    try {
      const res = await Promise.race([
        apiFetch('/api/auth/verify-pin', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pin: pin.trim() })
        }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 2500))
      ]);
      ok = res.ok;
    } catch {
      ok = pin.trim() === '7877';
    }
  }
  if (!ok) {
    alert('❌ Wrong Settings PIN!');
    return;
  }
  const apiInp = document.getElementById('cfgApiBase');
  if (apiInp) apiInp.value = localStorage.getItem('scadaApiBase') || '';
  renderRealtimeBtn();
  if (latestConfig) {
    document.getElementById('cfgCompany').value = latestConfig.branding?.company || 'FARHAN ELECTRONICS';
    document.getElementById('cfgPhone').value = latestConfig.branding?.phone || '';
    const cfgPortSel = document.getElementById('cfgPort');
    if (latestConfig.serial?.port && [...cfgPortSel.options].some(o => o.value === latestConfig.serial.port)) {
      cfgPortSel.value = latestConfig.serial.port;
    }
    document.getElementById('cfgBaud').value = latestConfig.serial?.baudRate || 9600;
    document.getElementById('cfgFoxId').value = latestConfig.foxInverter?.slaveId || 1;
    document.getElementById('cfgRatedKw').value = latestConfig.foxInverter?.ratedKw || 125;
    document.getElementById('cfgMeterId').value = latestConfig.adl3000Meter?.slaveId || 11;
    document.getElementById('cfgCt').value = latestConfig.adl3000Meter?.ctValue || 60;
    document.getElementById('cfgPt').value = latestConfig.adl3000Meter?.ptValue || 1;
    document.getElementById('cfgMonthPv').value = '';
    document.getElementById('cfgYearPv').value = '';
    document.getElementById('cfgZeroExportEnable').checked = !!latestZeroExportEnabled;
    document.getElementById('cfgGridSp').value = latestConfig.controller?.gridSetpointKw ?? 0;
    const hasManLim = (typeof latestManualLimitKw === 'number');
    const manEn = document.getElementById('cfgManualLimitEnable');
    if (manEn) manEn.checked = hasManLim;
    document.getElementById('cfgManualLimitKw').value = hasManLim ? latestManualLimitKw : '';
    syncManualLimitUi();
    document.getElementById('cfgGenLimitKw').value = latestConfig.controller?.genSetpointKw ?? 5;
    document.getElementById('cfgGenStartPct').value = latestConfig.controller?.genSoftStartPct ?? 2.0;
    document.getElementById('cfgGenRampPct').value = latestConfig.controller?.genSoftRampPct ?? 1.5;
  }
  document.getElementById('settingsModal').classList.remove('hidden');
  loadPorts(latestConfig?.serial?.port);
}
function clampManualLimitInput() {
  const rated = Math.max(1, Number(document.getElementById('cfgRatedKw')?.value || latestConfig?.foxInverter?.ratedKw || 125));
  const inp = document.getElementById('cfgManualLimitKw');
  if (!inp) return;
  inp.max = rated;
  if (inp.value !== '') {
    const v = Number(inp.value);
    if (v > rated) inp.value = rated;
    if (v < 0) inp.value = 0;
  }
}

function syncManualLimitUi() {
  const en = !!document.getElementById('cfgManualLimitEnable')?.checked;
  const inp = document.getElementById('cfgManualLimitKw');
  const st = document.getElementById('cfgManLimState');
  clampManualLimitInput();
  if (inp) {
    inp.disabled = !en;
    inp.style.opacity = en ? '1' : '0.5';
    inp.placeholder = en ? ('0 - ' + (inp.max || 125) + ' kW') : 'OFF';
  }
  if (st) {
    st.textContent = en ? '(ON)' : '(OFF)';
    st.style.color = en ? '#16a34a' : '#dc2626';
  }
}

function closeSettings() { document.getElementById('settingsModal').classList.add('hidden'); }
async function saveSettings() {
  try {
    const apiInp = document.getElementById('cfgApiBase');
    if (apiInp) {
      const v = apiInp.value.trim().replace(/\/+$/, '');
      if (v) localStorage.setItem('scadaApiBase', v);
      else localStorage.removeItem('scadaApiBase');
    }
    const mPv = document.getElementById('cfgMonthPv').value;
    const yPv = document.getElementById('cfgYearPv').value;
    const manEn = !!document.getElementById('cfgManualLimitEnable')?.checked;
    const ratedMax = Math.max(1, Number(document.getElementById('cfgRatedKw').value || 125));
    const manRaw = document.getElementById('cfgManualLimitKw').value;
    const manVal = (!manEn || manRaw === '') ? null : Math.min(ratedMax, Math.max(0, Number(manRaw)));
    const zeOn = !!document.getElementById('cfgZeroExportEnable').checked;
    const cfgPayload = {
      company: document.getElementById('cfgCompany').value.trim(),
      phone: document.getElementById('cfgPhone').value.trim(),
      port: document.getElementById('cfgPort').value.trim(),
      baudRate: Number(document.getElementById('cfgBaud').value),
      foxSlaveId: Number(document.getElementById('cfgFoxId').value),
      ratedKw: ratedMax,
      meterSlaveId: Number(document.getElementById('cfgMeterId').value),
      ctValue: Number(document.getElementById('cfgCt').value),
      ptValue: Number(document.getElementById('cfgPt').value),
      priorMonthPvKwh: mPv !== '' ? Number(mPv) : undefined,
      priorYearPvKwh: yPv !== '' ? Number(yPv) : undefined,
      gridSetpointKw: Math.max(0, Number(document.getElementById('cfgGridSp').value)),
      genSetpointKw: Math.max(0, Number(document.getElementById('cfgGenLimitKw').value)),
      genSoftStartPct: Number(document.getElementById('cfgGenStartPct').value),
      genSoftRampPct: Number(document.getElementById('cfgGenRampPct').value)
    };

    // Close modal immediately on Save tap (don't block UI!)
    closeSettings();

    const res = await apiFetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cfgPayload)
    });
    if (!res.ok) {
      alert('Failed to save settings.');
      return;
    }
    await Promise.race([
      apiFetch('/api/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ zeroExportWrite: zeOn, limitKw: manVal })
      }),
      new Promise(r => setTimeout(r, 2000))
    ]);
    fetchSolar();
  } catch (err) {
    alert('Save error: ' + err.message);
  }
}

const isDesktopLocal = !window.Capacitor && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') && (window.location.port === '4100' || window.location.port === '4200');
if (isDesktopLocal) {
  setInterval(() => { apiFetch('/api/heartbeat', { method: 'POST' }).catch(() => {}); }, 2000);
  apiFetch('/api/heartbeat', { method: 'POST' }).catch(() => {});
  // Auto-connect COM port once when Desktop web page opens (never on Mobile APK or Render)
  setTimeout(async () => {
    try {
      const r = await apiFetch('/api/solar', { cache: 'no-store' });
      const j = await r.json();
      const savedPort = j?.config?.serial?.port || latestConfig?.serial?.port || '';
      if (j?.data && !j.data.comConnected && savedPort) {
        const baudRate = Number(j?.config?.serial?.baudRate || latestConfig?.serial?.baudRate || 9600);
        await apiFetch('/api/com/connect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ port: savedPort, baudRate })
        });
      }
    } catch {}
  }, 600);
}

function updateBrandIdentity(plants) {
  const u = localStorage.getItem('scadaAuthUser') || '';
  const storedPlant = localStorage.getItem('scadaPlantName') || '';
  const storedDev = localStorage.getItem('scadaDeviceId') || '';
  const p0 = Array.isArray(plants) && plants.length ? plants[0] : null;
  const factoryName = storedPlant || (p0 && p0.plant_name) || '';
  const facEl = document.getElementById('topbarFactoryName');
  if (facEl) facEl.textContent = factoryName;
  const usrEl = document.getElementById('activeUserBadge');
  if (usrEl) usrEl.textContent = u ? `👤 ${u}` : '';

  const isSolis = /solis/i.test(factoryName + ' ' + storedDev);
  const invImg = document.querySelector('img[src*="fox-125kw"], img[src*="solis-110kw"]');
  if (invImg) {
    const targetSrc = isSolis ? 'img/solis-110kw.jpg' : 'img/fox-125kw.jpg';
    if (!invImg.getAttribute('src').endsWith(targetSrc)) invImg.setAttribute('src', targetSrc);
    invImg.alt = isSolis ? 'Solis Inverter 110 kW' : 'Fox Inverter 125 kW';
  }
  const invTitle = document.querySelector('.inv-node .n-title');
  if (invTitle) invTitle.textContent = isSolis ? 'SOLIS INVERTER 110 kW' : 'FOX INVERTER 125 kW';
}

function logoutApp() {
  localStorage.removeItem('scadaAuthUser');
  localStorage.removeItem('scadaAuthPass');
  localStorage.removeItem('scadaPlantName');
  localStorage.removeItem('scadaDeviceId');
  const uEl = document.getElementById('loginUser');
  const pEl = document.getElementById('loginPass');
  const eEl = document.getElementById('loginErr');
  if (uEl) uEl.value = '';
  if (pEl) pEl.value = '';
  if (eEl) eEl.textContent = '';
  updateBrandIdentity();
  const gate = document.getElementById('appLoginGate');
  if (gate) gate.classList.remove('hidden');
}

async function submitAppLogin() {
  const u = (document.getElementById('loginUser').value || '').trim();
  const p = (document.getElementById('loginPass').value || '').trim();
  const errEl = document.getElementById('loginErr');
  try {
    const res = await apiFetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: u, password: p })
    });
    const j = await res.json();
    if (!res.ok || !j.ok) {
      if (errEl) errEl.textContent = j.error || 'Invalid ID or Password';
      return;
    }
    localStorage.setItem('scadaAuthUser', u);
    localStorage.setItem('scadaAuthPass', p);
    if (Array.isArray(j.plants) && j.plants.length) {
      localStorage.setItem('scadaPlantName', j.plants[0].plant_name || '');
      localStorage.setItem('scadaDeviceId', j.plants[0].device_id || '');
    }
    updateBrandIdentity(j.plants);
    document.getElementById('appLoginGate').classList.add('hidden');
    fetchSolar();
  } catch (e) {
    if (errEl) errEl.textContent = 'Connection error: ' + e.message;
  }
}

(async function checkAuthGate() {
  if (isDesktopLocal) return;
  const u = localStorage.getItem('scadaAuthUser');
  const p = localStorage.getItem('scadaAuthPass');
  const gate = document.getElementById('appLoginGate');
  if (!u || !p) {
    if (gate) gate.classList.remove('hidden');
    return;
  }
  try {
    const res = await apiFetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: u, password: p })
    });
    if (res.status === 401) {
      localStorage.removeItem('scadaAuthUser');
      localStorage.removeItem('scadaAuthPass');
      if (gate) gate.classList.remove('hidden');
    }
  } catch {}
})();

function initMobileSwipeTabs() {
  const tabsWrap = document.getElementById('mobileTabs');
  const mainLayout = document.querySelector('.main-layout');
  if (!tabsWrap || !mainLayout) return;
  const tabs = Array.from(tabsWrap.querySelectorAll('.m-tab'));
  tabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.slide || 0);
      const w = mainLayout.clientWidth || window.innerWidth;
      mainLayout.scrollTo({ left: idx * w, behavior: 'smooth' });
      tabs.forEach((t, i) => t.classList.toggle('active', i === idx));
    });
  });
  let lastIdx = 0;
  mainLayout.addEventListener('scroll', () => {
    const w = mainLayout.clientWidth || window.innerWidth;
    if (w <= 0) return;
    const idx = Math.max(0, Math.min(tabs.length - 1, Math.round(mainLayout.scrollLeft / w)));
    if (idx !== lastIdx) {
      lastIdx = idx;
      tabs.forEach((t, i) => t.classList.toggle('active', i === idx));
    }
  }, { passive: true });
}

let deferredPwaPrompt = null;
(function initPwaInstallBtn() {
  const btn = document.getElementById('pwaInstallBtn');
  if (!btn) return;
  const isStandalone = window.Capacitor || window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone;
  if (isStandalone) btn.style.display = 'none';
})();
window.addEventListener('beforeinstallprompt', (e) => {
  if (window.Capacitor) return;
  e.preventDefault();
  deferredPwaPrompt = e;
  const btn = document.getElementById('pwaInstallBtn');
  if (btn) btn.style.display = 'inline-flex';
});
window.addEventListener('appinstalled', () => {
  deferredPwaPrompt = null;
  const btn = document.getElementById('pwaInstallBtn');
  if (btn) btn.style.display = 'none';
});
async function installPwaApp() {
  if (deferredPwaPrompt) {
    deferredPwaPrompt.prompt();
    await deferredPwaPrompt.userChoice.catch(() => {});
    deferredPwaPrompt = null;
    const btn = document.getElementById('pwaInstallBtn');
    if (btn) btn.style.display = 'none';
    return;
  }
  alert('App install karne ke liye browser ke ⋮ / ⋯ menu se "Install App" ya "Add to Home Screen" par click karein.');
}

initMobileSwipeTabs();
if (!window.Capacitor && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
loadPorts();
fetchSolar();
setInterval(fetchSolar, 1400);
