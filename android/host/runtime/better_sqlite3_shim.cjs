'use strict';

// Мини-совместимый драйвер "better-sqlite3" поверх встроенного node:sqlite.
// Нужен только для Android-сборки сервера (в APK нет нативного аддона
// better-sqlite3): esbuild подменяет import 'better-sqlite3' на этот файл.
// Поддерживает тот API, который использует improved/src:
//   new Database(path), db.prepare().run/get/all/iterate, db.exec, db.pragma,
//   db.transaction(fn), db.close().
// Поведение сверяется с better-sqlite3 полным набором improved/scripts/check.sh.

const { DatabaseSync } = require('node:sqlite');

function normalizeValue(value) {
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

function normalizeParams(params) {
  if (params.length === 1 && params[0] && typeof params[0] === 'object' && !Array.isArray(params[0])
      && !ArrayBuffer.isView(params[0])) {
    const src = params[0];
    const out = {};
    for (const key of Object.keys(src)) out[key] = normalizeValue(src[key]);
    return [out];
  }
  return params.map(normalizeValue);
}

class Statement {
  constructor(stmt) {
    this._stmt = stmt;
  }

  run(...params) {
    return this._stmt.run(...normalizeParams(params));
  }

  get(...params) {
    return this._stmt.get(...normalizeParams(params));
  }

  all(...params) {
    return this._stmt.all(...normalizeParams(params));
  }

  iterate(...params) {
    return this._stmt.iterate(...normalizeParams(params));
  }

  pluck() {
    return this;
  }

  raw() {
    return this;
  }
}

class Database {
  constructor(filename, options) {
    this.name = filename;
    this.open = true;
    this._db = new DatabaseSync(filename, options || {});
    this._txDepth = 0;
  }

  prepare(sql) {
    return new Statement(this._db.prepare(sql));
  }

  exec(sql) {
    return this._db.exec(sql);
  }

  pragma(source, options) {
    const text = String(source).trim();
    // Установка/команда (journal_mode = WAL, synchronous = NORMAL,
    // user_version = 6, wal_checkpoint(TRUNCATE)) — без возврата строк.
    if (text.includes('=') || text.includes('(')) {
      this._db.exec(`PRAGMA ${text}`);
      return undefined;
    }
    const rows = this._db.prepare(`PRAGMA ${text}`).all();
    if (options && options.simple) {
      if (!rows.length) return undefined;
      const first = rows[0];
      const key = Object.keys(first)[0];
      return first[key];
    }
    return rows;
  }

  transaction(fn) {
    const db = this;
    const invoke = function (...args) {
      const nested = db._txDepth > 0;
      const savepoint = `lq_sp_${db._txDepth}`;
      db._db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN');
      db._txDepth += 1;
      try {
        const result = fn.apply(this, args);
        db._txDepth -= 1;
        db._db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
        return result;
      } catch (err) {
        db._txDepth -= 1;
        try {
          db._db.exec(nested ? `ROLLBACK TO ${savepoint}` : 'ROLLBACK');
          if (nested) db._db.exec(`RELEASE ${savepoint}`);
        } catch (_) {
          /* соединение уже закрыто или транзакции нет */
        }
        throw err;
      }
    };
    return invoke;
  }

  close() {
    this.open = false;
    return this._db.close();
  }
}

module.exports = Database;
module.exports.default = Database;
