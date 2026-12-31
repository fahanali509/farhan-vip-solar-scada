const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const db = require('./db');
let SerialPort = null;
try { ({ SerialPort } = require('serialport')); } catch {}

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const CONFIG_PATH = path.join(__dirname, 'modbus-config.json');
const HISTORY_PATH = path.join(__dirname, 'energy-history.json');
let config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
db.ensureDefaultPlant(config);
let realtimeMode = false;

// Ensure clean defaults (CT 60, PT 1, 9600)
config.adl3000Meter = config.adl3000Meter || {};
config.adl3000Meter.slaveId = config.adl3000Meter.slaveId ?? 11;
config.adl3000Meter.ctValue = config.adl3000Meter.ctValue ?? 60;
config.adl3000Meter.ptValue = config.adl3000Meter.ptValue ?? 1;
config.serial = config.serial || { port: '', baudRate: 9600, dataBits: 8, stopBits: 1, parity: 'none' };

function localDateKey(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function loadHistory() {
  const today = localDateKey();
  const month = today.slice(0, 7);
  const year = today.slice(0, 4);
  const emptyHours = () => Array.from({ length: 24 }, (_, h) => ({
    hour: h,
    label: `${String(h).padStart(2, '0')}:00`,
    importKwh: 0,
    exportKwh: 0,
    pvKwh: 0,
    loadKwh: 0,
    avgGridKw: 0,
    samples: 0
  }));
  try {
    if (fs.existsSync(HISTORY_PATH)) {
      const h = JSON.parse(fs.readFileSync(HISTORY_PATH, 'utf8'));
      if (Array.isArray(h.hourly24) && h.hourly24.length === 24) return h;
    }
  } catch {}
  return {
    dayKey: today,
    monthKey: month,
    yearKey: year,
    dayStart: null,
    monthStart: null,
    yearStart: null,
    dayIntegratedImp: 0,
    dayIntegratedLoad: 0,
    hourly24: emptyHours(),
    dailyArchive: {},
    lastHourSample: null
  };
}

let history = loadHistory();
function saveHistory() {
  try {
    const tmp = HISTORY_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(history, null, 2));
    fs.renameSync(tmp, HISTORY_PATH);
  } catch {
    try { fs.writeFileSync(HISTORY_PATH, JSON.stringify(history, null, 2)); } catch {}
  }
}

let piIntegral = 0;
let inverterOutput = 1000;
let meterFailsafe = false;
let simGenActive = false;
let wasGenActive = false;
let zeroExportWriteEnabled = false;
let manualLimitKw = null; // null = auto PI, number = fixed kW cap

let serialPort = null;
let comConnected = false;
let pollingInFlight = false;
let txLog = [];

function pushLog(line) {
  const ts = new Date().toLocaleTimeString('en-GB', { hour12: false });
  txLog.unshift(`[${ts}] ${line}`);
  if (txLog.length > 60) txLog.length = 60;
}

const otherPlantLive = new Map();
function getOtherPlantData(devId) {
  if (!otherPlantLive.has(devId)) {
    otherPlantLive.set(devId, {
      mode: 'live',
      comConnected: false,
      modbusStatus: `WAITING FOR DATA (${devId})`,
      meterStatus: 'IDLE',
      foxState: 'OFFLINE (NO DEVICE)',
      foxFaultCode: 0,
      genActive: false,
      genBitRaw: 0,
      ctValue: config.adl3000Meter.ctValue || 60,
      ptValue: config.adl3000Meter.ptValue || 1,
      foxPowerKw: 0,
      meterPowerKw: 0,
      loadPowerKw: 0,
      inverterOutputPct: 0,
      piIntegral: 0,
      piStepOutput: 0,
      dailyFoxKwh: 0,
      todayImportKwh: 0,
      todayExportKwh: 0,
      todayLoadKwh: 0,
      monthFoxKwh: 0,
      monthImportKwh: 0,
      monthExportKwh: 0,
      monthLoadKwh: 0,
      yearFoxKwh: 0,
      yearImportKwh: 0,
      yearExportKwh: 0,
      yearLoadKwh: 0,
      totalFoxKwh: 0,
      totalExportKwh: 0,
      totalImportKwh: 0,
      gridSetpointKw: 0,
      genSetpointKw: 50,
      ratedKw: 110,
      txCount: 0,
      rxCount: 0,
      rxOk: false,
      txInfo: 'IDLE',
      rxInfo: `WAITING FOR ${devId}`,
      gridFreqHz: 50.0,
      powerFactor: 1.0,
      acPhases: { v1: 0, v2: 0, v3: 0, a1: 0, a2: 0, a3: 0, pf1: 1, pf2: 1, pf3: 1 },
      pvStrings: [],
      lastUpdated: null
    });
  }
  return otherPlantLive.get(devId);
}

let liveData = {
  mode: 'live', // 'live' or 'simulation'
  comConnected: false,
  modbusStatus: 'DISCONNECTED (PORT FREE)',
  meterStatus: 'IDLE',
  foxState: 'STANDBY',
  foxFaultCode: 0,
  genActive: false,
  genBitRaw: 0,
  ctValue: config.adl3000Meter.ctValue || 60,
  ptValue: config.adl3000Meter.ptValue || 1,
  foxPowerKw: 0,
  meterPowerKw: 0,
  loadPowerKw: 0,
  inverterOutputPct: 100.0,
  piIntegral: 0,
  piStepOutput: 0,
  dailyFoxKwh: 0,
  todayImportKwh: 0,
  todayExportKwh: 0,
  todayLoadKwh: 0,
  monthFoxKwh: 0,
  monthImportKwh: 0,
  monthExportKwh: 0,
  monthLoadKwh: 0,
  yearFoxKwh: 0,
  yearImportKwh: 0,
  yearExportKwh: 0,
  yearLoadKwh: 0,
  totalFoxKwh: 0,
  totalExportKwh: 0,
  totalImportKwh: 0,
  gridSetpointKw: config.controller?.gridSetpointKw ?? 0,
  genSetpointKw: config.controller?.genSetpointKw ?? 5,
  ratedKw: config.foxInverter?.ratedKw ?? 50,
  txCount: 0,
  rxCount: 0,
  rxOk: false,
  txInfo: 'IDLE',
  rxInfo: 'PORT FREE',
  gridFreqHz: 50.0,
  powerFactor: 1.0,
  acPhases: { v1: 0, v2: 0, v3: 0, a1: 0, a2: 0, a3: 0, pf1: 1, pf2: 1, pf3: 1 },
  pvStrings: Array.from({ length: 20 }, (_, i) => ({ id: i + 1, v: 0, a: 0, kw: 0 })),
  lastUpdated: new Date().toISOString()
};

// Restore saved energy units immediately on startup (never reset to 0 after restart)
if (history.lastLiveTotals && typeof history.lastLiveTotals === 'object') {
  const s = history.lastLiveTotals;
  const sameDay = history.dayKey === localDateKey();
  if (sameDay) {
    liveData.dailyFoxKwh = s.dailyFoxKwh ?? 0;
    liveData.todayImportKwh = Math.max(s.todayImportKwh ?? 0, +(history.dayIntegratedImp || 0).toFixed(2));
    liveData.todayExportKwh = s.todayExportKwh ?? 0;
    liveData.todayLoadKwh = Math.max(s.todayLoadKwh ?? 0, +(history.dayIntegratedLoad || 0).toFixed(2));
  }
  liveData.monthFoxKwh = s.monthFoxKwh ?? 0;
  liveData.monthImportKwh = s.monthImportKwh ?? 0;
  liveData.monthExportKwh = s.monthExportKwh ?? 0;
  liveData.monthLoadKwh = s.monthLoadKwh ?? 0;
  liveData.yearFoxKwh = s.yearFoxKwh ?? 0;
  liveData.yearImportKwh = s.yearImportKwh ?? 0;
  liveData.yearExportKwh = s.yearExportKwh ?? 0;
  liveData.yearLoadKwh = s.yearLoadKwh ?? 0;
  liveData.totalFoxKwh = s.totalFoxKwh ?? 0;
  liveData.totalExportKwh = s.totalExportKwh ?? 0;
  liveData.totalImportKwh = s.totalImportKwh ?? 0;
}

function crc16(buf) {
  let c = 0xFFFF;
  for (const b of buf) {
    c ^= b;
    for (let i = 0; i < 8; i++) {
      c = (c & 1) ? ((c >> 1) ^ 0xA001) : (c >> 1);
    }
  }
  return [c & 0xFF, (c >> 8) & 0xFF];
}

function toHex(buf) {
  return Array.from(buf).map(b => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function modbusTxRxRetry(slaveId, funcCode, reg, valOrCount, timeoutMs = 850, retries = 1) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await modbusTxRx(slaveId, funcCode, reg, valOrCount, timeoutMs);
    } catch (err) {
      lastErr = err;
      if (attempt < retries) await sleep(60);
    }
  }
  throw lastErr;
}

let busLock = Promise.resolve();
function modbusTxRx(slaveId, funcCode, reg, valOrCount, timeoutMs = 850) {
  const run = () => _modbusTxRxRaw(slaveId, funcCode, reg, valOrCount, timeoutMs);
  const p = busLock.then(run, run);
  busLock = p.catch(() => {});
  return p;
}

async function writeFoxLimit(fId, val) {
  try {
    await modbusTxRxRetry(fId, 6, 0x9D6C, val, 1200, 0);
    return 'FC06';
  } catch {
    await sleep(80);
    await modbusTxRxRetry(fId, 16, 0x9D6C, val, 1200, 0);
    return 'FC16';
  }
}

