/**
 * Re-trigger verification for applications with documents.
 * Run: node Backend/re-verify.js
 */

import { poolPromise, sql } from './db.js';
import { verify } from './kyc-integration/verificationService.js';

async function reVerifyApplications() {
  try {
    const pool = await poolPromise;

    // Get all applications that have uploaded documents
    const result = await pool.request().query(`
      SELECT DISTINCT ApplicationId FROM kyc_documents WHERE DeletedAt IS NULL
    `);

    const appIds = result.recordset.map(r => r.ApplicationId);
    console.log(`\n✓ Found ${appIds.length} applications with documents\n`);

    for (const appId of appIds) {
      try {
        // Get the application row
        const appResult = await pool.request()
          .input('id', sql.UniqueIdentifier, appId)
          .query('SELECT * FROM kyc_applications WHERE Id = @id');

        if (!appResult.recordset.length) {
          console.log(`  ⊘ ${appId}: Application not found`);
          continue;
        }

        const app = appResult.recordset[0];
        console.log(`  ⏳ ${appId}: Re-running verification for ${app.BusinessName || 'Unknown'}...`);

        // Re-run verification
        await verify(appId, app);
        console.log(`  ✓ ${appId}: Verification complete\n`);
      } catch (err) {
        console.error(`  ✗ ${appId}: ${err?.message || err}\n`);
      }
    }

    console.log('✓ All applications re-verified with working Ollama\n');
    process.exit(0);
  } catch (err) {
    console.error('Fatal error:', err);
    process.exit(1);
  }
}

reVerifyApplications();
