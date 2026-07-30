/**
 * Swich KYC — Google Apps Script web app.
 *
 * Receives the payload the backend POSTs (googleSync.ts, contract version "2.1"),
 * and does everything Drive/Sheets-side:
 *   1. Create or reuse a folder named after the merchant's BusinessName.
 *   2. Upload every document into it (replacing the previous version per upload
 *      field, so a re-sync never leaves duplicates).
 *   3. Insert or update ONE row in the Google Sheet, keyed by ShortName.
 *   4. Return a JSON success/failure result.
 *
 * The sheet columns are NOT hardcoded here — the header is derived from the keys of
 * payload.application (googleSync.ts SHEET_COLUMNS, the merged v2.1 schema) plus the
 * two Drive columns below. Change the columns in googleSync.ts; on the next sync
 * ensureHeader() rewrites the header and clears the old rows for a clean cut-over.
 *
 * The backend holds NO Google credentials — this script runs as its owner and is
 * the only thing that touches Drive and Sheets.
 *
 * ── SETUP ────────────────────────────────────────────────────────────────────
 * 1. Extensions ▸ Apps Script, paste this file.
 * 2. Project Settings ▸ Script Properties, add:
 *      PARENT_FOLDER_ID   the folder that will contain the per-merchant folders
 *      SHEET_TAB          (optional) worksheet/tab name; default "Applications"
 *    NOTE: the target spreadsheet is the SHEET_ID_DEFAULT constant below (not a Script
 *    Property). To change sheets, edit that constant and redeploy. Any old SHEET_ID
 *    Script Property is now ignored and can be deleted.
 *      SHARED_SECRET      (optional) if set, the backend must call
 *                         GOOGLE_SCRIPT_URL with ?token=<SHARED_SECRET>
 * 3. Deploy ▸ New deployment ▸ Web app:
 *      Execute as:  Me
 *      Who has access:  Anyone   (the URL is the secret; add SHARED_SECRET too)
 * 4. Copy the /exec URL into the backend's GOOGLE_SCRIPT_URL and set
 *    GOOGLE_SYNC_ENABLED=true.
 * ─────────────────────────────────────────────────────────────────────────────
 */

var DEFAULT_TAB = 'Applications';

// Target spreadsheet id — the single source of truth for where rows are written.
// Edit this and redeploy to point the sync at a different sheet.
var SHEET_ID_DEFAULT = '1MAW6oEJYCaCEaOgZi9x8spt9_p7kNBO0s_2o0VmAUuQ';

// Google-side reporting columns appended after the mirrored SQL columns.
// Drive folder id/name/url are intentionally NOT sheet columns (they're still returned
// in the doPost response and persisted to the DB). Keep empty to omit them from the sheet.
var META_COLUMNS = [];

/** Web-app entry point. Always returns JSON; never throws to the caller. */
function doPost(e) {
  try {
    var cfg = getConfig();

    // Optional shared-secret gate. The web-app URL is otherwise the only secret.
    if (cfg.sharedSecret) {
      var token = e && e.parameter ? e.parameter.token : '';
      if (token !== cfg.sharedSecret) {
        return jsonResponse({ ok: false, error: 'unauthorized' });
      }
    }

    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse({ ok: false, error: 'empty request body' });
    }

    var payload = JSON.parse(e.postData.contents);
    var application = payload.application || {};
    var merchant = payload.merchant || {};
    var documents = payload.documents || [];

    var applicationId = merchant.applicationId || application.ApplicationId;
    // Drive folder is named after the SHORT NAME (lowercased), e.g. "rayseen/". If the
    // short name later changes, a new folder is created and the old one is kept.
    var folderName = merchant.shortName || application.ShortName || merchant.businessName || application.CompanyName;
    if (!applicationId) return jsonResponse({ ok: false, error: 'missing applicationId' });
    if (!folderName) return jsonResponse({ ok: false, error: 'missing shortName/businessName' });

    // 1 + 2 — folder and files.
    var folder = getOrCreateMerchantFolder(cfg.parentFolderId, folderName);
    var uploaded = uploadDocuments(folder, documents);

    // 3 — one sheet row, keyed by ApplicationId (stable → never duplicates a merchant).
    var rowStatus = upsertSheetRow(cfg, application, {
      DriveFolderId: folder.getId(),
      DriveFolderName: folder.getName(),
      DriveFolderUrl: folder.getUrl()
    });

    return jsonResponse({
      ok: true,
      applicationId: applicationId,
      folderId: folder.getId(),
      folderUrl: folder.getUrl(),
      documentsUploaded: uploaded,
      sheetRow: rowStatus // 'inserted' | 'updated'
    });
  } catch (err) {
    // Never surface a stack to the caller; the backend logs whatever we return.
    return jsonResponse({ ok: false, error: String(err && err.message ? err.message : err) });
  }
}