async function _modbusTxRxRaw(slaveId, funcCode, reg, valOrCount, timeoutMs = 850) {
  if (!serialPort || !serialPort.isOpen) throw new Error('Port closed');
  let frame;
  if (funcCode === 16) {
    frame = Buffer.from([
      slaveId & 0xFF,
      16,
      (reg >> 8) & 0xFF,
      reg & 0xFF,
      0x00, 0x01, 0x02,
      (valOrCount >> 8) & 0xFF,
      valOrCount & 0xFF,
      0, 0
    ]);
    const [crcLo, crcHi] = crc16(frame.subarray(0, 9));
    frame[9] = crcLo;
    frame[10] = crcHi;
  } else {
    frame = Buffer.from([
      slaveId & 0xFF,
      funcCode & 0xFF,
      (reg >> 8) & 0xFF,
      reg & 0xFF,
      (valOrCount >> 8) & 0xFF,
      valOrCount & 0xFF,
      0, 0
    ]);
    const [crcLo, crcHi] = crc16(frame.subarray(0, 6));
    frame[6] = crcLo;
    frame[7] = crcHi;
  }

  const expectedLen = (funcCode === 3 || funcCode === 4) ? (5 + valOrCount * 2) : 8;
  liveData.txCount += 1;
  liveData.txInfo = `ID:${slaveId} FC:${funcCode} Reg:${reg}`;
  pushLog(`TX: ${toHex(frame)}`);

  return new Promise((resolve, reject) => {
    let rxBuf = Buffer.alloc(0);
    let done = false;

    const cleanup = () => {
      if (serialPort) serialPort.removeListener('data', onData);
    };

    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      cleanup();
      if (rxBuf.length > 0) pushLog(`RX (${rxBuf.length}B partial): ${toHex(rxBuf)}`);
      else pushLog('RX: NO REPLY (Timed out)');
      setTimeout(() => {
        try { if (serialPort) serialPort.read(); } catch {}
        reject(new Error('Timed out'));
      }, 120);
    }, timeoutMs);

    const onData = (chunk) => {
      rxBuf = Buffer.concat([rxBuf, chunk]);
      // Scan for valid Modbus response frame (handles leading 0x00/0xFF RS485 turnaround bytes)
      for (let off = 0; off <= rxBuf.length - 5; off++) {
        if (rxBuf[off] !== (slaveId & 0xFF)) continue;
        // Check Modbus exception (5 bytes)
        if (rxBuf[off + 1] === ((funcCode | 0x80) & 0xFF)) {
          const excPkt = rxBuf.subarray(off, off + 5);
          const [eLo, eHi] = crc16(excPkt.subarray(0, 3));
          if (excPkt[3] === eLo && excPkt[4] === eHi) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            cleanup();
            pushLog(`RX EXC: ${toHex(excPkt)}`);
            reject(new Error(`Modbus Exc ${excPkt[2]}`));
            return;
          }
        }
        // Check normal response
        const byteOk = (funcCode === 3 || funcCode === 4) ? (rxBuf[off + 2] === (valOrCount * 2)) : true;
        if (rxBuf[off + 1] === (funcCode & 0xFF) && byteOk && rxBuf.length - off >= expectedLen) {
          const pkt = rxBuf.subarray(off, off + expectedLen);
          const [cLo, cHi] = crc16(pkt.subarray(0, expectedLen - 2));
          if (pkt[expectedLen - 2] === cLo && pkt[expectedLen - 1] === cHi) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            cleanup();
            pushLog(`RX (${pkt.length}B): ${toHex(pkt)}`);
            liveData.rxCount += 1;
            liveData.rxOk = true;
            lastRxSuccessAt = Date.now();
            resolve(pkt);
            return;
          }
        }
      }
    };

    serialPort.on('data', onData);
    try { serialPort.read(); } catch {}
    serialPort.write(frame, (err) => {
      if (err && !done) {
        done = true;
        clearTimeout(timer);
        cleanup();
        reject(err);
      }
    });
  });
}

let lastEnergyTickMs = Date.now();
function updateEnergyBuckets(foxDaily, foxTotal, expTotal, impTotal, gridKw) {
  const now = new Date();
  const nowMs = now.getTime();
  const dtHours = Math.min(0.05, Math.max(0, (nowMs - lastEnergyTickMs) / 3600000));
  lastEnergyTickMs = nowMs;

  const today = localDateKey(now);
  const month = today.slice(0, 7);
  const year = today.slice(0, 4);
  const hr = now.getHours();

  if (!history.dailyArchive) history.dailyArchive = {};
  if (typeof history.dayIntegratedImp !== 'number') history.dayIntegratedImp = 0;
  if (typeof history.dayIntegratedLoad !== 'number') history.dayIntegratedLoad = 0;

  const bogusDay = history.dayStart && (
    (impTotal - history.dayStart.impTotal > 50000) ||
    (expTotal - history.dayStart.expTotal > 50000)
  );
  if (history.dayKey !== today || bogusDay) {
    history.dayKey = today;
    history.dayStart = (impTotal > 0 || expTotal > 0) ? { foxTotal, expTotal, impTotal } : null;
    history.dayIntegratedImp = 0;
    history.dayIntegratedLoad = 0;
    history.hourly24 = Array.from({ length: 24 }, (_, h) => ({
      hour: h, label: `${String(h).padStart(2, '0')}:00`,
      importKwh: 0, exportKwh: 0, pvKwh: 0, loadKwh: 0, avgGridKw: 0, samples: 0
    }));
    history.lastHourSample = null;
  }
  if ((impTotal > 0 || expTotal > 0) && (!history.dayStart || (history.dayStart.impTotal === 0 && impTotal > 0))) {
    history.dayStart = { foxTotal, expTotal, impTotal };
  }

  if (history.monthKey !== month) {
    history.monthKey = month;
    history.monthStart = (impTotal > 0 || foxTotal > 0) ? { foxTotal, expTotal, impTotal } : null;
  }
  if ((impTotal > 0 || foxTotal > 0) && (!history.monthStart || (history.monthStart.impTotal === 0 && impTotal > 0))) {
    history.monthStart = { foxTotal, expTotal, impTotal };
  }

  if (history.yearKey !== year) {
    history.yearKey = year;
    history.yearStart = (impTotal > 0 || foxTotal > 0) ? { foxTotal, expTotal, impTotal } : null;
  }
  if ((impTotal > 0 || foxTotal > 0) && (!history.yearStart || (history.yearStart.impTotal === 0 && impTotal > 0))) {
    history.yearStart = { foxTotal, expTotal, impTotal };
  }

  // Real-time continuous kWh accumulation (so Grid Import & Load climb live every minute)
  const impKwNow = (!liveData.genActive && gridKw < -0.05) ? Math.abs(gridKw) : 0;
  const impInc = impKwNow * dtHours;
  const loadInc = Math.max(0, liveData.loadPowerKw) * dtHours;
  history.dayIntegratedImp = +(history.dayIntegratedImp + impInc).toFixed(3);
  history.dayIntegratedLoad = +(history.dayIntegratedLoad + loadInc).toFixed(3);

  const meterDExp = history.dayStart ? Math.max(0, +(expTotal - history.dayStart.expTotal).toFixed(2)) : 0;
  const meterDImp = history.dayStart ? Math.max(0, +(impTotal - history.dayStart.impTotal).toFixed(2)) : 0;
  const dExp = meterDExp;
  const dImp = Math.max(meterDImp, +history.dayIntegratedImp.toFixed(2));
  const dPv = +foxDaily.toFixed(1);
  const dLoad = Math.max(0, Math.max(+(dPv + dImp - dExp).toFixed(2), +history.dayIntegratedLoad.toFixed(2)));

  liveData.dailyFoxKwh = dPv;
  liveData.todayImportKwh = dImp;
  liveData.todayExportKwh = dExp;
  liveData.todayLoadKwh = dLoad;

  const mPv = history.monthManualBase != null
    ? Math.max(dPv, +(history.monthManualBase + Math.max(0, foxTotal - (history.monthFoxAtSet || 0))).toFixed(1))
    : (history.monthStart ? Math.max(dPv, +(foxTotal - history.monthStart.foxTotal).toFixed(1)) : dPv);
  const mExp = history.monthStart ? Math.max(dExp, +(expTotal - history.monthStart.expTotal).toFixed(1)) : dExp;
  const mImp = history.monthStart ? Math.max(dImp, +(impTotal - history.monthStart.impTotal).toFixed(1)) : dImp;
  liveData.monthFoxKwh = mPv;
  liveData.monthImportKwh = mImp;
  liveData.monthExportKwh = mExp;
  liveData.monthLoadKwh = Math.max(0, +(mPv + mImp - mExp).toFixed(1));

  const yPv = history.yearManualBase != null
    ? Math.max(mPv, +(history.yearManualBase + Math.max(0, foxTotal - (history.yearFoxAtSet || 0))).toFixed(1))
    : (history.yearStart ? Math.max(mPv, +(foxTotal - history.yearStart.foxTotal).toFixed(1)) : mPv);
  const yExp = history.yearStart ? Math.max(mExp, +(expTotal - history.yearStart.expTotal).toFixed(1)) : mExp;
  const yImp = history.yearStart ? Math.max(mImp, +(impTotal - history.yearStart.impTotal).toFixed(1)) : mImp;
  liveData.yearFoxKwh = yPv;
  liveData.yearImportKwh = yImp;
  liveData.yearExportKwh = yExp;
  liveData.yearLoadKwh = Math.max(0, +(yPv + yImp - yExp).toFixed(1));

  liveData.totalFoxKwh = +foxTotal.toFixed(1);
  liveData.totalExportKwh = +expTotal.toFixed(1);
  liveData.totalImportKwh = +impTotal.toFixed(1);

  // 24-hour bucket update + date-wise archive
  const slot = history.hourly24[hr];
  if (slot) {
    const prevAvg = slot.avgGridKw * slot.samples;
    slot.samples += 1;
    slot.avgGridKw = +((prevAvg + gridKw) / slot.samples).toFixed(2);
    slot.importKwh = +(slot.importKwh + impInc).toFixed(3);
    slot.loadKwh = +(slot.loadKwh + loadInc).toFixed(3);
    if (!history.lastHourSample || history.lastHourSample.hour !== hr) {
      history.lastHourSample = { hour: hr, exp: dExp, pv: dPv };
    } else {
      const incExp = Math.max(0, dExp - history.lastHourSample.exp);
      const incPv = Math.max(0, dPv - history.lastHourSample.pv);
      slot.exportKwh = +(slot.exportKwh + incExp).toFixed(2);
      slot.pvKwh = +(slot.pvKwh + incPv).toFixed(2);
      history.lastHourSample = { hour: hr, exp: dExp, pv: dPv };
    }
  }
  history.dailyArchive[today] = {
    date: today, pvKwh: dPv, importKwh: dImp, exportKwh: dExp, loadKwh: dLoad,
    hourly24: history.hourly24
  };
  try { db.upsertDailyEnergy('PLANT_1_ESP32_S3', today, dPv, dImp, dExp, dLoad); } catch {}
  history.lastLiveTotals = {
    dailyFoxKwh: liveData.dailyFoxKwh,
    todayImportKwh: liveData.todayImportKwh,
    todayExportKwh: liveData.todayExportKwh,
    todayLoadKwh: liveData.todayLoadKwh,
    monthFoxKwh: liveData.monthFoxKwh,
    monthImportKwh: liveData.monthImportKwh,
    monthExportKwh: liveData.monthExportKwh,
    monthLoadKwh: liveData.monthLoadKwh,
    yearFoxKwh: liveData.yearFoxKwh,
    yearImportKwh: liveData.yearImportKwh,
    yearExportKwh: liveData.yearExportKwh,
    yearLoadKwh: liveData.yearLoadKwh,
    totalFoxKwh: liveData.totalFoxKwh,
    totalExportKwh: liveData.totalExportKwh,
    totalImportKwh: liveData.totalImportKwh
  };
  saveHistory();
}

