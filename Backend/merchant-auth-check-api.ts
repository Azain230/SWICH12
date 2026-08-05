import express from 'express';
import mssql from 'mssql';

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing required environment variable: ${name}`);
    process.exit(1);
  }
  return value;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value == null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

function parseServer(raw: string): { server: string; port?: number } {
  const [host, portText] = raw.split(',').map((part) => part.trim());
  if (!portText) return { server: host };
  const port = Number(portText);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    console.error(`DB_SERVER has an invalid port: "${portText}". Expected HOST or HOST,PORT.`);
    process.exit(1);
  }
  return { server: host, port };
}

const { server, port } = parseServer(required('DB_SERVER'));

const dbConfig: mssql.config = {
  user: required('DB_USER'),
  password: required('DB_PASSWORD'),
  server,
  database: process.env.DB_NAME || 'KYC',
  ...(port ? { port } : {}),
  options: {
    encrypt: parseBoolean(process.env.DB_ENCRYPT, false),
    trustServerCertificate: parseBoolean(process.env.DB_TRUST_SERVER_CERT, true),
  },
};

const app = express();
app.use(express.json());

let poolPromise: Promise<mssql.ConnectionPool> | null = null;

async function getPool(): Promise<mssql.ConnectionPool> {
  if (!poolPromise) {
    poolPromise = new mssql.ConnectionPool(dbConfig)
      .connect()
      .then((pool) => {
        console.log('Connected to SQL Server for merchant auth checks');
        return pool;
      })
      .catch((err) => {
        console.error('Failed to connect to SQL Server:', err);
        poolPromise = null;
        throw err;
      });
  }
  return poolPromise;
}

function normalizeEmail(input: unknown): string {
  return String(input || '').trim().toLowerCase();
}

async function checkMerchantAuth(emailInput: unknown) {
  const email = normalizeEmail(emailInput);
  if (!email) {
    return { status: 400 as const, body: { ok: false, error: 'Email is required.' } };
  }

  const pool = await getPool();
  const result = await pool.request()
    .input('email', mssql.NVarChar, email)
    .query(`
      SELECT TOP 1
        BusinessName,
        Email,
        CreatedAt
      FROM merchant_auth_requests
      WHERE LOWER(Email) = @email
      ORDER BY CreatedAt DESC, Id DESC
    `);

  if (!result.recordset.length) {
    return { status: 200 as const, body: { ok: true, present: false, email } };
  }

  const row = result.recordset[0];
  return {
    status: 200 as const,
    body: {
      ok: true,
      present: true,
      email: row.Email,
      business_name: row.BusinessName,
      created_at: row.CreatedAt,
    },
  };
}

async function handleCheck(req: express.Request, res: express.Response) {
  try {
    const email = req.method === 'GET'
      ? req.query.email
      : req.body?.email;

    const result = await checkMerchantAuth(email);
    res.status(result.status).json(result.body);
  } catch (err: any) {
    console.error('Merchant auth lookup failed:', err?.message || err);
    res.status(500).json({ ok: false, error: 'Database lookup failed.' });
  }
}

app.get('/health', (_req, res) => {
  res.json({ ok: true });
});

app.get('/api/check-merchant-auth', handleCheck);
app.post('/api/check-merchant-auth', handleCheck);

const PORT = Number(process.env.PORT || 8090);
app.listen(PORT, () => {
  console.log(`Merchant auth check API listening on port ${PORT}`);
});