/** Read required/optional configuration from Script Properties. */
function getConfig() {
  var props = PropertiesService.getScriptProperties();
  var parentFolderId = props.getProperty('PARENT_FOLDER_ID');
  // Sheet id is baked in (SHEET_ID_DEFAULT) so a redeploy is enough — no Script Property
  // to keep in sync. To move sheets, edit SHEET_ID_DEFAULT above and redeploy. A stale
  // SHEET_ID property can no longer silently send rows to an old sheet.
  var sheetId = SHEET_ID_DEFAULT;
  if (!parentFolderId) throw new Error('Script Property PARENT_FOLDER_ID is not set');
  if (!sheetId) throw new Error('SHEET_ID_DEFAULT is not set at the top of the script');
  return {
    parentFolderId: parentFolderId,
    sheetId: sheetId,
    tab: props.getProperty('SHEET_TAB') || DEFAULT_TAB,
    sharedSecret: props.getProperty('SHARED_SECRET') || ''
  };
}

/** Make a BusinessName safe as a Drive folder name. Never empty. */
function sanitizeFolderName(name) {
  var s = String(name == null ? '' : name)
    .replace(/[\/\\]/g, '-')      // path separators
    .replace(/\s+/g, ' ')         // collapse whitespace
    .trim()
    .slice(0, 120)
    .trim();
  return s || 'Unknown Merchant';
}

/** Folder named BusinessName under the parent — reuse if present, else create. */
function getOrCreateMerchantFolder(parentFolderId, folderName) {
  // Lowercased short name (e.g. "rayseen") per the required folder convention.
  var name = sanitizeFolderName(folderName).toLowerCase();
  var parent = DriveApp.getFolderById(parentFolderId);
  var existing = parent.getFoldersByName(name);
  if (existing.hasNext()) return existing.next();
  return parent.createFolder(name);
}

/**
 * Upload every document into the folder. Keyed by uploadField (stored on the file's
 * description) so a re-sync REPLACES the previous version for that field instead of
 * leaving a duplicate. Returns how many were written.
 */
function uploadDocuments(folder, documents) {
  var count = 0;
  for (var i = 0; i < documents.length; i++) {
    var doc = documents[i];
    if (!doc || !doc.contentBase64) continue;

    var field = doc.uploadField || doc.documentType || ('doc-' + i);
    // Category subfolder (Application / NTN / CNIC / AOA / MOA / Utility Bill /
    // Generated Agreement / Signed Agreement / Integration Documents).
    var sub = getOrCreateSubfolder(folder, categoryForDoc(doc));
    var baseName = doc.originalFileName || (field + (doc.extension || ''));
    // Dedupe: the live sync runs on every workflow step, so skip a file we already hold
    // (same field + same original name). Genuine new uploads have a fresh name → new version.
    if (hasVersion(sub, field, baseName)) continue;
    // Version history: NEVER trash a prior upload — number each new version instead.
    var version = countVersionsForField(sub, field) + 1;
    var bytes = Utilities.base64Decode(doc.contentBase64);
    var blob = Utilities.newBlob(bytes, doc.mimeType || 'application/octet-stream', 'v' + version + ' - ' + baseName);
    var file = sub.createFile(blob);
    file.setDescription('kyc-field:' + field + '|name:' + baseName + '|v' + version);
    count++;
  }
  return count;
}