function runPiController(metpowerW, genBit, foxPowerRaw) {
  const isGen = genBit > 511;
  if (isGen && !wasGenActive) {
    // Soft-start when generator sync begins (configurable initial %, default 2% ~2.5 kW)
    const startVal = Math.round((Number(config.controller.genSoftStartPct ?? 2.0)) * 10);
    inverterOutput = Math.min(inverterOutput, Math.max(0, Math.min(1000, startVal)));
    piIntegral = 0;
  }
  wasGenActive = isGen;

  const setpoint = isGen ? (config.controller.genSetpointKw || 0) : (config.controller.gridSetpointKw || 0);
  const setpoint32 = setpoint * 1000;
  const error = setpoint32 - metpowerW;
  piIntegral = Math.max(-10000, Math.min(10000, piIntegral + error));

  let integralHold = Math.trunc((2 * piIntegral) / 10000);
  if (integralHold > 0 && error < 0) integralHold = 0;
  else if (integralHold < 0 && error > 0) integralHold = 0;

  let adoptive = Math.abs(Math.trunc(error / 4000));
  if (isGen && error > 0) adoptive = 0;

  let output = Math.trunc((adoptive * error) / 4000) + integralHold;
  // On generator: slow soft-ramp UP (configurable %/cycle), fast ramp DOWN (-10%/cycle)
  const rampStep = Math.round((Number(config.controller.genSoftRampPct ?? 1.5)) * 10);
  const maxUp = isGen ? Math.max(5, rampStep) : 60;
  output = Math.max(-100, Math.min(maxUp, output));
  if (error < 700 && error > -700) output = 0;
  if (metpowerW === 0) output = 0;

  const ratedKw = config.foxInverter.ratedKw || 125;
  if (!isGen) {
    // Only throttle solar when exporting MORE than gridSetpointKw (metpowerW > setpoint32)
    if (metpowerW <= setpoint32) {
      piIntegral = 0;
      inverterOutput = Math.min(1000, inverterOutput + 100); // release smoothly to 100%
    } else {
      inverterOutput = Math.max(0, Math.min(1000, inverterOutput + output));
    }
  } else {
    inverterOutput = Math.max(0, Math.min(1000, inverterOutput + output));
    const maxCap = Math.trunc((foxPowerRaw * 1000) / (ratedKw * 10));
    if (inverterOutput > maxCap + 50) inverterOutput = maxCap + 50;
  }

  if (meterFailsafe) inverterOutput = (config.controller.failsafePct || 35) * 10;

  liveData.piIntegral = piIntegral;
  liveData.piStepOutput = output;
  liveData.inverterOutputPct = +(inverterOutput / 10).toFixed(1);
}

let pollCycle = 0;
let foxMissCount = 0;
let pvStringsSupported = true;
let pollTarget = 'both'; // 'both' | 'adl' | 'fox'
let lastPollStartedAt = 0;
let lastRxSuccessAt = Date.now();
let reconnectingCom = false;
async function pollLiveHardware() {
  if (!comConnected || reconnectingCom || !serialPort || !serialPort.isOpen) return;
  if (pollingInFlight) {
    if (Date.now() - lastPollStartedAt > 6000) {
      pollingInFlight = false;
    } else {
      return;
    }
  }
  pollStartedAt = Date.now();
  pollingInFlight = true;
  lastPollStartedAt = Date.now();
  pollCycle += 1;
  try {
    const mId = Number(config.adl3000Meter.slaveId || 11);
    const fId = Number(config.foxInverter.slaveId || 1);
    const ct = Number(config.adl3000Meter.ctValue || 60);
    const pt = Number(config.adl3000Meter.ptValue || 1);
    const mRegs = config.adl3000Meter.registers || {};

    let metpowerW = Math.round(liveData.meterPowerKw * 1000);
    let genBit = liveData.genBitRaw;
    let expTotal = liveData.totalExportKwh;
    let impTotal = liveData.totalImportKwh;

    if (pollTarget === 'both' || pollTarget === 'adl') {
      // 1. ADL3000 Meter Power (Reg 362 / 0x16A)
      const pwrPkt = await modbusTxRxRetry(mId, 3, Number(mRegs.meterPower5x ?? 362), 2, 850, 1);
      const rawMeter = (pwrPkt.readUInt16BE(3) << 16) | pwrPkt.readUInt16BE(5);
      const signedMeter = rawMeter > 0x7FFFFFFF ? rawMeter - 0x100000000 : rawMeter;
      metpowerW = signedMeter * ct * pt;

      await sleep(60);
      try {
        const genPkt = await modbusTxRxRetry(mId, 3, Number(mRegs.genBit4x ?? 143), 1, 800, 1);
        genBit = genPkt.readUInt16BE(3);
      } catch {}

      try {
        await sleep(55);
        const uiPkt = await modbusTxRxRetry(mId, 3, 0x0061, 6, 850, 0);
        liveData.acPhases = {
          v1: +(uiPkt.readUInt16BE(3) * pt * 0.1).toFixed(1),
          v2: +(uiPkt.readUInt16BE(5) * pt * 0.1).toFixed(1),
          v3: +(uiPkt.readUInt16BE(7) * pt * 0.1).toFixed(1),
          a1: +(uiPkt.readUInt16BE(9) * ct * 0.01).toFixed(1),
          a2: +(uiPkt.readUInt16BE(11) * ct * 0.01).toFixed(1),
          a3: +(uiPkt.readUInt16BE(13) * ct * 0.01).toFixed(1)
        };
        await sleep(45);
        const pfFrqPkt = await modbusTxRxRetry(mId, 3, 0x0073, 5, 750, 0);
        liveData.acPhases.pf1 = +(Math.abs(pfFrqPkt.readInt16BE(3)) * 0.001).toFixed(2);
        liveData.acPhases.pf2 = +(Math.abs(pfFrqPkt.readInt16BE(5)) * 0.001).toFixed(2);
        liveData.acPhases.pf3 = +(Math.abs(pfFrqPkt.readInt16BE(7)) * 0.001).toFixed(2);
        liveData.powerFactor = +(Math.abs(pfFrqPkt.readInt16BE(9)) * 0.001).toFixed(2);
        const fHz = +(pfFrqPkt.readUInt16BE(11) * 0.01).toFixed(2);
        if (fHz > 35 && fHz < 70) liveData.gridFreqHz = fHz;
      } catch {}

      if (pollCycle === 1 || pollCycle % 5 === 0 || (expTotal === 0 && impTotal === 0)) {
        try {
          await sleep(60);
          const expPkt = await modbusTxRxRetry(mId, 3, Number(mRegs.exportEnergy5x ?? 10), 2, 850, 1);
          expTotal = +(((expPkt.readUInt32BE(3)) * ct * pt) / 100).toFixed(1);
          await sleep(60);
          const impPkt = await modbusTxRxRetry(mId, 3, Number(mRegs.importEnergy5x ?? 20), 2, 850, 1);
          impTotal = +(((impPkt.readUInt32BE(3)) * ct * pt) / 100).toFixed(1);
        } catch {}
      }

      liveData.genBitRaw = genBit;
      liveData.genActive = genBit > 511;
      liveData.meterPowerKw = +(metpowerW / 1000).toFixed(2);
      liveData.meterStatus = 'ADL3000 OK';
      liveData.modbusStatus = 'MODBUS OK';
      liveData.rxInfo = `ADL3000 OK (${liveData.meterPowerKw} kW)`;
    }

    // 2. Fox Inverter (ID 1) - if sleeping at night (>=3 misses), probe once every 10 cycles
    let foxPowerRaw = Math.round(liveData.foxPowerKw * 10);
    let foxDaily = liveData.dailyFoxKwh;
    let foxTotal = liveData.totalFoxKwh;
    let fCode = liveData.foxFaultCode;
    const shouldPollFox = (pollTarget === 'both' || pollTarget === 'fox') &&
      (foxMissCount < 8 || pollTarget === 'fox' || pollCycle % 10 === 0);
    if (shouldPollFox) {
      try {
        if (pollTarget === 'both') await sleep(100);
        const foxRetries = foxMissCount >= 8 ? 0 : 2;
        const foxPwrPkt = await modbusTxRxRetry(fId, 3, 0x9C8E, 1, 1000, foxRetries);
        foxPowerRaw = foxPwrPkt.readUInt16BE(3);
        if (pollCycle === 1 || pollCycle % 5 === 0 || (expTotal === 0 && impTotal === 0)) {
          try {
            await sleep(60);
            const fltPkt = await modbusTxRxRetry(fId, 3, 0xA069, 1, 850, 1);
            fCode = fltPkt.readUInt16BE(3);
            if (fCode > 1000) fCode -= 1000;
          } catch {}
          try {
            await sleep(60);
            const dayPkt = await modbusTxRxRetry(fId, 3, 0xA2B5, 1, 850, 1);
            foxDaily = +(dayPkt.readUInt16BE(3) / 10).toFixed(1);
          } catch {}
          try {
            await sleep(60);
            const totPkt = await modbusTxRxRetry(fId, 3, 0xA2B6, 2, 850, 1);
            foxTotal = +(totPkt.readUInt32BE(3) / 10).toFixed(1);
          } catch {}
        }

        // Poll 2 of the 5 PV string chunks (8 strings) per cycle so Fox UART never overloads, never wipe on miss
        try {
          const readBlock = async (startReg, count) => {
            try {
              await sleep(60);
              const pkt = await modbusTxRxRetry(fId, 3, startReg, count, 750, 0);
              const arr = [];
              for (let k = 0; k < count; k++) arr.push(pkt.readUInt16BE(3 + k * 2));
              return arr;
            } catch {
              return null;
            }
          };
          const c1 = ((pollCycle - 1) * 2) % 5;
          const c2 = (c1 + 1) % 5;
          for (const c of [c1, c2]) {
            const baseReg = 0xA01A + c * 8;
            const chunk = await readBlock(baseReg, 8);
            if (chunk) {
              for (let s = 0; s < 4; s++) {
                const strIdx = c * 4 + s;
                const rawV = chunk[s * 2] ?? 0xFFFF;
                const rawI = chunk[s * 2 + 1] ?? 0xFFFF;
                const v = (rawV !== 0xFFFF && rawV < 15000) ? +(rawV * 0.1).toFixed(1) : 0;
                const a = (rawI !== 0xFFFF && rawI < 10000) ? +(rawI * 0.01).toFixed(2) : 0;
                liveData.pvStrings[strIdx] = {
                  id: strIdx + 1,
                  v,
                  a,
                  kw: +((v * a) / 1000).toFixed(2)
                };
              }
            }
          }
        } catch {}

        foxMissCount = 0;
        meterFailsafe = false;
        const rated = Number(config.foxInverter?.ratedKw || 125);
        if (zeroExportWriteEnabled) {
          if (typeof manualLimitKw === 'number' && !Number.isNaN(manualLimitKw)) {
            inverterOutput = Math.max(0, Math.min(1000, Math.round((manualLimitKw / rated) * 1000)));
          } else {
            runPiController(metpowerW, genBit, foxPowerRaw);
          }
          if (inverterOutput !== liveData._lastWrittenOutput || (inverterOutput < 1000 && pollCycle % 12 === 0)) {
            try {
              await sleep(150);
              const fcUsed = await writeFoxLimit(fId, inverterOutput);
              liveData._lastWrittenOutput = inverterOutput;
              liveData.limitWriteStatus = `ACTIVE ${manualLimitKw ?? 'Auto'} kW (${(inverterOutput / 10).toFixed(1)}% via ${fcUsed})`;
            } catch (we) {
              liveData.limitWriteStatus = `WRITE ERR: ${we.message}`;
              pushLog(`LIMIT WRITE 0x9D6C ERR: ${we.message}`);
            }
          }
        } else {
          liveData._lastWrittenOutput = -1;
          liveData.limitWriteStatus = 'OFF';
        }
        liveData.inverterOutputPct = Math.min(100, +((foxPowerRaw / (rated * 10)) * 100).toFixed(1));

        liveData.foxPowerKw = +(foxPowerRaw / 10).toFixed(2);
        liveData.foxFaultCode = fCode;
        liveData.foxState = fCode > 0 ? 'FOX1(FAULT)' : (liveData.foxPowerKw > 0 ? 'FOX1(PRODUCTION)' : 'FOX1(STANDBY)');
        if (pollTarget === 'fox') {
          liveData.modbusStatus = 'FOX OK';
          liveData.rxInfo = `FOX OK (${liveData.foxPowerKw} kW)`;
        }
      } catch {
        foxMissCount += 1;
        if (pollTarget === 'fox') {
          liveData.rxOk = false;
          liveData.rxInfo = 'FOX NO REPLY';
        }
        if (foxMissCount >= 8) {
          liveData.foxPowerKw = 0;
          liveData.inverterOutputPct = 0;
          liveData.foxState = 'FOX1(NO REPLY)';
          liveData.modbusStatus = pollTarget === 'fox' ? 'FOX NO REPLY' : 'ADL3000 OK (FOX SLEEP)';
        }
      }
    }

    liveData.loadPowerKw = liveData.foxPowerKw === 0
      ? +Math.abs(liveData.meterPowerKw).toFixed(2)
      : Math.max(0, +(liveData.foxPowerKw - liveData.meterPowerKw).toFixed(2));
    updateEnergyBuckets(foxDaily, foxTotal, expTotal, impTotal, liveData.meterPowerKw);
    liveData.lastUpdated = new Date().toISOString();
  } catch (err) {
    meterFailsafe = false;
    liveData.rxOk = false;
    liveData.rxInfo = `NO REPLY (${err.message})`;
    if (liveData.foxPowerKw === 0) liveData.inverterOutputPct = 0;
    liveData.lastUpdated = new Date().toISOString();
  } finally {
    pollingInFlight = false;
  }
}

