import mssql from 'mssql';

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`❌ Missing required environment variable: ${name}`);
    process.exit(1);
  }
  return value;
}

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

const { server, port } = parseServer(required('DB_SERVER'));
const config = {
  user: required('DB_USER'),
  password: required('DB_PASSWORD'),
  server,
  ...(port ? { port } : {}),
  database: process.env.DB_NAME || 'KYC',
  options: {
    encrypt: false,
    trustServerCertificate: true,
  },
  stream: false
};

export const sql = mssql;
export const poolPromise = new mssql.ConnectionPool(config)
  .connect()
  .then((pool) => {
    console.log('✅ Connected to SQL Server via native driver');
    return pool;
  })
  .catch((err) => {
    console.error('❌ Database Connection Failed! Please check credentials.');
    console.error(err);
    process.exit(1);
  });