/** Required category subfolders. */
var DOC_CATEGORY_FOLDERS = ['Application','NTN','CNIC','AOA','MOA','Utility Bill','Generated Agreement','Signed Agreement','Integration Documents'];

/** Map a document's type/field to one of the category subfolders (default: Application). */
function categoryForDoc(doc) {
  var t = String(doc.documentType || doc.uploadField || '').toLowerCase();
  if (t.indexOf('ntn') !== -1) return 'NTN';
  if (t.indexOf('cnic') !== -1) return 'CNIC';
  if (t.indexOf('articles') !== -1 || t.indexOf('aoa') !== -1) return 'AOA';
  if (t.indexOf('memorandum') !== -1 || t.indexOf('moa') !== -1) return 'MOA';
  if (t.indexOf('utility') !== -1) return 'Utility Bill';
  if (t.indexOf('generated_agreement') !== -1 || t.indexOf('draft_agreement') !== -1) return 'Generated Agreement';
  if (t.indexOf('signed') !== -1) return 'Signed Agreement';
  if (t.indexOf('integration') !== -1) return 'Integration Documents';
  return 'Application';
}

/** Get (or create) a subfolder by name inside a parent. */
function getOrCreateSubfolder(parent, name) {
  var existing = parent.getFoldersByName(name);
  if (existing.hasNext()) return existing.next();
  return parent.createFolder(name);
}

/** Count prior versions for an upload field within a subfolder (for version numbering). */
function countVersionsForField(folder, field) {
  var tag = 'kyc-field:' + field;
  var files = folder.getFiles();
  var n = 0;
  while (files.hasNext()) {
    if (String(files.next().getDescription() || '').indexOf(tag) === 0) n++;
  }
  return n;
}

/** True if this exact file (field + original name) is already stored — dedupes re-syncs. */
function hasVersion(folder, field, baseName) {
  var tag = 'kyc-field:' + field + '|name:' + baseName;
  var files = folder.getFiles();
  while (files.hasNext()) {
    if (String(files.next().getDescription() || '').indexOf(tag) === 0) return true;
  }
  return false;
}

/**
 * Insert or update one row, keyed by ShortName (the merchant key).
 *
 * The header is the application's own columns (the merged v2.1 schema, in payload
 * order) followed by the Drive metadata columns. Values are aligned to whatever
 * header the sheet currently has, so column order never shifts under an existing
 * sheet. Returns 'inserted' or 'updated'.
 */
function upsertSheetRow(cfg, application, meta) {
  var ss = SpreadsheetApp.openById(cfg.sheetId);
  var sheet = ss.getSheetByName(cfg.tab) || ss.insertSheet(cfg.tab);

  var appKeys = Object.keys(application);
  var header = ensureHeader(sheet, appKeys);

  // Upsert key: ApplicationId — stable, so a merchant is always exactly one row even if
  // their short name (or any other field) changes later.
  var keyCol = header.indexOf('ApplicationId');
  if (keyCol === -1) keyCol = header.indexOf('ShortName'); // back-compat for old sheets
  if (keyCol < 0) keyCol = 0;
  // Compare against the value of WHATEVER column is the key (ApplicationId), not ShortName —
  // otherwise the scan never matches and every sync appends a duplicate row.
  var keyVal = String(application[header[keyCol]] || '');

  // Build the row aligned to the current header.
  var row = header.map(function (col) {
    if (Object.prototype.hasOwnProperty.call(application, col)) {
      var v = application[col];
      return v == null ? '' : v;
    }
    if (Object.prototype.hasOwnProperty.call(meta, col)) return meta[col];
    return '';
  });

  // Find an existing row by Application Id (scan column of ids, skipping header).
  var lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    var ids = sheet.getRange(2, keyCol + 1, lastRow - 1, 1).getValues();
    for (var r = 0; r < ids.length; r++) {
      if (keyVal && String(ids[r][0]) === keyVal) {
        sheet.getRange(r + 2, 1, 1, row.length).setValues([row]);
        return 'updated';
      }
    }
  }
  sheet.appendRow(row);
  return 'inserted';
}

