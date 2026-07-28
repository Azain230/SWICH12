import mssql from 'mssql';
import * as sqliteShim from './db-sqlite';

/**
 * Database connection dispatcher.
 *
 *   DB_ENGINE=sqlite  (DEFAULT)  → local SQLite file via ./db-sqlite (read/write dev DB)
 *   DB_ENGINE=mssql              → real SQL Server pool (production; used by the clone
 *                                  script and reserved for an explicit future deploy)
 *
 * Defaulting to SQLite means the running application can NEVER open a connection to
 * production unless someone deliberately sets DB_ENGINE=mssql. All app reads and
 * writes go to the local database.
 */
const ENGINE = (process.env.DB_ENGINE || 'sqlite').toLowerCase();

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`❌ Missing required environment variable: ${name}`);
    console.error('   Copy .env.example to .env and fill in the values.');
    process.exit(1);
  }
  return value;
}

/**
 * Split "host,port" into separate fields. SSMS accepts `HOST,PORT` in one box but
 * tedious treats the whole string as a hostname (ENOTFOUND). A named instance
 * ("HOST\\INSTANCE") is left untouched.
 */
function parseServer(raw: string): { server: string; port?: number } {
  const [host, portText] = raw.split(',').map((s) => s.trim());
  if (!portText) return { server: host };
  const port = Number(portText);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    console.error(`❌ DB_SERVER has an invalid port: "${portText}". Expected HOST or HOST,PORT.`);
    process.exit(1);
  }
  return { server: host, port };
}

function buildMssql(): { sql: typeof mssql; poolPromise: Promise<any> } {
  const { server, port } = parseServer(required('DB_SERVER'));
  const config = {
    user: required('DB_USER'),
    password: required('DB_PASSWORD'),
    server,
    ...(port ? { port } : {}),
    database: process.env.DB_NAME || 'KYC',
    options: {
      encrypt: process.env.DB_ENCRYPT === 'true',
      trustServerCertificate: process.env.DB_TRUST_SERVER_CERT !== 'false',
    },
  };
  const poolPromise = new mssql.ConnectionPool(config)
    .connect()
    .then((pool) => {
      console.log('✅ Successfully connected to SQL Server');
      return pool;
    })
    .catch((err) => {
      console.error('❌ Database Connection Failed! Please check your credentials.');
      console.error(err);
      process.exit(1);
    });
  return { sql: mssql, poolPromise };
}

const impl =
  ENGINE === 'mssql'
    ? buildMssql()
    : { sql: sqliteShim.sql as unknown as typeof mssql, poolPromise: sqliteShim.poolPromise };

export const sql = impl.sql;
export const poolPromise = impl.poolPromise;