setInterval(() => {
  if (liveData.mode === 'simulation') {
    const jitter = () => (Math.random() - 0.5) * 0.4;
    const loadKw = Math.max(4, (simGenActive ? 18.0 : 24.0) + jitter());
    const genBit = simGenActive ? 513 : 0;
    const foxRaw = Math.round(((config.foxInverter.ratedKw || 50) * (inverterOutput / 1000)) * 10);
    const foxKw = foxRaw / 10;
    const metpowerW = Math.round((loadKw - foxKw) * 1000);
    runPiController(metpowerW, genBit, foxRaw);
    liveData.genBitRaw = genBit;
    liveData.genActive = genBit > 511;
    liveData.foxPowerKw = +foxKw.toFixed(2);
    liveData.meterPowerKw = +(metpowerW / 1000).toFixed(2);
    liveData.loadPowerKw = +loadKw.toFixed(2);
    liveData.foxState = inverterOutput < 995 ? 'FOX1(THROTTLED)' : 'FOX1(PRODUCTION)';
    liveData.modbusStatus = 'SIMULATION';
    liveData.meterStatus = 'SIM OK';
    liveData.lastUpdated = new Date().toISOString();
    return;
  }
  if (comConnected && lastEsp32PushAt === 0) {
    if (pollingInFlight && typeof pollStartedAt === 'number' && (Date.now() - pollStartedAt > 12000)) {
      pollingInFlight = false;
      pushLog('WATCHDOG: Poll hung >12s — cleared lock');
    }
    if (!IS_CLOUD && !reconnectingCom && (Date.now() - lastRxSuccessAt > 70000) && Number(process.env.SCADA_RESTART_COUNT || 0) < 2) {
      reconnectingCom = true;
      const attempt = Number(process.env.SCADA_RESTART_COUNT || 0) + 1;
      pushLog(`WATCHDOG: No RX for 70s — auto-restarting SCADA (attempt ${attempt}/2)...`);
      saveHistory();
      closeComPort(false).finally(() => process.exit(42));
      return;
    }
    if (!reconnectingCom && (Date.now() - lastRxSuccessAt > 35000)) {
      reconnectingCom = true;
      pollingInFlight = false;
      saveHistory();
      pushLog('WATCHDOG: No RX for 35s — saved state & auto-resetting COM port...');
      closeComPort(false).then(async () => {
        try {
          const portPath = (config.serial.port || '').trim();
          if (!portPath) { reconnectingCom = false; return; }
          const baudRate = Number(config.serial.baudRate || 9600);
          serialPort = new SerialPort({ path: portPath, baudRate, dataBits: 8, stopBits: 1, parity: 'none', autoOpen: false });
          serialPort.on('error', (err) => pushLog(`SERIAL ERR: ${err.message}`));
          await new Promise((resolve, reject) => serialPort.open(err => (err ? reject(err) : resolve())));
          comConnected = true;
          liveData.comConnected = true;
          lastRxSuccessAt = Date.now();
          liveData.modbusStatus = `RECONNECTED (${portPath})`;
          pushLog(`WATCHDOG: Re-opened ${portPath}`);
        } catch (e) {
          pushLog(`WATCHDOG ERR: ${e.message}`);
        } finally {
          reconnectingCom = false;
        }
      });
      return;
    }
    pollLiveHardware();
  } else if (!IS_CLOUD && !reconnectingCom && !manualDisconnect && (Date.now() - lastRxSuccessAt > 15000)) {
    reconnectingCom = true;
    lastRxSuccessAt = Date.now();
    (async () => {
      try {
        const portPath = config.serial.port;
        if (!portPath) { reconnectingCom = false; return; }
        const baudRate = Number(config.serial.baudRate || 9600);
        serialPort = new SerialPort({ path: portPath, baudRate, dataBits: 8, stopBits: 1, parity: 'none', autoOpen: false });
        serialPort.on('error', (err) => pushLog(`SERIAL ERR: ${err.message}`));
        await new Promise((resolve, reject) => serialPort.open(err => (err ? reject(err) : resolve())));
        comConnected = true;
        liveData.comConnected = true;
        liveData.modbusStatus = `AUTO-CONNECTED (${portPath})`;
        pushLog(`WATCHDOG: Auto-connected ${portPath}`);
      } catch (e) {
        pushLog(`AUTO-CONNECT RETRY: ${e.message}`);
      } finally {
        reconnectingCom = false;
      }
    })();
  }
}, 1800);

let manualDisconnect = false;
let pollStartedAt = 0;

async function closeComPort(isManual = true) {
  if (isManual) manualDisconnect = true;
  comConnected = false;
  liveData.comConnected = false;
  liveData.modbusStatus = 'DISCONNECTED (PORT FREE)';
  liveData.meterStatus = 'IDLE';
  liveData.rxInfo = 'PORT FREE';
  if (serialPort) {
    try {
      if (serialPort.isOpen) {
        await Promise.race([
          new Promise(resolve => serialPort.close(() => resolve())),
          sleep(1500)
        ]);
      }
    } catch {}
    serialPort = null;
  }
  pushLog('COM port closed and released.');
}

