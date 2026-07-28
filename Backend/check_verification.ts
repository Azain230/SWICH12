import { poolPromise, sql } from './db.js';
async function run() {
  const pool = await poolPromise;
  console.log('Connected');
  const apps = await pool.request().query(`SELECT TOP 10 Id, Email, BusinessName, CreatedAt, Status FROM kyc_applications ORDER BY CreatedAt DESC`);
  console.log('APPS', apps.recordset.length);
  console.table(apps.recordset);
  const docs = await pool.request().query(`SELECT TOP 20 Id, ApplicationId, Slot, FileName, OcrStatus, OcrConfidence, OcrMs, Version FROM kyc_documents ORDER BY CreatedAt DESC`);
  console.log('DOCS', docs.recordset.length);
  console.table(docs.recordset);
  const runs = await pool.request().query(`SELECT TOP 20 Id, ApplicationId, Status, Confidence, StartedAt, CompletedAt, OcrEngine, AiModel FROM kyc_verification_runs ORDER BY StartedAt DESC`);
  console.log('RUNS', runs.recordset.length);
  console.table(runs.recordset);
  process.exit(0);
}
run().catch(err => { console.error(err); process.exit(1); });