/**
 * Ensure row 1 is a header covering the application columns + metadata columns.
 * Written (and formatted) only if the sheet has no header yet. Returns the header
 * array actually in use.
 */
function ensureHeader(sheet, appKeys) {
  var wanted = appKeys.concat(META_COLUMNS);
  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();

  if (lastRow === 0 || lastCol === 0) {
    writeHeader(sheet, wanted);
    return wanted;
  }

  var current = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(String);
  // Schema unchanged — reuse the existing header so column positions stay stable.
  if (current.join('') === wanted.join('')) return current;

  // Schema changed (e.g. the old Swich schema -> v2.0 onboarding schema). Old data
  // rows are in the previous column layout and cannot be re-aligned, so clear the
  // sheet body and rewrite the header for a clean cut-over. Subsequent syncs
  // repopulate one row per application, keyed by ApplicationId.
  var width = Math.max(current.length, wanted.length);
  if (lastRow >= 2) sheet.getRange(2, 1, lastRow - 1, width).clearContent();
  sheet.getRange(1, 1, 1, width).clearContent();
  writeHeader(sheet, wanted);
  return wanted;
}

/** Write row 1 as the header: values + bold + frozen + filter. */
function writeHeader(sheet, cols) {
  sheet.getRange(1, 1, 1, cols.length).setValues([cols]);
  sheet.setFrozenRows(1);
  sheet.getRange(1, 1, 1, cols.length).setFontWeight('bold');
  // createFilter throws if a filter already exists — remove the old one first.
  var existing = sheet.getFilter();
  if (existing) existing.remove();
  sheet.getRange(1, 1, 1, cols.length).createFilter();
}

/** JSON response helper. */
function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/** A GET is handy for a quick "is it deployed?" check in a browser. */
function doGet() {
  return jsonResponse({ ok: true, service: 'Swich KYC Apps Script', expects: 'POST application/json' });
}

// ─────────────────────────────────────────────────────────────────────────────
// MAINTENANCE — run these directly from the Apps Script editor (Run button).
// They do NOT require a deployment. Use before a fresh end-to-end test.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Delete every DATA row from the sheet, keeping the header row, its formatting,
 * the frozen row, and the filter. Run from the editor: select clearSheetData → Run.
 */
function clearSheetData() {
  var cfg = getConfig();
  var ss = SpreadsheetApp.openById(cfg.sheetId);
  var sheet = ss.getSheetByName(cfg.tab);
  if (!sheet) { Logger.log('No sheet tab "' + cfg.tab + '" — nothing to clear.'); return 'no sheet tab'; }
  var lastRow = sheet.getLastRow();
  var removed = Math.max(0, lastRow - 1);
  if (lastRow > 1) sheet.deleteRows(2, lastRow - 1); // row 1 (header) is preserved
  Logger.log('clearSheetData: removed ' + removed + ' data row(s); header/format/filter kept.');
  return 'cleared ' + removed + ' data rows';
}

/**
 * Trash every file and per-merchant subfolder inside the project's PARENT_FOLDER_ID
 * (uploaded docs, generated/signed agreements, exports, etc.). The parent folder
 * itself is kept. Items go to Drive Trash (recoverable for ~30 days), not hard-deleted.
 * Run from the editor: select clearDriveFiles → Run.
 */
function clearDriveFiles() {
  var cfg = getConfig();
  var parent = DriveApp.getFolderById(cfg.parentFolderId);
  var removed = 0;
  var files = parent.getFiles();
  while (files.hasNext()) { files.next().setTrashed(true); removed++; }
  var folders = parent.getFolders();
  while (folders.hasNext()) { folders.next().setTrashed(true); removed++; }
  Logger.log('clearDriveFiles: trashed ' + removed + ' item(s); the project folder is kept.');
  return 'trashed ' + removed + ' items';
}

/** Convenience: clear both the sheet data and the Drive files in one run. */
function clearAllTestData() {
  var a = clearSheetData();
  var b = clearDriveFiles();
  Logger.log('clearAllTestData → sheet: ' + a + ' | drive: ' + b);
  return { sheet: a, drive: b };
}
