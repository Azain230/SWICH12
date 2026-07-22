import sql from 'mssql';

// SQL Server connection. Credentials come from the environment — see .env.example.
// They are deliberately NOT hardcoded here: this file is committed, and anything
// written into it is exposed to everyone with repository access and stays in git
// history even after being removed.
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
 * Split "host,port" into separate fields.
 *
 * SSMS accepts `HOST,PORT` in one box, so that is the form people have to hand —
 * but tedious treats the whole string as a hostname and fails with a confusing DNS
 * error (ENOTFOUND on the combined string) rather than a connection error. Accept
 * both forms here so the value that works in SSMS also works here.
 * A named instance ("HOST\\INSTANCE") is left untouched.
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

const { server, port } = parseServer(required('DB_SERVER'));

const config = {
  user: required('DB_USER'),
  password: required('DB_PASSWORD'),
  server,
  // Only set when given: omitting it lets tedious use its default (1433) or
  // resolve a named instance via the SQL Browser service.
  ...(port ? { port } : {}),
  database: process.env.DB_NAME || 'KYC',
  options: {
    encrypt: process.env.DB_ENCRYPT === 'true',
    trustServerCertificate: process.env.DB_TRUST_SERVER_CERT !== 'false'
  }
};

// Create a single connection pool that your entire app will share
const poolPromise = new sql.ConnectionPool(config)
  .connect()
  .then(pool => {
    console.log('✅ Successfully connected to SQL Server');
    return pool;
  })
  .catch(err => {
    console.error('❌ Database Connection Failed! Please check your credentials.');
    console.error(err);
    process.exit(1); // Stop the service if the database is completely unreachable
  });

export { sql, poolPromise };