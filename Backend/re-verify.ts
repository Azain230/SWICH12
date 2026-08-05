/**
 * Re-trigger verification for applications with documents.
 * Run: npx ts-node Backend/re-verify.ts
 */

import { poolPromise, sql } from './db.js';
import { verify } from './kyc-integration/verificationService.js';

async function reVerifyApplications() {
  const pool = await poolPromise;

  // Get all applications that have uploaded documents
  const result = await pool.request().query(`
    SELECT DISTINCT ApplicationId FROM kyc_documents WHERE DeletedAt IS NULL
  `);

  const appIds = result.recordset.map((r: any) => r.ApplicationId);
  console.log(`Found ${appIds.length} applications with documents`);

  for (const appId of appIds) {
    try {
      // Get the application row
      const appResult = await pool.request()
        .input('id', sql.UniqueIdentifier, appId)
        .query('SELECT * FROM kyc_applications WHERE Id = @id');

      if (!appResult.recordset.length) {
        console.log(`⊘ ${appId}: Application not found`);
        continue;
      }

      const app = appResult.recordset[0];
      console.log(`⏳ ${appId}: Re-running verification for ${app.BusinessName || 'Unknown'}...`);

      // Re-run verification
      await verify(appId, app);
      console.log(`✓ ${appId}: Verification complete`);
    } catch (err: any) {
      console.error(`✗ ${appId}: ${err?.message || err}`);
    }
  }

  console.log('\n✓ All applications re-verified');
  process.exit(0);
}

reVerifyApplications().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