async function reconnectComPort(portPath, baudRate) {
  if (IS_CLOUD || reconnectingCom) return;
  reconnectingCom = true;
  pollingInFlight = false;
  manualDisconnect = false;
  try {
    await closeComPort(false);
    serialPort = new SerialPort({
      path: portPath,
      baudRate,
      dataBits: 8,
      stopBits: 1,
      parity: 'none',
      autoOpen: false
    });
    serialPort.on('error', (err) => pushLog(`SERIAL ERR: ${err.message}`));
    await Promise.race([
      new Promise((resolve, reject) => serialPort.open(err => (err ? reject(err) : resolve()))),
      sleep(3000).then(() => { throw new Error(`Timeout opening ${portPath}`); })
    ]);
    comConnected = true;
    liveData.comConnected = true;
    lastRxSuccessAt = Date.now();
    liveData.modbusStatus = `CONNECTED (${portPath})`;
    pushLog(`Switched & opened ${portPath} @ ${baudRate} 8N1`);
    pollLiveHardware();
  } catch (err) {
    serialPort = null;
    comConnected = false;
    liveData.comConnected = false;
    liveData.rxOk = false;
    liveData.modbusStatus = `OPEN ERR: ${err.message}`;
    pushLog(`Port switch failed (${portPath}): ${err.message}`);
  } finally {
    reconnectingCom = false;
  }
}

app.get('/api/ports', async (_req, res) => {
  try {
    const list = await SerialPort.list();
    const sorted = [...list].sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
    res.json({ ports: sorted.map(p => ({ path: p.path, name: p.friendlyName || p.path })) });
  } catch (e) {
    res.json({ ports: [] });
  }
});

app.post('/api/com/connect', async (req, res) => {
  manualDisconnect = false;
  const portPath = (req.body?.port || config.serial.port || '').trim();
  if (!portPath) return res.status(400).json({ ok: false, error: 'No COM port selected' });
  const baudRate = Number(req.body?.baudRate || config.serial.baudRate || 9600);
  await closeComPort();
  try {
    serialPort = new SerialPort({
      path: portPath,
      baudRate,
      dataBits: 8,
      stopBits: 1,
      parity: 'none',
      autoOpen: false
    });
    await new Promise((resolve, reject) => serialPort.open(err => (err ? reject(err) : resolve())));
    config.serial.port = portPath;
    config.serial.baudRate = baudRate;
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
    comConnected = true;
    liveData.mode = 'live';
    liveData.comConnected = true;
    lastRxSuccessAt = Date.now();
    liveData.modbusStatus = `CONNECTED (${portPath})`;
    pushLog(`Opened ${portPath} @ ${baudRate} 8N1`);
    pollLiveHardware();
    res.json({ ok: true, port: portPath, baudRate });
  } catch (err) {
    serialPort = null;
    comConnected = false;
    liveData.comConnected = false;
    liveData.modbusStatus = `OPEN ERR: ${err.message}`;
    pushLog(`Open failed: ${err.message}`);
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/com/disconnect', async (_req, res) => {
  await closeComPort();
  res.json({ ok: true });
});

app.post('/api/fox/scan-strings', async (_req, res) => {
  if (!comConnected || !serialPort || !serialPort.isOpen) {
    return res.status(400).json({ error: 'Connect COM port first.' });
  }
  const fId = Number(config.foxInverter?.slaveId || 1);
  const hits = [];
  let waited = 0;
  while (pollingInFlight && waited < 4000) {
    await sleep(50);
    waited += 50;
  }
  pollingInFlight = true;
  try {
    pushLog('=== DIAGNOSTIC + WIDE PV SCAN ===');
    // 1. Verify Fox ID 1 responds at known registers (even if 0)
    let foxAlive = false;
    for (const r of [0x9C8E, 0xA2B5, 0xA069]) {
      try {
        await sleep(60);
        const pkt = await modbusTxRx(fId, 3, r, 1, 850);
        const val = pkt.readUInt16BE(3);
        foxAlive = true;
        pushLog(`CHECK 0x${r.toString(16).toUpperCase()} (${r}) = ${val}`);
      } catch (e) {
        pushLog(`CHECK 0x${r.toString(16).toUpperCase()} (${r}) ERR: ${e.message}`);
      }
    }
    if (!foxAlive) {
      liveData.scanResultText = `Fox Inverter (ID ${fId}) not responding on COM port. Check RS485 wiring / Slave ID.`;
      pushLog(liveData.scanResultText);
      return res.json({ ok: true, hits, scanResultText: liveData.scanResultText });
    }
    // 2. Scan remaining Fox PV/DC candidate ranges with clean 650ms timeout (step 2 for speed)
    for (const fc of [3, 4]) {
      for (let r = 39070; r <= 39108; r += 2) {
        try {
          await sleep(60);
          const pkt = await modbusTxRx(fId, fc, r, 1, 650);
          const val = pkt.readUInt16BE(3);
          if (val !== 0xFFFF && val !== 0) {
            const hex = '0x' + r.toString(16).toUpperCase();
            hits.push({ fc, reg: r, hex, val });
            pushLog(`HIT FC0${fc} ${hex} (${r}) = ${val}`);
          }
        } catch {}
      }
    }
    for (const [start, end] of [[0x9CA2, 0x9D10], [0xA000, 0xA068]]) {
      for (let r = start; r <= end; r += 2) {
        try {
          await sleep(60);
          const pkt = await modbusTxRx(fId, 3, r, 1, 650);
          const val = pkt.readUInt16BE(3);
          if (val !== 0xFFFF && val !== 0) {
            const hex = '0x' + r.toString(16).toUpperCase();
            hits.push({ fc: 3, reg: r, hex, val });
            pushLog(`HIT FC03 ${hex} (${r}) = ${val}`);
          }
        } catch {}
      }
    }
    liveData.scanResultText = hits.length
      ? hits.map(h => `FC0${h.fc} ${h.hex}(${h.reg})=${h.val}`).join(' | ')
      : `Fox ID ${fId} OK at 0x9C8E, but 39070..39108 (FC03/04), 0x9CA2..0x9D10, and 0xA000..0xA068 returned no PV data.`;
    pushLog(`=== SCAN DONE: ${hits.length} hits ===`);
    res.json({ ok: true, hits, scanResultText: liveData.scanResultText });
  } finally {
    pollingInFlight = false;
  }
});

app.post('/api/report/reset', (_req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  history.dayKey = today;
  history.dayStart = (liveData.totalImportKwh > 0 || liveData.totalExportKwh > 0)
    ? { foxTotal: liveData.totalFoxKwh, expTotal: liveData.totalExportKwh, impTotal: liveData.totalImportKwh }
    : null;
  history.monthStart = history.dayStart ? { ...history.dayStart } : null;
  history.yearStart = history.dayStart ? { ...history.dayStart } : null;
  history.hourly24 = history.hourly24.map(h => ({
    ...h, importKwh: 0, exportKwh: 0, pvKwh: 0, loadKwh: 0, avgGridKw: 0, samples: 0
  }));
  history.lastHourSample = null;
  saveHistory();
  res.json({ ok: true });
});

app.get('/api/report', (req, res) => {
  const date = req.query.date || history.dayKey;
  const entry = (history.dailyArchive && history.dailyArchive[date]) || null;
  const dates = Object.keys(history.dailyArchive || {}).sort().reverse();
  res.json({ date, entry, availableDates: dates });
});

// Active Mobile & Web Client Tracker + Admin Audit Log
const activeClients = new Map();
const blockedClients = new Set();
const adminEvents = [];
function logAdminEvent(action, detail, source = 'SCADA') {
  adminEvents.unshift({ ts: new Date().toISOString(), action, detail, source });
  if (adminEvents.length > 100) adminEvents.length = 100;
}

app.get('/admin', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  const validUser = (config.appAuth?.username || 'farhan').trim();
  const validPass = String(config.appAuth?.password || '7877').trim();
  if (String(username || '').trim() === validUser && String(password || '').trim() === validPass) {
    logAdminEvent('APP_LOGIN', `User "${validUser}" logged in`, req.headers['x-client-id'] || 'Mobile');
    return res.json({ ok: true, role: 'admin', plants: db.listPlants() });
  }
  const dbAuth = db.authenticateUser(username, password);
  if (dbAuth) {
    logAdminEvent('APP_LOGIN', `User "${dbAuth.username}" (${dbAuth.role}) logged in`, req.headers['x-client-id'] || 'Mobile');
    return res.json({ ok: true, role: dbAuth.role, plants: dbAuth.plants });
  }
  return res.status(401).json({ ok: false, error: 'Invalid User ID or Password' });
});

app.post('/api/auth/verify-pin', (req, res) => {
  const pin = String(req.body?.pin || '').trim();
  const validPin = String(config.appAuth?.settingsPin || '7877').trim();
  if (pin === validPin) return res.json({ ok: true });
  return res.status(403).json({ ok: false, error: 'Invalid Settings PIN' });
});

app.post('/api/admin/credentials', (req, res) => {
  const b = req.body || {};
  const username = String(b.username || config.appAuth?.username || 'farhan').trim();
  const password = String(b.password || config.appAuth?.password || '7877').trim();
  const settingsPin = String(b.settingsPin || config.appAuth?.settingsPin || '7877').trim();
  if (!username || !password || !settingsPin) {
    return res.status(400).json({ error: 'User ID, Password, and Settings PIN are required' });
  }
  config.appAuth = { username, password, settingsPin };
  try { fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2)); } catch {}
  if (IS_CLOUD) queueCloudCommand('/api/admin/credentials', { username, password, settingsPin });
  logAdminEvent('CREDENTIALS_UPDATED', `Updated App ID "${username}" & Settings PIN`, 'ADMIN');
  res.json({ ok: true, appAuth: config.appAuth });
});

