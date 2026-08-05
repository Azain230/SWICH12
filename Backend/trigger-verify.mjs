/**
 * Trigger re-verification for applications.
 * Usage: node Backend/trigger-verify.mjs <appId1> <appId2> ...
 * Or:    node Backend/trigger-verify.mjs (finds all apps with documents)
 */

import { poolPromise, sql } from './db.js';
import { verifyInBackground } from './kyc-integration/verificationService.js';

const appIds = process.argv.slice(2);

async function trigger() {
  try {
    const pool = await poolPromise;
    let targetIds = appIds;

    if (!targetIds.length) {
      const result = await pool.request().query(
        'SELECT DISTINCT ApplicationId FROM kyc_documents WHERE DeletedAt IS NULL'
      );
      targetIds = result.recordset.map(r => r.ApplicationId);
      console.log(`\n✓ Found ${targetIds.length} applications with documents\n`);
    }

    for (const appId of targetIds) {
      try {
        const appResult = await pool.request()
          .input('id', sql.UniqueIdentifier, appId)
          .query('SELECT * FROM kyc_applications WHERE Id = @id');

        if (!appResult.recordset.length) {
          console.log(`  ⊘ ${appId}: Not found`);
          continue;
        }

        const app = appResult.recordset[0];
        console.log(`  ⏳ ${appId} (${app.BusinessName}): Re-running verification...`);
        verifyInBackground(appId, app);
        console.log(`  ✓ Queued\n`);
      } catch (err) {
        console.error(`  ✗ ${appId}: ${err?.message || err}\n`);
      }
    }

    console.log('✓ All verifications queued. Check the admin panel for results in ~2 minutes.\n');
    process.exit(0);
  } catch (err) {
    console.error('Fatal:', err);
    process.exit(1);
  }
}

trigger();
