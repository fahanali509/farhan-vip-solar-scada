const path = require('path');
const fs = require('fs');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = path.join(__dirname, 'scada.sqlite');
const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS plants (
    device_id TEXT PRIMARY KEY,
    plant_name TEXT NOT NULL,
    client_name TEXT NOT NULL,
    username TEXT NOT NULL,
    password TEXT NOT NULL,
    settings_pin TEXT NOT NULL DEFAULT '7877',
    rated_kw REAL NOT NULL DEFAULT 125,
    ct_value REAL NOT NULL DEFAULT 60,
    pt_value REAL NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS daily_energy (
    device_id TEXT NOT NULL,
    date TEXT NOT NULL,
    pv_kwh REAL NOT NULL DEFAULT 0,
    import_kwh REAL NOT NULL DEFAULT 0,
    export_kwh REAL NOT NULL DEFAULT 0,
    load_kwh REAL NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (device_id, date)
  );
  CREATE TABLE IF NOT EXISTS ota_releases (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    version TEXT NOT NULL DEFAULT '',
    file_path TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT ''
  );
`);

function ensureDefaultPlant(cfg) {
  const row = db.prepare('SELECT device_id FROM plants WHERE device_id = ?').get('PLANT_1_ESP32_S3');
  if (!row) {
    db.prepare(`
      INSERT INTO plants (device_id, plant_name, client_name, username, password, settings_pin, rated_kw, ct_value, pt_value, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'PLANT_1_ESP32_S3',
      cfg?.branding?.company || 'FARHAN ELECTRONICS',
      'Farhan',
      cfg?.appAuth?.username || 'farhan',
      cfg?.appAuth?.password || '7877',
      cfg?.appAuth?.settingsPin || '7877',
      Number(cfg?.foxInverter?.ratedKw || 125),
      Number(cfg?.adl3000Meter?.ctValue || 60),
      Number(cfg?.adl3000Meter?.ptValue || 1),
      new Date().toISOString()
    );
  }
}

function listPlants() {
  return db.prepare('SELECT * FROM plants ORDER BY created_at ASC').all();
}

function upsertPlant(p) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO plants (device_id, plant_name, client_name, username, password, settings_pin, rated_kw, ct_value, pt_value, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id) DO UPDATE SET
      plant_name = excluded.plant_name,
      client_name = excluded.client_name,
      username = excluded.username,
      password = excluded.password,
      settings_pin = excluded.settings_pin,
      rated_kw = excluded.rated_kw,
      ct_value = excluded.ct_value,
      pt_value = excluded.pt_value
  `).run(
    String(p.device_id).trim(),
    String(p.plant_name || p.device_id).trim(),
    String(p.client_name || 'Client').trim(),
    String(p.username).trim(),
    String(p.password).trim(),
    String(p.settings_pin || '7877').trim(),
    Number(p.rated_kw || 125),
    Number(p.ct_value || 60),
    Number(p.pt_value || 1),
    now
  );
}

function deletePlant(deviceId) {
  if (deviceId === 'PLANT_1_ESP32_S3') return false;
  db.prepare('DELETE FROM plants WHERE device_id = ?').run(deviceId);
  return true;
}

function authenticateUser(username, password) {
  const u = String(username || '').trim();
  const p = String(password || '').trim();
  if (!u || !p) return null;
  if (u.toLowerCase() === 'admin' && p === '7877') {
    return { role: 'admin', username: 'admin', plants: listPlants() };
  }
  const rows = db.prepare('SELECT * FROM plants WHERE LOWER(username) = LOWER(?) AND password = ?').all(u, p);
  if (rows.length > 0) {
    return { role: 'client', username: rows[0].username, clientName: rows[0].client_name, plants: rows };
  }
  return null;
}

function upsertDailyEnergy(deviceId, date, pvKwh, importKwh, exportKwh, loadKwh) {
  if (!date) return;
  db.prepare(`
    INSERT INTO daily_energy (device_id, date, pv_kwh, import_kwh, export_kwh, load_kwh, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(device_id, date) DO UPDATE SET
      pv_kwh = excluded.pv_kwh,
      import_kwh = excluded.import_kwh,
      export_kwh = excluded.export_kwh,
      load_kwh = excluded.load_kwh,
      updated_at = excluded.updated_at
  `).run(
    deviceId || 'PLANT_1_ESP32_S3',
    date,
    Number(pvKwh || 0),
    Number(importKwh || 0),
    Number(exportKwh || 0),
    Number(loadKwh || 0),
    new Date().toISOString()
  );
}

function getMonthlyReport(deviceId, fromDate, toDate) {
  const rows = db.prepare(`
    SELECT date, pv_kwh, import_kwh, export_kwh, load_kwh, updated_at
    FROM daily_energy
    WHERE device_id = ? AND date >= ? AND date <= ?
    ORDER BY date ASC
  `).all(deviceId || 'PLANT_1_ESP32_S3', fromDate, toDate);
  const totals = rows.reduce((acc, r) => {
    acc.pvKwh = +(acc.pvKwh + Number(r.pv_kwh || 0)).toFixed(2);
    acc.importKwh = +(acc.importKwh + Number(r.import_kwh || 0)).toFixed(2);
    acc.exportKwh = +(acc.exportKwh + Number(r.export_kwh || 0)).toFixed(2);
    acc.loadKwh = +(acc.loadKwh + Number(r.load_kwh || 0)).toFixed(2);
    return acc;
  }, { pvKwh: 0, importKwh: 0, exportKwh: 0, loadKwh: 0 });
  return { rows, totals };
}

function setOtaRelease(version, filePath) {
  db.prepare(`
    INSERT INTO ota_releases (id, version, file_path, updated_at)
    VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET version = excluded.version, file_path = excluded.file_path, updated_at = excluded.updated_at
  `).run(version, filePath, new Date().toISOString());
}

function getOtaRelease() {
  return db.prepare('SELECT version, file_path, updated_at FROM ota_releases WHERE id = 1').get() || null;
}

module.exports = {
  db,
  ensureDefaultPlant,
  listPlants,
  upsertPlant,
  deletePlant,
  authenticateUser,
  upsertDailyEnergy,
  getMonthlyReport,
  setOtaRelease,
  getOtaRelease
};