app.get('/api/admin/status', (_req, res) => {
  const now = Date.now();
  const clients = [];
  for (const [id, c] of activeClients.entries()) {
    if (now - c.lastSeenMs <= 60000) {
      clients.push({
        id,
        device: c.device,
        ip: c.ip,
        ua: c.ua,
        lastSeenSec: Math.round((now - c.lastSeenMs) / 1000),
        online: (now - c.lastSeenMs) <= 15000,
        blocked: blockedClients.has(id)
      });
    } else {
      activeClients.delete(id);
    }
  }
  res.json({
    ok: true,
    isCloud: IS_CLOUD,
    onlineCount: clients.filter(c => c.online).length,
    mobileCount: clients.filter(c => c.online && (c.device.includes('Android') || c.device.includes('Mobile'))).length,
    clients,
    adminEvents: adminEvents.slice(0, 40),
    liveData,
    config,
    zeroExportWriteEnabled,
    pollTarget,
    manualLimitKw
  });
});

app.post('/api/admin/toggle-device', (req, res) => {
  const cid = String(req.body?.clientId || '').trim();
  if (!cid) return res.status(400).json({ error: 'clientId required' });
  if (blockedClients.has(cid)) {
    blockedClients.delete(cid);
    logAdminEvent('DEVICE_ENABLED', `Enabled ${cid}`, 'ADMIN');
  } else {
    blockedClients.add(cid);
    logAdminEvent('DEVICE_DISABLED', `Disabled ${cid}`, 'ADMIN');
  }
  res.json({ ok: true, blocked: blockedClients.has(cid) });
});

app.post('/api/admin/delete-device', (req, res) => {
  const cid = String(req.body?.clientId || '').trim();
  if (!cid) return res.status(400).json({ error: 'clientId required' });
  activeClients.delete(cid);
  blockedClients.add(cid);
  logAdminEvent('DEVICE_DELETED', `Deleted & revoked ${cid}`, 'ADMIN');
  res.json({ ok: true });
});

app.get('/api/solar', (req, res) => {
  const cid = String(req.query.clientId || req.headers['x-client-id'] || '').trim();
  if (cid && blockedClients.has(cid)) {
    return res.status(403).json({ error: 'Device disabled by Admin' });
  }
  if (cid) {
    const ua = String(req.headers['user-agent'] || '');
    const dev = String(req.query.device || (ua.includes('Android') ? 'Android Mobile' : 'Web Browser'));
    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
    activeClients.set(cid, { device: dev, ip, ua: ua.slice(0, 80), lastSeenMs: Date.now() });
  }
  const reqDevId = String(req.query.deviceId || '').trim() || 'PLANT_1_ESP32_S3';
  const outData = (reqDevId === 'PLANT_1_ESP32_S3') ? liveData : getOtherPlantData(reqDevId);
  res.json({ data: outData, config, txLog, hourly24: history.hourly24, zeroExportWriteEnabled, pollTarget, manualLimitKw, realtimeMode, plants: db.listPlants() });
});

app.post('/api/control', async (req, res) => {
  const { gridSetpointKw, genSetpointKw, simGen, mode, zeroExportWrite, target, limitKw } = req.body || {};
  if (typeof gridSetpointKw === 'number') { config.controller.gridSetpointKw = gridSetpointKw; liveData.gridSetpointKw = gridSetpointKw; }
  if (typeof genSetpointKw === 'number') { config.controller.genSetpointKw = genSetpointKw; liveData.genSetpointKw = genSetpointKw; }
  if (typeof simGen === 'boolean') simGenActive = simGen;
  if (typeof zeroExportWrite === 'boolean') zeroExportWriteEnabled = zeroExportWrite;
  if (limitKw === null) manualLimitKw = null;
  else if (typeof limitKw === 'number' && !Number.isNaN(limitKw)) {
    const maxRated = Math.max(1, Number(config.foxInverter?.ratedKw || 125));
    manualLimitKw = Math.min(maxRated, Math.max(0, limitKw));
  }
  if (target === 'both' || target === 'adl' || target === 'fox') {
    pollTarget = target;
    foxMissCount = 0;
    lastRxSuccessAt = Date.now();
  }
  if (zeroExportWriteEnabled && manualLimitKw === null && pollTarget === 'fox') {
    pollTarget = 'both';
    pushLog('Zero-Export Auto PI enabled — switched polling to Both (Fox + ADL3000)');
  }
  if (mode === 'simulation' || mode === 'live') liveData.mode = mode;
  logAdminEvent('CONTROL_UPDATE', JSON.stringify(req.body || {}), req.headers['x-client-id'] || 'Client');
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  let writeStatus = null;
  if (comConnected && zeroExportWriteEnabled && typeof manualLimitKw === 'number') {
    const fId = Number(config.foxInverter?.slaveId || 1);
    const rated = Number(config.foxInverter?.ratedKw || 125);
    inverterOutput = Math.max(0, Math.min(1000, Math.round((manualLimitKw / rated) * 1000)));
    try {
      await sleep(150);
      const fcUsed = await writeFoxLimit(fId, inverterOutput);
      await sleep(100);
      const rbPkt = await modbusTxRxRetry(fId, 3, 0x9D6A, 6, 1000, 1);
      const r6 = [];
      for (let i = 0; i < 6; i++) r6.push(rbPkt.readUInt16BE(3 + i * 2));
      const rbVal = r6[2]; // 0x9D6C
      writeStatus = `OK ${fcUsed} (Sent=${inverterOutput}, 6A-6F=${r6.join(',')})`;
      liveData.limitWriteStatus = `ACTIVE ${manualLimitKw} kW (${fcUsed}) | 9D6A..6F: ${r6.join(', ')}`;
      pushLog(`IMMEDIATE LIMIT WRITE (${fcUsed}): ${manualLimitKw} kW -> 0x9D6C Sent=${inverterOutput}, 9D6A..6F=[${r6.join(',')}]`);
    } catch (e) {
      writeStatus = `ERR: ${e.message}`;
      liveData.limitWriteStatus = `WRITE ERR: ${e.message}`;
      pushLog(`IMMEDIATE LIMIT WRITE ERR: ${e.message}`);
    }
  }
  if (IS_CLOUD) {
    pendingCloudCommands.push({ path: '/api/control', body: req.body || {} });
  }
  res.json({ ok: true, writeStatus, data: liveData });
});

app.post('/api/config', (req, res) => {
  const { port, baudRate, foxSlaveId, meterSlaveId, ctValue, ptValue, ratedKw, company, phone, priorMonthPvKwh, priorYearPvKwh, gridSetpointKw, genSetpointKw, genSoftRampPct, genSoftStartPct } = req.body || {};
  const prevPort = config.serial.port;
  const prevBaud = Number(config.serial.baudRate || 9600);
  if (typeof company === 'string') { config.branding = config.branding || {}; config.branding.company = company; }
  if (typeof phone === 'string') { config.branding = config.branding || {}; config.branding.phone = phone; }
  if (typeof port === 'string' && port.trim()) config.serial.port = port.trim();
  if (baudRate) config.serial.baudRate = Number(baudRate);
  if (foxSlaveId) config.foxInverter.slaveId = Number(foxSlaveId);
  if (ratedKw) { config.foxInverter.ratedKw = Number(ratedKw); liveData.ratedKw = Number(ratedKw); }
  if (meterSlaveId) config.adl3000Meter.slaveId = Number(meterSlaveId);
  if (ctValue) { config.adl3000Meter.ctValue = Number(ctValue); liveData.ctValue = Number(ctValue); }
  if (ptValue) { config.adl3000Meter.ptValue = Number(ptValue); liveData.ptValue = Number(ptValue); }
  if (typeof gridSetpointKw === 'number' && !Number.isNaN(gridSetpointKw)) { config.controller.gridSetpointKw = gridSetpointKw; liveData.gridSetpointKw = gridSetpointKw; }
  if (typeof genSetpointKw === 'number' && !Number.isNaN(genSetpointKw)) { config.controller.genSetpointKw = genSetpointKw; liveData.genSetpointKw = genSetpointKw; }
  if (typeof genSoftRampPct === 'number' && !Number.isNaN(genSoftRampPct)) { config.controller.genSoftRampPct = genSoftRampPct; }
  if (typeof genSoftStartPct === 'number' && !Number.isNaN(genSoftStartPct)) { config.controller.genSoftStartPct = genSoftStartPct; }
  if (typeof priorMonthPvKwh === 'number' && priorMonthPvKwh >= 0) {
    history.monthManualBase = priorMonthPvKwh;
    history.monthFoxAtSet = liveData.totalFoxKwh || 0;
    history.monthStart = history.monthStart || { foxTotal: liveData.totalFoxKwh, expTotal: liveData.totalExportKwh, impTotal: liveData.totalImportKwh };
    history.monthStart.foxTotal = Math.max(0, +(liveData.totalFoxKwh - priorMonthPvKwh).toFixed(1));
    liveData.monthFoxKwh = Math.max(liveData.dailyFoxKwh, priorMonthPvKwh);
    saveHistory();
  }
  if (typeof priorYearPvKwh === 'number' && priorYearPvKwh >= 0) {
    history.yearManualBase = priorYearPvKwh;
    history.yearFoxAtSet = liveData.totalFoxKwh || 0;
    history.yearStart = history.yearStart || { foxTotal: liveData.totalFoxKwh, expTotal: liveData.totalExportKwh, impTotal: liveData.totalImportKwh };
    history.yearStart.foxTotal = Math.max(0, +(liveData.totalFoxKwh - priorYearPvKwh).toFixed(1));
    liveData.yearFoxKwh = Math.max(liveData.monthFoxKwh, priorYearPvKwh);
    saveHistory();
  }
  if (IS_CLOUD) {
    pendingCloudCommands.push({ path: '/api/config', body: req.body || {} });
  }
  logAdminEvent('CONFIG_UPDATE', `Port=${config.serial.port} Export=${config.controller.gridSetpointKw}kW Gen=${config.controller.genSetpointKw}kW`, req.headers['x-client-id'] || 'Client');
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  res.json({ ok: true, config, data: liveData });
  const portChanged = config.serial.port !== prevPort;
  const baudChanged = Number(config.serial.baudRate || 9600) !== prevBaud;
  if (!IS_CLOUD && (portChanged || baudChanged) && (comConnected || !manualDisconnect)) {
    setImmediate(() => reconnectComPort(config.serial.port, Number(config.serial.baudRate || 9600)));
  }
});

