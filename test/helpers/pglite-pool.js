'use strict';

const { PGlite } = require('@electric-sql/pglite');
const { migrateDatabase } = require('../../src/migrate');

async function createPglitePool({ migrate = true, t = null } = {}) {
  const db = await PGlite.create();
  let queue = Promise.resolve();
  async function lock() {
    const prev = queue;
    let release;
    queue = new Promise((resolve) => { release = resolve; });
    await prev;
    return release;
  }
  async function execQuery(sql, values) {
    const res = !values && typeof sql === 'string' && sql.includes(';')
      ? (await db.exec(sql)).at(-1)
      : await db.query(sql, values);
    return {
      ...res,
      rows: res?.rows || [],
      rowCount: res?.affectedRows ?? res?.rows?.length ?? 0
    };
  }
  const pool = {
    async query(sql, values) {
      const release = await lock();
      try {
        return await execQuery(sql, values);
      } finally {
        release();
      }
    },
    async connect() {
      const release = await lock();
      return { query: execQuery, release };
    },
    end: () => db.close()
  };
  if (t && typeof t.after === 'function') {
    t.after(() => db.close());
  }
  if (migrate) {
    await migrateDatabase(pool);
  }
  return pool;
}

module.exports = { createPglitePool };
