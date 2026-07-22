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

const config = {
  user: required('DB_USER'),
  password: required('DB_PASSWORD'),
  server: required('DB_SERVER'),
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