// Cloud Relay endpoints (for Render online hosting + mobile APK access from anywhere)
const IS_CLOUD = !!(process.env.CLOUD_RELAY || process.env.RENDER);
let pendingCloudCommands = [];
let lastEsp32PushAt = 0;
let esp32NoRxSince = 0;

function resetLiveInstantValues() {
  liveData.foxPowerKw = 0;
  liveData.meterPowerKw = 0;
  liveData.loadPowerKw = 0;
  liveData.inverterOutputPct = 0;
  liveData.foxState = 'FOX1(NO REPLY)';
  liveData.acPhases = { v1: 0, v2: 0, v3: 0, a1: 0, a2: 0, a3: 0, pf1: 1, pf2: 1, pf3: 1 };
}

app.post('/api/esp32/push', (req, res) => {
  const b = req.body || {};
  const devId = String(b.deviceId || 'PLANT_1_ESP32_S3').trim();
  const now = Date.now();
  if (devId !== 'PLANT_1_ESP32_S3') {
    const pd = getOtherPlantData(devId);
    pd.comConnected = true;
    pd.mode = 'live';
    pd.rxOk = !!b.rxOk;
    if (typeof b.txCount === 'number') pd.txCount = b.txCount;
    if (typeof b.rxCount === 'number') pd.rxCount = b.rxCount;
    if (typeof b.genBitRaw === 'number') pd.genBitRaw = b.genBitRaw;
    if (typeof b.genActive === 'boolean') pd.genActive = b.genActive;
    if (b.rxOk) {
      if (typeof b.meterPowerKw === 'number') pd.meterPowerKw = +b.meterPowerKw.toFixed(2);
      if (typeof b.foxPowerKw === 'number') pd.foxPowerKw = +b.foxPowerKw.toFixed(2);
      if (typeof b.foxFaultCode === 'number') pd.foxFaultCode = b.foxFaultCode;
      if (typeof b.inverterOutputPct === 'number') pd.inverterOutputPct = +b.inverterOutputPct.toFixed(1);
      if (typeof b.gridFreqHz === 'number') pd.gridFreqHz = +b.gridFreqHz.toFixed(2);
      if (typeof b.powerFactor === 'number') pd.powerFactor = +b.powerFactor.toFixed(2);
      if (b.acPhases && typeof b.acPhases === 'object') pd.acPhases = b.acPhases;
      if (Array.isArray(b.pvStrings)) pd.pvStrings = b.pvStrings;
      if (typeof b.dailyFoxKwh === 'number') pd.dailyFoxKwh = +b.dailyFoxKwh.toFixed(1);
      if (typeof b.totalFoxKwh === 'number') pd.totalFoxKwh = +b.totalFoxKwh.toFixed(1);
      pd.loadPowerKw = pd.foxPowerKw === 0 ? +Math.abs(pd.meterPowerKw).toFixed(2) : Math.max(0, +(pd.foxPowerKw - pd.meterPowerKw).toFixed(2));
      pd.foxState = pd.foxFaultCode > 0 ? 'INVERTER(FAULT)' : (pd.foxPowerKw > 0 ? 'INVERTER(PRODUCTION)' : 'INVERTER(STANDBY)');
      pd.modbusStatus = `DATA OK (${devId})`;
      pd.rxInfo = `DATA LIVE (${pd.foxPowerKw} kW)`;
    } else {
      pd.modbusStatus = `DATA NO RS485 (${devId})`;
      pd.rxInfo = 'DATA NO REPLY';
    }
    pd.lastUpdated = new Date().toISOString();
    return res.json({
      ok: true,
      zeroExportWriteEnabled,
      pollTarget,
      manualLimitKw,
      realtimeMode,
      gridSetpointKw: config.controller?.gridSetpointKw ?? 0,
      genSetpointKw: config.controller?.genSetpointKw ?? 50,
      genSoftStartPct: config.controller?.genSoftStartPct ?? 2.0,
      genSoftRampPct: config.controller?.genSoftRampPct ?? 1.5,
      otaUrl: '',
      otaVersion: ''
    });
  }
  lastEsp32PushAt = now;
  lastRxSuccessAt = now;
  comConnected = true;
  liveData.comConnected = true;
  liveData.mode = 'live';
  liveData.rxOk = !!b.rxOk;
  if (typeof b.txCount === 'number') liveData.txCount = b.txCount;
  if (typeof b.rxCount === 'number') liveData.rxCount = b.rxCount;
  if (typeof b.genBitRaw === 'number') liveData.genBitRaw = b.genBitRaw;
  if (typeof b.genActive === 'boolean') liveData.genActive = b.genActive;

  if (b.rxOk) {
    esp32NoRxSince = 0;
    const smoothVal = (prev, next) => {
      if (realtimeMode || liveData.genActive || prev === 0 || Math.abs(next - prev) >= 3.0) return next;
      if (Math.abs(next - prev) < 0.35) return prev;
      return +(prev * 0.85 + next * 0.15).toFixed(2);
    };
    if (typeof b.meterPowerKw === 'number') liveData.meterPowerKw = smoothVal(liveData.meterPowerKw, +b.meterPowerKw.toFixed(2));
    if (typeof b.foxPowerKw === 'number') liveData.foxPowerKw = smoothVal(liveData.foxPowerKw, +b.foxPowerKw.toFixed(2));
    if (typeof b.foxFaultCode === 'number') liveData.foxFaultCode = b.foxFaultCode;
    if (typeof b.inverterOutputPct === 'number') liveData.inverterOutputPct = +b.inverterOutputPct.toFixed(1);
    if (typeof b.gridFreqHz === 'number') liveData.gridFreqHz = +b.gridFreqHz.toFixed(2);
    if (typeof b.powerFactor === 'number') {
      const pfNext = +b.powerFactor.toFixed(2);
      liveData.powerFactor = liveData.genActive || !liveData.powerFactor ? pfNext : +((liveData.powerFactor * 0.75) + (pfNext * 0.25)).toFixed(2);
    }
    if (typeof b.piIntegral === 'number') liveData.piIntegral = b.piIntegral;
    if (b.acPhases && typeof b.acPhases === 'object') liveData.acPhases = b.acPhases;
    if (Array.isArray(b.pvStrings)) liveData.pvStrings = b.pvStrings;
    liveData.loadPowerKw = liveData.foxPowerKw === 0
      ? +Math.abs(liveData.meterPowerKw).toFixed(2)
      : Math.max(0, +(liveData.foxPowerKw - liveData.meterPowerKw).toFixed(2));
    liveData.foxState = liveData.foxFaultCode > 0 ? 'FOX1(FAULT)' : (liveData.foxPowerKw > 0 ? 'FOX1(PRODUCTION)' : 'FOX1(STANDBY)');
    liveData.modbusStatus = `DATA OK (${b.deviceId || 'WIFI'})`;
    liveData.rxInfo = `DATA LIVE (${liveData.foxPowerKw} kW)`;
    updateEnergyBuckets(
      Number(b.dailyFoxKwh ?? liveData.dailyFoxKwh),
      Number(b.totalFoxKwh ?? liveData.totalFoxKwh),
      Number(b.totalExportKwh ?? liveData.totalExportKwh),
      Number(b.totalImportKwh ?? liveData.totalImportKwh),
      liveData.meterPowerKw
    );
  } else {
    if (!esp32NoRxSince) esp32NoRxSince = now;
    liveData.modbusStatus = 'DATA NO RS485 RX';
    liveData.rxInfo = 'DATA NO REPLY';
    if (now - esp32NoRxSince >= 20000) {
      resetLiveInstantValues();
    }
  }
  liveData.lastUpdated = new Date().toISOString();
  const ota = db.getOtaRelease();
  const baseUrl = IS_CLOUD ? `https://${req.get('host')}` : `${req.protocol}://${req.get('host')}`;
  const shouldSendOta = ota && ota.file_path && fs.existsSync(ota.file_path) && !otaServedDevices.has(devId) && !otaServedDevices.has('PLANT_1_ESP32_S3');
  res.json({
    ok: true,
    zeroExportWriteEnabled,
    pollTarget,
    manualLimitKw,
    realtimeMode,
    gridSetpointKw: config.controller?.gridSetpointKw ?? 0,
    genSetpointKw: config.controller?.genSetpointKw ?? 50,
    genSoftStartPct: config.controller?.genSoftStartPct ?? 2.0,
    genSoftRampPct: config.controller?.genSoftRampPct ?? 1.5,
    otaUrl: shouldSendOta ? `${baseUrl}/api/ota/firmware.bin` : '',
    otaVersion: shouldSendOta ? (ota?.version || '') : ''
  });
});

app.post('/api/esp32/realtime', (req, res) => {
  const b = req.body || {};
  realtimeMode = typeof b.enabled === 'boolean' ? b.enabled : !realtimeMode;
  if (IS_CLOUD) pendingCloudCommands.push({ path: '/api/esp32/realtime', body: { enabled: realtimeMode } });
  logAdminEvent('REALTIME_TOGGLE', `Real-Time Mode ${realtimeMode ? 'ON (1s)' : 'OFF (4.5s)'}`, req.headers['x-client-id'] || 'UI');
  res.json({ ok: true, realtimeMode });
});

app.get('/api/reports/monthly', (req, res) => {
  const today = localDateKey();
  const monthStart = today.slice(0, 8) + '01';
  const from = String(req.query.from || monthStart);
  const to = String(req.query.to || today);
  const deviceId = String(req.query.deviceId || 'PLANT_1_ESP32_S3');
  res.json({ ok: true, from, to, deviceId, ...db.getMonthlyReport(deviceId, from, to) });
});

app.get('/api/admin/plants', (_req, res) => {
  res.json({ ok: true, plants: db.listPlants() });
});

app.post('/api/admin/plants', (req, res) => {
  const p = req.body || {};
  if (!p.device_id || !p.username || !p.password) {
    return res.status(400).json({ error: 'device_id, username, and password are required' });
  }
  db.upsertPlant(p);
  if (IS_CLOUD) pendingCloudCommands.push({ path: '/api/admin/plants', body: p });
  logAdminEvent('PLANT_SAVED', `${p.plant_name || p.device_id} (${p.device_id}) / User: ${p.username}`, 'ADMIN');
  res.json({ ok: true, plants: db.listPlants() });
});

app.delete('/api/admin/plants/:deviceId', (req, res) => {
  const ok = db.deletePlant(req.params.deviceId);
  if (!ok) return res.status(400).json({ error: 'Cannot delete primary plant' });
  logAdminEvent('PLANT_DELETED', req.params.deviceId, 'ADMIN');
  res.json({ ok: true, plants: db.listPlants() });
});

const otaServedDevices = new Set();

app.post('/api/ota/upload', express.raw({ type: '*/*', limit: '4mb' }), (req, res) => {
  const otaDir = path.join(__dirname, 'ota');
  fs.mkdirSync(otaDir, { recursive: true });
  const binPath = path.join(otaDir, 'firmware.bin');
  if (!req.body || !Buffer.isBuffer(req.body) || req.body.length < 1000) {
    return res.status(400).json({ error: 'Invalid .bin firmware file' });
  }
  fs.writeFileSync(binPath, req.body);
  const ver = String(req.query.version || ('ota-' + Date.now())).trim();
  db.setOtaRelease(ver, binPath);
  otaServedDevices.clear();
  logAdminEvent('OTA_UPLOAD', `Uploaded firmware.bin (${req.body.length} bytes), version=${ver}`, 'ADMIN');
  res.json({ ok: true, version: ver, bytes: req.body.length });
});

app.get('/api/ota/firmware.bin', (req, res) => {
  const binPath = path.join(__dirname, 'ota', 'firmware.bin');
  if (!fs.existsSync(binPath)) return res.status(404).send('No OTA firmware uploaded');
  otaServedDevices.add('PLANT_1_ESP32_S3');
  try { db.db.exec('DELETE FROM ota_releases'); } catch {}
  logAdminEvent('OTA_DOWNLOADED', 'ESP32-S3 downloaded firmware.bin for wireless flash (one-shot cleared)', 'ESP32');
  res.sendFile(binPath);
});

app.post('/api/esp32/sync-offline', (req, res) => {
  const items = Array.isArray(req.body) ? req.body : [];
  for (const b of items) {
    if (b && typeof b === 'object') {
      updateEnergyBuckets(
        Number(b.dailyFoxKwh ?? liveData.dailyFoxKwh),
        Number(b.totalFoxKwh ?? liveData.totalFoxKwh),
        Number(b.totalExportKwh ?? liveData.totalExportKwh),
        Number(b.totalImportKwh ?? liveData.totalImportKwh),
        Number(b.meterPowerKw ?? liveData.meterPowerKw)
      );
    }
  }
  if (items.length > 0) pushLog(`Data synced ${items.length} offline records.`);
  res.json({ ok: true, synced: items.length });
});

setInterval(() => {
  const now = Date.now();
  if (lastEsp32PushAt > 0 && (now - lastEsp32PushAt > 30000)) {
    if (!esp32NoRxSince) esp32NoRxSince = lastEsp32PushAt;
    liveData.rxOk = false;
    liveData.comConnected = false;
    liveData.modbusStatus = 'DATA OFFLINE (>30s)';
    liveData.rxInfo = 'DATA TIMEOUT';
    if (now - esp32NoRxSince >= 45000) {
      resetLiveInstantValues();
    }
  }
}, 2000);

app.post('/api/cloud/push', (req, res) => {
  const b = req.body || {};
  const hasDirectEsp = lastEsp32PushAt > 0 && (Date.now() - lastEsp32PushAt < 15000);
  if (b.data && (!hasDirectEsp || b.data.rxOk)) {
    if (!hasDirectEsp) Object.assign(liveData, b.data);
  }
  if (b.config && !hasDirectEsp) Object.assign(config, b.config);
  if (Array.isArray(b.hourly24) && !hasDirectEsp) history.hourly24 = b.hourly24;
  if (Array.isArray(b.txLog) && !hasDirectEsp) txLog = b.txLog.slice(0, 60);
  if (typeof b.zeroExportWriteEnabled === 'boolean' && !hasDirectEsp) zeroExportWriteEnabled = b.zeroExportWriteEnabled;
  if (typeof b.realtimeMode === 'boolean' && !hasDirectEsp) realtimeMode = b.realtimeMode;
  if (b.pollTarget && !hasDirectEsp) pollTarget = b.pollTarget;
  if (b.manualLimitKw !== undefined && !hasDirectEsp) manualLimitKw = b.manualLimitKw;
  if (Array.isArray(b.blockedClients)) {
    blockedClients.clear();
    for (const id of b.blockedClients) blockedClients.add(id);
  }
  if (b.otherPlants && typeof b.otherPlants === 'object') {
    for (const [id, pdata] of Object.entries(b.otherPlants)) {
      if (id && pdata && typeof pdata === 'object') {
        Object.assign(getOtherPlantData(id), pdata);
      }
    }
  }
  if (Array.isArray(b.plants)) {
    for (const p of b.plants) {
      if (p && p.device_id && p.username && p.password) {
        try { db.upsertPlant(p); } catch {}
      }
    }
  }
  const now = Date.now();
  const clients = [];
  for (const [id, c] of activeClients.entries()) {
    if (now - c.lastSeenMs <= 60000) {
      clients.push({
        id,
        device: c.device,
        ip: c.ip,
        ua: c.ua,
        lastSeenSec: Math.round((now - c.lastSeenMs) / 1000)
      });
    } else {
      activeClients.delete(id);
    }
  }
  const cmds = pendingCloudCommands.splice(0);
  res.json({ ok: true, commands: cmds, clients, data: hasDirectEsp ? liveData : null });
});

// Browser heartbeat auto-exit: only on local desktop (not on cloud Render)
let lastHeartbeat = Date.now();
let sawClient = false;
app.post('/api/heartbeat', (_req, res) => {
  if (!IS_CLOUD) {
    sawClient = true;
    lastHeartbeat = Date.now();
  }
  res.json({ ok: true });
});

setInterval(() => {
  // Keep local 4200 server running 24/7 for ESP32-S3 Wi-Fi telemetry
}, 10000);

let serverListening = false;
// If local PC has cloudRelayUrl configured, sync live telemetry & pull mobile commands every 2.5s
if (!IS_CLOUD) {
  setInterval(async () => {
    const url = (config.cloudRelayUrl || '').trim().replace(/\/+$/, '');
    if (!url || !serverListening) return;
    try {
      const r = await fetch(`${url}/api/cloud/push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ data: liveData, otherPlants: Object.fromEntries(otherPlantLive), config, hourly24: history.hourly24, txLog: txLog.slice(0, 10), zeroExportWriteEnabled, realtimeMode, pollTarget, manualLimitKw, blockedClients: Array.from(blockedClients), plants: db.listPlants() })
      });
      const out = await r.json().catch(() => null);
      if (out && out.data && (lastEsp32PushAt === 0 || (Date.now() - lastEsp32PushAt > 12000))) {
        Object.assign(liveData, out.data);
      }
      if (out && Array.isArray(out.clients)) {
        const now = Date.now();
        for (const c of out.clients) {
          if (c && c.id) {
            const seenMs = now - ((Number(c.lastSeenSec) || 0) * 1000);
            const existing = activeClients.get(c.id);
            if (!existing || seenMs > existing.lastSeenMs) {
              activeClients.set(c.id, { device: c.device || 'Android Mobile', ip: c.ip || '', ua: c.ua || '', lastSeenMs: seenMs });
            }
          }
        }
      }
      if (out && Array.isArray(out.commands)) {
        for (const cmd of out.commands) {
          await fetch(`http://127.0.0.1:${PORT}${cmd.path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(cmd.body || {})
          }).catch(() => {});
        }
      }
    } catch {}
  }, 2500);
}

let shuttingDown = false;
async function shutdownServer(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Shutting down (${sig})...`);
  saveHistory();
  await closeComPort();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 800).unref();
}

app.post('/api/shutdown', (_req, res) => {
  res.json({ ok: true });
  setTimeout(() => shutdownServer('UI_STOP'), 100);
});

process.on('SIGINT', () => shutdownServer('SIGINT'));
process.on('SIGTERM', () => shutdownServer('SIGTERM'));
process.on('SIGHUP', () => shutdownServer('SIGHUP'));
process.on('uncaughtException', (err) => console.error('UNCAUGHT_EXCEPTION:', err?.message || err));
process.on('unhandledRejection', (err) => console.error('UNHANDLED_REJECTION:', err?.message || err));

const PORT = process.env.PORT || 4200;
const server = app.listen(PORT, async () => {
  serverListening = true;
  console.log(`Farhan VIP Solar SCADA running at http://localhost:${PORT}`);
  if (!IS_CLOUD && SerialPort) {
    let portPath = (config.serial?.port || '').trim();
    const baudRate = Number(config.serial?.baudRate || 9600);
    try {
      const list = await SerialPort.list();
      if (portPath && !list.some(p => p.path.toUpperCase() === portPath.toUpperCase())) {
        pushLog(`Saved port ${portPath} not found on this PC.`);
        portPath = '';
      }
      if (!portPath && list.length > 0) {
        portPath = list[0].path;
      }
    } catch {}
    if (!portPath) {
      pushLog('No COM port auto-connected. Select COM port in Settings.');
      return;
    }
    serialPort = new SerialPort({ path: portPath, baudRate, dataBits: 8, stopBits: 1, parity: 'none', autoOpen: false });
    serialPort.on('error', (err) => pushLog(`SERIAL ERR: ${err.message}`));
    serialPort.open((err) => {
      if (!err) {
        comConnected = true;
        liveData.comConnected = true;
        lastRxSuccessAt = Date.now();
        liveData.modbusStatus = `AUTO-CONNECTED (${portPath})`;
        pushLog(`Auto-connected ${portPath} @ ${baudRate} baud on startup.`);
      } else {
        pushLog(`Startup COM open retry pending: ${err.message}`);
      }
    });
  }
});

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} already in use; exiting duplicate instance.`);
    process.exit(1);
  }
  console.error('SERVER_ERROR:', err?.message || err);
});
