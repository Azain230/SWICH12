import express from 'express';
import cors from 'cors';
import nodemailer from 'nodemailer';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { poolPromise, sql } from './db.js';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';


// --- RESILIENCE GUARD ---
// A background task — notably the Google Sheets/Drive sync's fetch to the Apps Script
// web app over HTTP/2 — can emit a socket 'error' AFTER its promise has settled, e.g.
// undici's UND_ERR_SOCKET "other side closed" when Google drops a kept-alive connection.
// That arrives as an unhandled 'error' event / rejection that a surrounding try/catch
// cannot catch, and would otherwise crash the ENTIRE backend (taking the admin panel and
// merchant flow down with it). The sync is best-effort, so log and keep serving.
process.on('unhandledRejection', (reason: any) => {
  console.error('[safety] unhandledRejection (server kept alive):', reason?.message || reason);
});
process.on('uncaughtException', (err: any) => {
  console.error('[safety] uncaughtException (server kept alive):', err?.message || err);
});


// --- CONFIGURATION ---
// Addresses used in outbound mail. Env-overridable; the defaults are the current
// production values, so behaviour is unchanged when the vars are unset.
const ADMIN_EMAIL   = process.env.ADMIN_EMAIL || "abdulbasit@numbers.pk";
const LEGAL_EMAIL   = process.env.LEGAL_EMAIL || "abdulbasit@numbers.pk";
const FROM_EMAIL    = process.env.FROM_EMAIL  || "noreply@numbers.pk";
const FROM_NAME     = process.env.FROM_NAME   || "Swich KYC";
const DASHBOARD_URL = process.env.FRONTEND_URL || "https://sandbox-kyc.swichnow.com";

// Setup Upload Paths dynamically detecting Server vs Local structures
let scriptDir = '';
if (typeof __dirname !== 'undefined') {
  scriptDir = __dirname;
} else {
  try {
    const getMetaUrl = new Function('return import.meta.url');
    scriptDir = path.dirname(fileURLToPath(getMetaUrl()));
  } catch (e) {
    scriptDir = process.cwd();
  }
}

let UPLOADS_BASE_DIR = '';
const serverPath = path.resolve(scriptDir, '../SwichKYC/uploads');
const localPathUpper = path.resolve(scriptDir, '../Frontend/uploads');
const localPathLower = path.resolve(scriptDir, '../frontend/uploads');

if (process.env.UPLOADS_BASE_DIR) {
  UPLOADS_BASE_DIR = process.env.UPLOADS_BASE_DIR;
} else if (fs.existsSync(path.resolve(scriptDir, '../SwichKYC'))) {
  UPLOADS_BASE_DIR = serverPath;
} else if (fs.existsSync(localPathUpper)) {
  UPLOADS_BASE_DIR = localPathUpper;
} else if (fs.existsSync(localPathLower)) {
  UPLOADS_BASE_DIR = localPathLower;
} else {
  UPLOADS_BASE_DIR = path.resolve(scriptDir, 'uploads');
}

console.log(`Using uploads base directory: ${UPLOADS_BASE_DIR}`);

function safeJsonParse(str: any, fallback: any = []) {
  if (!str) return fallback;
  if (typeof str !== 'string') return str;
  try {
    return JSON.parse(str);
  } catch (e) {
    try {
      return JSON.parse(str.replace(/'/g, '"'));
    } catch {
      return fallback;
    }
  }
}

// Phase 5.2: multipart form fields arrive as strings. ubo[]/poc[] are posted as a
// JSON string (or already-parsed array). Coerce either shape to an array; never throw.
function parseArrayField(v: any): any[] {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    try { const p = JSON.parse(v); return Array.isArray(p) ? p : []; } catch { return []; }
  }
  return [];
}

// Coerce a form value to a number for DECIMAL columns; blank/invalid -> null.
function toNum(v: any): number | null {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isNaN(n) ? null : n;
}

// Resolve the merchant's business category to its final human-readable value. When the
// merchant picks the "Others" option, the real category is the custom free-text they
// typed (NatureOfBusinessOther); otherwise it's the picked value. The literal word
// "Others" must never be persisted or displayed — this is the single source of truth
// used at write time so every downstream consumer (admin, sales, legal, agreement,
// Google Sheet, CSV) sees the resolved category. Returns null only when nothing usable.
function resolveNature(nature: any, other: any): string | null {
  const n = (nature == null ? '' : String(nature)).trim();
  const o = (other == null ? '' : String(other)).trim();
  if (n && n.toLowerCase() === 'others') return o || null;
  return n || o || null;
}

// Dual-read fallback (Phase 5.2): admin GETs prefer the kyc_ubo / kyc_poc tables, but
// applications submitted before Phase 5.1 have no rows there — for those, reconstruct
// the list from the legacy columns (UboList JSON / ContactName+Designation+Email+Phone)
// so the admin panel always sees a UBO/POC list. Shared by the list and detail endpoints.
function uboListWithFallback(tableRows: any[], row: any): any[] {
  if (tableRows && tableRows.length) return tableRows;
  return safeJsonParse(row.UboList).map((u: any) => ({
    Name: u.name ?? u.Name ?? null, Cnic: u.cnic ?? u.Cnic ?? null,
    Email: u.email ?? u.Email ?? null, Phone: u.phone ?? u.Phone ?? null, _source: 'legacy_ubolist',
  }));
}
function pocListWithFallback(tableRows: any[], row: any): any[] {
  if (tableRows && tableRows.length) return tableRows;
  if (row.ContactName || row.Designation || row.Phone) {
    return [{ Name: row.ContactName ?? null, Designation: row.Designation ?? null,
              Email: row.Email ?? null, Phone: row.Phone ?? null, _source: 'legacy_contact' }];
  }
  return [];
}

// Setup Express
const app = express();

function saveUploadedFiles(applicationId: string, files: any[], isResubmit = false) {
  if (!files || !files.length) return;
  const appDir = path.join(UPLOADS_BASE_DIR, applicationId);
  if (!fs.existsSync(appDir)) {
    fs.mkdirSync(appDir, { recursive: true });
  }

  for (const file of files) {
    const safeName = file.originalname.replace(/[^a-zA-Z0-9.-]/g, '_');
    const ext = path.extname(file.originalname);
    
    let destName = '';
    if (isResubmit) {
      destName = `resubmit-${file.fieldname}-${Date.now()}${ext}`;
    } else {
      destName = `${file.fieldname}-${safeName}`;
    }

    const destPath = path.join(appDir, destName);
    fs.copyFileSync(file.path, destPath);
    try {
      fs.unlinkSync(file.path);
    } catch (e) {
      // Ignore cleanup error
    }
  }
}

/**
 * Kick off OCR/KYC verification for an application, without blocking the response.
 *
 * The module is imported lazily and every failure is swallowed on purpose: OCR
 * depends on a Python venv, poppler and Ollama being present. If any of those are
 * missing on a given machine, merchants must still be able to submit their
 * application — verification is an enhancement to the existing flow, not a
 * prerequisite for it. A static import would make a broken OCR install take the
 * whole backend down at boot.
 */
async function startVerification(applicationId: string) {
  try {
    const pool = await poolPromise;
    const result = await pool.request()
      .input('id', sql.UniqueIdentifier, applicationId)
      .query('SELECT * FROM kyc_applications WHERE Id = @id');
    if (!result.recordset.length) return;

    const { verifyInBackground } = await import('./kyc-integration/verificationService.js');
    verifyInBackground(applicationId, result.recordset[0]);
    console.log(`[kyc] verification queued for ${applicationId}`);
  } catch (err: any) {
    console.error(`[kyc] could not start verification for ${applicationId}:`, err?.message || err);
  }
}

app.use(cors({
  origin: (origin, callback) => {
    // Dynamically allow any origin to prevent CORS blocking in sandbox deployments
    callback(null, true);
  },
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  // Expose Content-Disposition so a cross-origin fetch() download can read the
  // server-provided filename (otherwise the browser hides it).
  exposedHeaders: ['Content-Disposition'],
  credentials: true
}));

app.use(express.json());

const FRONTEND_DIR = path.resolve(scriptDir, '../Frontend');
if (fs.existsSync(FRONTEND_DIR)) {
  console.log(`Serving frontend from: ${FRONTEND_DIR}`);
  app.use('/app', express.static(FRONTEND_DIR));
  // Also serve the frontend at the site root so email magic-links that point at
  // "/merchant-dashboard.html" (built from the request host, without the /app prefix)
  // resolve. express.static calls next() for non-file paths, so /api/* still routes.
  app.use(express.static(FRONTEND_DIR));
}

function getTokenFromRequest(req: any) {
  const authHeader = req.headers.authorization || req.headers.Authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }

  const bodyToken = req.body?.token;
  if (typeof bodyToken === 'string' && bodyToken) return bodyToken;

  const queryToken = req.query?.token;
  if (typeof queryToken === 'string' && queryToken) return queryToken;

  return null;
}

function requireMerchantAuth(req: any, res: any, next: any) {
  const token = getTokenFromRequest(req);
  if (!token) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const decoded = verifyMerchantToken(token);
    req.user = decoded;
    return next();
  } catch (err) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
}

// Ensure uploads directories exist for file storage
const tempUploadDir = path.join(UPLOADS_BASE_DIR, 'temp');
try {
  if (!fs.existsSync(UPLOADS_BASE_DIR)) fs.mkdirSync(UPLOADS_BASE_DIR, { recursive: true });
  if (!fs.existsSync(tempUploadDir)) fs.mkdirSync(tempUploadDir, { recursive: true });
} catch (e: any) {
  console.error("⚠️ Failed to create uploads directories: ", e.message);
}

const upload = multer({ dest: tempUploadDir }); 

// Serve uploaded files statically so they can be downloaded
app.use('/uploads', express.static(UPLOADS_BASE_DIR));

// --- SMTP TRANSPORT ---
// SMTP credentials come from the environment — see .env.example. Never hardcode the
// app password here: this file is committed, and a secret written into it stays in
// git history even after it is removed.
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || "smtp.gmail.com",
  port: Number(process.env.SMTP_PORT || 587),
  secure: process.env.SMTP_SECURE === 'true',
  auth: {
    user: process.env.SMTP_USER || FROM_EMAIL,
    pass: process.env.SMTP_PASSWORD || '',
  },
});

if (!process.env.SMTP_PASSWORD) {
  console.warn('⚠️  SMTP_PASSWORD is not set — outbound email will fail. See .env.example.');
}

async function sendEmail({ to, toName, subject, html }: { to: string; toName?: string; subject: string; html: string }) {
  try {
    return await transporter.sendMail({
      from: `"${FROM_NAME}" <${FROM_EMAIL}>`,
      to: to,
      subject: subject,
      html: html,
    });
  } catch (error) {
    console.error("Email Error:", error);
    throw error;
  }
}

// --- EMAIL HTML TEMPLATES ---
function formatType(t: string) {
  const map: Record<string,string> = { sole_proprietor:"Sole Proprietor", partnership:"Partnership", pvt_public_ltd:"Pvt / Public Ltd", ngo_trust:"NGO / Trust" };
  return map[t] || t || "—";
}

function base(content: string) {
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"/><style>
  body{margin:0;padding:0;background:#f1f3f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;}
  .wrap{max-width:560px;margin:32px auto;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.08);}
  .hdr{background:#1a1a2e;padding:24px 32px;}.logo{color:#fff;font-size:20px;font-weight:700;margin:0;}
  .logo span{color:#7eb3ff;}.bd{padding:32px;}
  .title{font-size:20px;font-weight:700;color:#212529;margin:0 0 8px;}
  .sub{font-size:14px;color:#6c757d;margin:0 0 24px;line-height:1.6;}
  .box{background:#f8f9fa;border-radius:8px;padding:16px 20px;margin-bottom:20px;}
  .row{display:flex;justify-content:space-between;padding:6px 0;border-bottom:1px solid #e9ecef;font-size:13px;}
  .row:last-child{border-bottom:none;}.lbl{color:#6c757d;}.val{color:#212529;font-weight:500;text-align:right;}
  .btn{display:inline-block;background:#0f3460;color:#fff;text-decoration:none;padding:12px 28px;border-radius:8px;font-size:14px;font-weight:600;margin:4px 0;}
  .btn-green{background:#0d6e4f;}.flag{background:#fdf0ee;border:1px solid #f0b8b3;border-radius:8px;padding:12px 16px;margin-bottom:8px;}
  .flag-name{font-size:13px;font-weight:600;color:#c0392b;margin-bottom:4px;}.flag-reason{font-size:13px;color:#7a1f17;}
  .ftr{padding:20px 32px;background:#f8f9fa;border-top:1px solid #e9ecef;font-size:12px;color:#adb5bd;text-align:center;line-height:1.6;}
  </style></head><body><div class="wrap"><div class="hdr"><p class="logo">Swich<span>.</span></p></div><div class="bd">${content}</div><div class="ftr">Swich Payment Gateway &middot; Automated message</div></div></body></html>`;
}

function tmplAuthLink(loginLink: string) { return base(`<div class="title">Secure Sign-in</div><p class="sub">Click the button below to sign in to your merchant portal. This link expires in 1 hour.</p><a href="${loginLink}" class="btn">Sign In →</a>`); }
function tmplApproved(app: any) { return base(`<div class="title">🎉 Your KYC application has been approved!</div><p class="sub">Congratulations <strong>${app.contact_name || 'Merchant'}</strong>! Your merchant account is verified and you can now accept payments through Swich.</p><div class="box"><div class="row"><span class="lbl">Business</span><span class="val">${app.business_name}</span></div><div class="row"><span class="lbl">Type</span><span class="val">${formatType(app.business_type)}</span></div><div class="row"><span class="lbl">Status</span><span class="val" style="color:#0d6e4f;">✓ Approved</span></div></div><a href="${DASHBOARD_URL}/index.html" class="btn btn-green">Go to dashboard →</a>`); }
function tmplDeclined(app: any, fields: any[]) { const items = (fields||[]).map(f => `<div class="flag"><div class="flag-name">📄 ${f.label}</div><div class="flag-reason">Reason: ${f.reason}</div></div>`).join(""); return base(`<div class="title">⚠️ Action required — documents need attention</div><p class="sub">Hi <strong>${app.contact_name || 'Merchant'}</strong>, your KYC application for <strong>${app.business_name}</strong> needs corrections.</p><div class="box"><div class="row"><span class="lbl">Business</span><span class="val">${app.business_name}</span></div></div><p>Please re-upload:</p>${items}<a href="${DASHBOARD_URL}/index.html" class="btn">Re-submit →</a>`); }
function tmplRejected(app: any, reason: string) { return base(`<div class="title">Update on your KYC application</div><p class="sub">Hi <strong>${app.contact_name || 'Merchant'}</strong>, thank you for your interest in Swich. After review, we are unable to approve your KYC application for <strong>${app.business_name}</strong> at this time.</p><div class="flag"><div class="flag-name">Reason</div><div class="flag-reason">${reason || 'Your application did not meet our onboarding requirements.'}</div></div><p style="font-size:13px;color:#667085;">If you have questions, please reply to this email or contact support.</p>`); }
function tmplAdminNew(app: any) { return base(`<div class="title">📥 New KYC application</div><div class="box"><div class="row"><span class="lbl">Business</span><span class="val">${app.business_name}</span></div><div class="row"><span class="lbl">Email</span><span class="val">${app.email}</span></div></div>`); }
function tmplAdminResub(app: any) { return base(`<div class="title">🔄 Resubmission</div><div class="box"><div class="row"><span class="lbl">Business</span><span class="val">${app.business_name}</span></div></div>`); }
function tmplLegalAgreementApproved(email: string) { return base(`<div class="title">📝 Agreement Approved</div><p>Merchant <strong>${email}</strong> approved the draft.</p>`); }
function tmplLegalFeedback(email: string, feedbackMsg: string) { return base(`<div class="title">💬 Agreement Feedback</div><div class="flag"><div class="flag-name">Feedback from ${email}</div><div class="flag-reason">${feedbackMsg}</div></div>`); }
function tmplGoLiveRequested(app: any) { return base(`<div class="title">🚀 Go-live requested</div><div class="box"><div class="row"><span class="lbl">Email</span><span class="val">${app.email}</span></div><div class="row"><span class="lbl">Type</span><span class="val">${app.integration_type}</span></div></div>`); }

function getFrontendBaseUrl(req: any) {
  const origin = req.headers.origin;
  if (origin) return origin;

  const referer = req.headers.referer as string | undefined;
  if (referer) {
    try {
      const parsed = new URL(referer);
      return `${parsed.protocol}//${parsed.host}`;
    } catch {
      // ignore invalid referrer
    }
  }

  const forwardedHost = req.headers['x-forwarded-host'];
  if (forwardedHost) {
    const host = Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost;
    const proto = (req.headers['x-forwarded-proto'] as string) || 'http';
    return `${proto}://${host}`;
  }

  const host = req.headers.host;
  if (host) {
    const proto = (req.headers['x-forwarded-proto'] as string) || 'http';
    return `${proto}://${host}`;
  }

  return process.env.DASHBOARD_URL || process.env.FRONTEND_URL || DASHBOARD_URL;
}

function buildAuthLink(req: any, token: string) {
  const baseUrl = getFrontendBaseUrl(req).replace(/\/$/, '');
  return `${baseUrl}/merchant-dashboard.html?token=${encodeURIComponent(token)}`;
}

// ==========================================
// 1. AUTHENTICATION ENDPOINTS
// ==========================================

// Signing key for merchant and admin session tokens. There is deliberately no
// fallback: a default value here would mean anyone who has read this file can mint
// valid tokens for any account, and a placeholder default is exactly the kind of
// thing that survives into production unnoticed.
const JWT_SECRET = process.env.JWT_SECRET || '';
if (!JWT_SECRET) {
  console.error('❌ JWT_SECRET is not set. Refusing to start — see .env.example.');
  process.exit(1);
}

function createMerchantToken(email: string) {
  return jwt.sign({ email, purpose: 'merchant-auth', type: 'merchant-session' }, JWT_SECRET, { expiresIn: '1h' });
}

function verifyMerchantToken(token: string) {
  const decoded = jwt.verify(token, JWT_SECRET) as any;
  if (decoded?.purpose !== 'merchant-auth' || decoded?.type !== 'merchant-session') {
    throw new Error('Invalid token payload');
  }
  return decoded;
}

async function ensureMerchantAuthRequestsTable() {
  const pool = await poolPromise;
  await pool.request().query(`
    IF OBJECT_ID('merchant_auth_requests', 'U') IS NULL
    BEGIN
      CREATE TABLE merchant_auth_requests (
        Id INT IDENTITY(1,1) PRIMARY KEY,
        BusinessName NVARCHAR(255) NOT NULL,
        Email NVARCHAR(320) NOT NULL,
        CreatedAt DATETIME2 NOT NULL DEFAULT SYSDATETIME()
      );

      CREATE UNIQUE INDEX IX_merchant_auth_requests_Email
        ON merchant_auth_requests (Email);
    END

    IF COL_LENGTH('merchant_auth_requests', 'Token') IS NOT NULL
      ALTER TABLE merchant_auth_requests ALTER COLUMN Token NVARCHAR(1000) NULL;

    IF COL_LENGTH('merchant_auth_requests', 'LoginLink') IS NOT NULL
      ALTER TABLE merchant_auth_requests ALTER COLUMN LoginLink NVARCHAR(2000) NULL;

    IF COL_LENGTH('merchant_auth_requests', 'EmailDelivered') IS NOT NULL
      ALTER TABLE merchant_auth_requests ALTER COLUMN EmailDelivered BIT NULL;
  `);
}

async function lookupMerchantAuthByEmail(emailInput: unknown) {
  const email = String(emailInput || '').trim().toLowerCase();
  if (!email) {
    return { status: 400, body: { ok: false, error: 'Email is required.' } };
  }

  const pool = await poolPromise;
  const result = await pool.request()
    .input('email', sql.NVarChar, email)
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
        return { status: 200, body: { ok: true, present: false, email } };
      }

      const row = result.recordset[0];
      return {
        status: 200,
        body: {
          ok: true,
          present: true,
          email: row.Email,
          business_name: row.BusinessName,
          created_at: row.CreatedAt,
        },
      };
}

// 1. Generate JWT instead of DB token
app.post('/api/send-auth-link', async (req, res) => {
    const email = String(req.body?.email || '').trim();
    const businessName = String(req.body?.business_name || req.body?.businessName || '').trim();
    if (!email || !businessName) return res.status(400).json({ error: 'Email and Business Name are required.' });

    try {
      await ensureMerchantAuthRequestsTable();
      const pool = await poolPromise;
      console.log('[merchant-auth] saving login', { email, businessName });
      await pool.request()
        .input('email', sql.NVarChar, email)
        .input('businessName', sql.NVarChar, businessName)
        .query(`
          UPDATE merchant_auth_requests
          SET BusinessName = @businessName
          WHERE LOWER(Email) = LOWER(@email);

          IF @@ROWCOUNT = 0
          BEGIN
            INSERT INTO merchant_auth_requests (BusinessName, Email)
            VALUES (@businessName, @email)
          END
        `);

      const saved = await pool.request()
        .input('email', sql.NVarChar, email)
        .query(`
          SELECT TOP 1 BusinessName, Email
          FROM merchant_auth_requests
          WHERE LOWER(Email) = LOWER(@email)
          ORDER BY Id DESC
        `);

      if (!saved.recordset.length) {
        throw new Error('Merchant login save verification failed');
      }

      console.log('[merchant-auth] saved login row', saved.recordset[0]);
    } catch (err: any) {
      console.error('Failed to save merchant login:', err?.message || err);
      return res.status(500).json({ error: 'Failed to save merchant login.' });
    }

    const token = createMerchantToken(email);
    const loginLink = buildAuthLink(req, token);

    const isLocalDevRequest = ['localhost', '127.0.0.1', '::1'].some(host => {
      const origin = String(req.headers.origin || '');
      const referer = String(req.headers.referer || '');
      const hostHeader = String(req.headers.host || '');
      return origin.includes(host) || referer.includes(host) || hostHeader.includes(host);
    });

    // For local requests, always print the link too — handy for dev. But if SMTP is
    // configured, ALSO send the real email (so it can actually be tested), and only
    // fall back to console-only when there is no SMTP password at all.
    if (isLocalDevRequest) {
        console.log('\n' + '─'.repeat(72));
        console.log('  Local dev login link generated.');
        console.log(`  ${email}`);
        console.log(`  ${loginLink}`);
        console.log('─'.repeat(72) + '\n');
    }

    if (!process.env.SMTP_PASSWORD) {
        return res.json({ success: true, delivered: false, devLoginLink: loginLink });
    }

    try {
        await sendEmail({ to: email, subject: "Your Sign-in Link", html: tmplAuthLink(loginLink) });
        res.json({ success: true, delivered: true, ...(isLocalDevRequest ? { devLoginLink: loginLink } : {}) });
    } catch (err: any) {
        // Report the real reason. A generic failure here is hard to diagnose because
        // the merchant simply never receives anything.
        console.error('Failed to send sign-in link:', err?.message || err);
        res.status(502).json({ error: 'Could not send the sign-in email. Please try again.' });
    }
});

// 2. Verify JWT without DB
app.post('/api/verify-token', async (req, res) => {
    const { token } = req.body;
    try {
        const decoded = verifyMerchantToken(token);
        res.json({ valid: true, email: decoded.email });
    } catch (err) {
        res.json({ valid: false });
    }
});

// Postman-friendly lookup endpoint for the merchant auth requests table.
// Use GET /api/check-merchant-auth?email=test@example.com
// or POST /api/check-merchant-auth with { "email": "test@example.com" }.
app.get('/api/check-merchant-auth', async (req, res) => {
  try {
    const result = await lookupMerchantAuthByEmail(req.query.email);
    res.status(result.status).json(result.body);
  } catch (err: any) {
    console.error('merchant auth lookup failed:', err?.message || err);
    res.status(500).json({ ok: false, error: 'Database lookup failed.' });
  }
});

app.post('/api/check-merchant-auth', async (req, res) => {
  try {
    const result = await lookupMerchantAuthByEmail(req.body?.email);
    res.status(result.status).json(result.body);
  } catch (err: any) {
    console.error('merchant auth lookup failed:', err?.message || err);
    res.status(500).json({ ok: false, error: 'Database lookup failed.' });
  }
});


// ==========================================
// 2. DASHBOARD DATA ENDPOINTS
// ==========================================

app.get('/api/get-application', requireMerchantAuth, async (req, res) => {
  const { email } = req.query;
  try {
    const pool = await poolPromise;
    const result = await pool.request()
      .input('email', sql.NVarChar, email)
      .query('SELECT TOP 1 * FROM kyc_applications WHERE Email = @email ORDER BY CreatedAt DESC');
    
    if (result.recordset.length > 0) res.json({ application: result.recordset[0] });
    else res.status(404).json({ error: 'Not found' });
  } catch (err) {
    res.status(500).json({ error: 'DB Error' });
  }
});

app.get('/api/get-audit-logs', requireMerchantAuth, async (req, res) => {
  const { application_id } = req.query;
  try {
    const pool = await poolPromise;
    const result = await pool.request()
      .input('app_id', sql.UniqueIdentifier, application_id)
      .query('SELECT * FROM audit_log WHERE ApplicationId = @app_id ORDER BY CreatedAt ASC');
    res.json(result.recordset);
  } catch (err) {
    res.status(500).json({ error: 'DB Error' });
  }
});

// ==========================================
// 3. ACTIONS & WORKFLOW ENDPOINTS
// ==========================================

app.post('/api/update-agreement', requireMerchantAuth, async (req, res) => {
  const { id, email, status, feedback_message } = req.body;
  try {
    const pool = await poolPromise;
    
    // Fixed: id -> Id, agreement_feedback -> AgreementFeedback
    const currentApp = await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query('SELECT AgreementFeedback FROM kyc_applications WHERE Id = @id');
    
    let feedbackArray = [];
    if (currentApp.recordset.length > 0 && currentApp.recordset[0].AgreementFeedback) {
      feedbackArray = JSON.parse(currentApp.recordset[0].AgreementFeedback);
    }

    if (feedback_message) {
      feedbackArray.push({ from: 'merchant', message: feedback_message, at: new Date().toISOString() });
    }

    // Fixed: agreement_status -> AgreementStatus, agreement_feedback -> AgreementFeedback, id -> Id
    await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .input('status', sql.NVarChar, status)
      .input('feedback', sql.NVarChar, JSON.stringify(feedbackArray))
      .query('UPDATE kyc_applications SET AgreementStatus = @status, AgreementFeedback = @feedback WHERE Id = @id');
    syncGoogle(id);   // Phase 5.1: merchant approve/feedback → sheet

    // Audit entry for the merchant's decision (feedback or approval) so Legal sees it
    // on the timeline and the merchant activity log shows it.
    const evt = status === 'feedback_given' ? 'agreement_feedback_submitted'
      : status === 'approved_by_merchant' ? 'agreement_approved_by_merchant' : null;
    if (evt) {
      await pool.request()
        .input('appId', sql.UniqueIdentifier, id)
        .input('type', sql.NVarChar, evt)
        .input('actor', sql.NVarChar, email || 'Merchant')
        .input('details', sql.NVarChar, JSON.stringify(feedback_message ? { message: feedback_message } : {}))
        .query("INSERT INTO audit_log (ApplicationId, EventType, Actor, ActorRole, Details) VALUES (@appId, @type, @actor, 'merchant', @details)");
    }

    // Trigger internal emails
    // ... (keep your existing email logic here)
    // Trigger internal emails
    if (status === 'approved_by_merchant') {
      await sendEmail({ to: LEGAL_EMAIL, subject: "Agreement Approved", html: tmplLegalAgreementApproved(email) });
    } else if (status === 'feedback_given') {
      await sendEmail({ to: LEGAL_EMAIL, subject: "Agreement Feedback", html: tmplLegalFeedback(email, feedback_message) });
    }

    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to update agreement' });
  }
});

// Merchant downloads the EXACT agreement the Legal team generated (same file, same
// filename Agreement_<ShortName>.docx). Never regenerates — serves the latest version.
app.get('/api/merchant/agreement-download', requireMerchantAuth, async (req, res) => {
  const id = req.query.id;
  const email = req.user?.email;
  try {
    const pool = await poolPromise;
    const appRow = (await pool.request().input('id', sql.UniqueIdentifier, id)
      .query('SELECT Id, Email, BusinessName, ShortName FROM kyc_applications WHERE Id = @id')).recordset[0];
    if (!appRow) return res.status(404).send('Application not found.');
    if (email && appRow.Email && String(appRow.Email).toLowerCase() !== String(email).toLowerCase()) {
      return res.status(403).send('Forbidden.');
    }
    const row = (await pool.request().input('id', sql.UniqueIdentifier, id)
      .query('SELECT TOP 1 FilePath FROM agreement_versions WHERE ApplicationId = @id ORDER BY Version DESC')).recordset[0];
    if (!row || !row.FilePath) return res.status(404).send('Your agreement is not ready yet.');
    const abs = path.join(UPLOADS_BASE_DIR, row.FilePath);
    if (!fs.existsSync(abs)) return res.status(404).send('Agreement file missing on server.');
    const { agreementFileName } = await import('./kyc-integration/agreementService.js');
    res.download(abs, agreementFileName(appRow, 'docx'));
  } catch (err: any) {
    res.status(500).send('Error: ' + err.message);
  }
});

app.post('/api/request-go-live', requireMerchantAuth, async (req, res) => {
  const { id, integration_type, integration_details, callback_url, whitelist_ip, live_website_url } = req.body;
  try {
    const pool = await poolPromise;
    // Structured, per-type integration config (validated on the client; stored as JSON so
    // every consumer — admin/sales/legal — reads one authoritative field).
    let details: any = {};
    try { details = integration_details ? (typeof integration_details === 'string' ? JSON.parse(integration_details) : integration_details) : {}; } catch { details = {}; }
    // Back-compat: also populate the flat columns so older read paths keep working.
    const cb = details.callback_url || callback_url || '';
    const ips = Array.isArray(details.allowed_ips) ? details.allowed_ips.join(', ') : (whitelist_ip || '');
    const live = details.live_website_url || live_website_url || '';
    await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .input('type', sql.NVarChar, integration_type || '')
      .input('details', sql.NVarChar, JSON.stringify(details))
      .input('callback', sql.NVarChar, cb)
      .input('ip', sql.NVarChar, ips)
      .input('success', sql.NVarChar, live)
      .query(`
        UPDATE kyc_applications
        SET AgreementStatus = 'live_requested',
            GoLiveRequestedAt = GETDATE(),
            IntegrationType = @type,
            IntegrationDetails = @details,
            CallbackUrl = @callback,
            WhitelistIp = @ip,
            SuccessRedirectUrl = @success
        WHERE Id = @id
      `);

    // Audit trail (#5): human-readable integration submission record.
    const lines = (integration_type === 'api' || integration_type === 'pwa')
      ? [`Callback URL:\n${details.callback_url || ''}`, `Allowed IPs:\n${(details.allowed_ips || []).join('\n')}`]
      : [`Live Website:\n${details.live_website_url || ''}`];
    await insertAuditEventDirect(String(id), 'integration_submitted',
      { message: `Integration Details Submitted\n\nIntegration Type:\n${INTEGRATION_LABELS[integration_type] || integration_type}${lines.length ? '\n\n' + lines.join('\n\n') : ''}`, integration_type, details },
      (req as any).user?.email || 'Merchant', 'merchant');

    syncGoogle(String(id));   // Phase 5.1: integration details submitted → sheet
    await sendEmail({ to: ADMIN_EMAIL, subject: "Go-Live Requested", html: tmplGoLiveRequested(req.body) });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to request go-live' });
  }
});

// ==========================================
// 4. FILE UPLOAD ENDPOINT (Replacing Supabase)
// ==========================================

// Handles 'multipart/form-data' using Multer for resubmitted documents
app.post('/api/resubmit-documents', requireMerchantAuth, upload.any(), async (req, res) => {
  const { id, email } = req.body;
  const files = req.files as any[];
  
  try {
    saveUploadedFiles(id, files, true);
    
    const pool = await poolPromise;
    await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query("UPDATE kyc_applications SET Status = 'pending', DeclinedFields = '[]' WHERE Id = @id");

    // Phase 5.2: a resubmission may also correct UBO/POC and the new onboarding fields.
    // Old resubmit payloads (files only) send none of these, so nothing runs for them.
    const rUbos = parseArrayField(req.body.ubo).map((u: any) => ({
      name: u.name, cnic: u.cnic, email: u.email, phone: u.phone,
    }));
    const rPocs = parseArrayField(req.body.poc).map((p: any) => ({
      name: p.name, designation: p.designation, email: p.email, phone: p.phone,
    }));
    if (rUbos.length || rPocs.length) {
      const onboarding = await import('./kyc-integration/onboardingRepository.js');
      if (rUbos.length) await onboarding.replaceUbos(String(id), rUbos);
      if (rPocs.length) await onboarding.replacePocs(String(id), rPocs);
    }

    // Only the new scalar columns that are actually present in the payload are updated,
    // so an absent field is never nulled out.
    const scalarCols: Array<[string, any]> = [
      ['ShortName', req.body.short_name],
      // Preserve "absent field → skip" semantics: only resolve when the category was
      // actually re-sent, otherwise leave undefined so the existing value is untouched.
      ['NatureOfBusiness', (req.body.nature_of_business === undefined && req.body.nature_of_business_other === undefined)
        ? undefined
        : resolveNature(req.body.nature_of_business, req.body.nature_of_business_other)],
      ['NatureOfBusinessOther', req.body.nature_of_business_other],
      ['CompanyAgeBracket', req.body.company_age_bracket],
      ['GeographiesInvolved', req.body.geographies_involved],
      ['BusinessRelationship', req.body.business_relationship],
      ['HeadOfficeAddress', req.body.head_office_address],
      ['AnnualSales', req.body.annual_sales],
      ['MonthlySales', req.body.monthly_sales],
      ['AverageTransaction', req.body.average_transaction],
      ['Iban', req.body.iban],
      ['AccountTitle', req.body.account_title],
      ['BankName', req.body.bank_name],
      ['BranchName', req.body.branch_name],
      ['BranchCode', req.body.branch_code],
      ['DocumentContactEmail', req.body.document_contact_email],
      ['RegistrationAuthority', req.body.registration_authority],
      ['RegistrationNumber', req.body.registration_number],
      ['PlaceOfIncorporation', req.body.place_of_incorporation],
      ['OutletAddress', req.body.outlet_address],
    ];
    const present = scalarCols.filter(([, v]) => v !== undefined);
    if (present.length) {
      const upd = pool.request().input('id', sql.UniqueIdentifier, id);
      const sets: string[] = [];
      for (const [col, v] of present) {
        upd.input(col, sql.NVarChar, v === '' ? null : String(v));
        sets.push(`${col} = @${col}`);
      }
      await upd.query(`UPDATE kyc_applications SET ${sets.join(', ')} WHERE Id = @id`);
    }

    // Create an audit log entry for the resubmission
    const auditId = crypto.randomUUID();
    await pool.request()
      .input('auditId', sql.UniqueIdentifier, auditId)
      .input('appId', sql.UniqueIdentifier, id)
      .input('event', sql.NVarChar, 'documents_resubmitted')
      .input('actor', sql.NVarChar, email || 'Merchant')
      .input('role', sql.NVarChar, 'merchant')
      .input('details', sql.NVarChar, JSON.stringify({ files: files.map(f => f.fieldname) }))
      .query(`
        INSERT INTO audit_log (Id, ApplicationId, EventType, Actor, ActorRole, Details, CreatedAt)
        VALUES (@auditId, @appId, @event, @actor, @role, @details, GETDATE())
      `);
	  
    await sendEmail({ to: ADMIN_EMAIL, subject: "Document Resubmission", html: tmplAdminResub({ business_name: email }) });
    
    // Re-verify: the merchant replaced documents, so the previous verdict is stale.
    startVerification(String(id));
    syncGoogle(String(id));   // Phase 5.1: corrected-docs resubmission → sheet

    res.json({ success: true, filesUploaded: files?.length });
  } catch (err) {
    console.error('File Upload Error:', err);
    res.status(500).json({ error: 'Upload Failed' });
  }
});

// Merchant-facing notice recipients: the login email plus every document contact
// email. document_contact_email is comma-separated (a single address is just a
// one-element list — backward compatible). Deduped, case-insensitive; returns a
// comma-separated string that nodemailer accepts as multiple recipients.
function merchantRecipients(app: any): string {
  const docStr = app?.document_contact_email ?? app?.DocumentContactEmail ?? '';
  const emails = String(docStr).split(',').map((e: string) => e.trim()).filter(Boolean);
  if (app?.email) emails.unshift(String(app.email).trim());
  const seen = new Set<string>();
  const uniq = emails.filter((e) => { const k = e.toLowerCase(); if (!e || seen.has(k)) return false; seen.add(k); return true; });
  return uniq.join(', ');
}

// ==========================================
// 5. LEGACY NOTIFICATION ROUTE
// ==========================================
// This keeps your old logic alive in case other systems still post to it
app.post('/api/send-notification', async (req, res) => {
  try {
    const { type, app, declined_fields, feedback_message } = req.body;
    if (type === "new_application") await sendEmail({ to: ADMIN_EMAIL, subject: "New KYC", html: tmplAdminNew(app) });
    else if (type === "approved") await sendEmail({ to: merchantRecipients(app), subject: "Approved", html: tmplApproved(app) });
    else if (type === "declined") await sendEmail({ to: merchantRecipients(app), subject: "Action Required", html: tmplDeclined(app, declined_fields) });
    else if (type === "resubmission") await sendEmail({ to: ADMIN_EMAIL, subject: "Resubmission", html: tmplAdminResub(app) });
    else if (type === "agreement_approved") await sendEmail({ to: LEGAL_EMAIL, subject: "Agreement Approved", html: tmplLegalAgreementApproved(app.email) });
    else if (type === "agreement_feedback") await sendEmail({ to: LEGAL_EMAIL, subject: "Feedback", html: tmplLegalFeedback(app.email, feedback_message) });
    
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

app.post('/api/submit-kyc', requireMerchantAuth, upload.any(), async (req, res) => {
  const data = req.body;
  const files = req.files;

  // Accept new-schema key aliases alongside the legacy keys (backward compatible):
  // company_name -> BusinessName, website -> WebsiteUrl.
  const businessName = data.business_name || data.company_name;

  if (!data.email || !businessName) {
    return res.status(400).json({ error: 'Email and Business Name are required.' });
  }

  try {
    const pool = await poolPromise;

    // 1. Insert into KYC Applications Table
    const result = await pool.request()
      .input('Email', sql.NVarChar, data.email)
      .input('BusinessName', sql.NVarChar, businessName)
      .input('BusinessType', sql.NVarChar, data.business_type || '')
      .input('BusinessCategory', sql.NVarChar, data.business_category || '')
      .input('MonthlyVolume', sql.NVarChar, data.monthly_volume || '')
      .input('WebsiteUrl', sql.NVarChar, data.website_url || data.website || '')
      .input('ContactName', sql.NVarChar, data.contact_name || '')
      .input('Designation', sql.NVarChar, data.designation || '')
      .input('Phone', sql.NVarChar, data.phone || '')
      .input('Address', sql.NVarChar, data.address || '')
      .input('UboList', sql.NVarChar, data.ubo_list || '[]')
      .input('SettlementBankName', sql.NVarChar, data.settlement_bank_name || '')
      .input('SettlementAccountTitle', sql.NVarChar, data.settlement_account_title || '')
      .input('SettlementAccountNumber', sql.NVarChar, data.settlement_account_number || '')
      .input('FilerStatus', sql.NVarChar, data.filer_status || '')
      .input('GoodsOrServices', sql.NVarChar, data.goods_or_services || '')
      .input('NTN', sql.NVarChar, data.ntn || '')
      .input('MCCCode', sql.NVarChar, data.mcc_code || '')
      .input('DateOfIncorporation', sql.Date, data.date_of_incorporation || null)
      // Phase 5.2: new onboarding columns (migration 005). All NULLable / additive;
      // legacy columns above are still written so old payloads keep working.
      .input('ShortName', sql.NVarChar, data.short_name || null)
      // Store the RESOLVED category (custom text when "Others" is picked) so the literal
      // "Others" never persists; NatureOfBusinessOther keeps the raw free-text for record.
      .input('NatureOfBusiness', sql.NVarChar, resolveNature(data.nature_of_business, data.nature_of_business_other))
      .input('NatureOfBusinessOther', sql.NVarChar, data.nature_of_business_other || null)
      .input('CompanyAgeBracket', sql.NVarChar, data.company_age_bracket || null)
      .input('GeographiesInvolved', sql.NVarChar, data.geographies_involved || null)
      .input('BusinessRelationship', sql.NVarChar, data.business_relationship || null)
      .input('HeadOfficeAddress', sql.NVarChar, data.head_office_address || null)
      .input('AnnualSales', sql.Decimal(18, 2), toNum(data.annual_sales))
      // Monthly sales is DERIVED from annual sales (annual / 12) unless explicitly provided.
      .input('MonthlySales', sql.Decimal(18, 2),
        toNum(data.monthly_sales) ?? (toNum(data.annual_sales) != null
          ? Math.round((Number(toNum(data.annual_sales)) / 12) * 100) / 100 : null))
      .input('AverageTransaction', sql.Decimal(18, 2), toNum(data.average_transaction))
      .input('Iban', sql.NVarChar, data.iban || null)
      .input('AccountTitle', sql.NVarChar, data.account_title || null)
      .input('BankName', sql.NVarChar, data.bank_name || null)
      .input('BranchName', sql.NVarChar, data.branch_name || null)
      .input('BranchCode', sql.NVarChar, data.branch_code || null)
      .input('DocumentContactEmail', sql.NVarChar, data.document_contact_email || null)
      // Phase 5.3: reference-form parity. These columns already exist (migration 002),
      // so this is wiring only — no schema change.
      .input('RegistrationAuthority', sql.NVarChar, data.registration_authority || null)
      .input('RegistrationNumber', sql.NVarChar, data.registration_number || null)
      .input('PlaceOfIncorporation', sql.NVarChar, data.place_of_incorporation || null)
      .input('OutletAddress', sql.NVarChar, data.outlet_address || null)
      // Directors/partners roster (JSON) — Pvt/Public Ltd only; blank array otherwise.
      .input('DirectorsList', sql.NVarChar, JSON.stringify(parseArrayField(data.directors)))
      .input('Status', sql.NVarChar, 'pending')
      .query(`
        INSERT INTO kyc_applications
        (Email, BusinessName, BusinessType, BusinessCategory, MonthlyVolume, WebsiteUrl, ContactName, Designation, Phone, Address, UboList, SettlementBankName, SettlementAccountTitle, SettlementAccountNumber, FilerStatus, GoodsOrServices, NTN, MCCCode, DateOfIncorporation,
         ShortName, NatureOfBusiness, NatureOfBusinessOther, CompanyAgeBracket, GeographiesInvolved, BusinessRelationship, HeadOfficeAddress, AnnualSales, MonthlySales, AverageTransaction, Iban, AccountTitle, BankName, BranchName, BranchCode, DocumentContactEmail,
         RegistrationAuthority, RegistrationNumber, PlaceOfIncorporation, OutletAddress, DirectorsList,
         Status, CreatedAt)
        OUTPUT INSERTED.Id
        VALUES
        (@Email, @BusinessName, @BusinessType, @BusinessCategory, @MonthlyVolume, @WebsiteUrl, @ContactName, @Designation, @Phone, @Address, @UboList, @SettlementBankName, @SettlementAccountTitle, @SettlementAccountNumber, @FilerStatus, @GoodsOrServices, @NTN, @MCCCode, @DateOfIncorporation,
         @ShortName, @NatureOfBusiness, @NatureOfBusinessOther, @CompanyAgeBracket, @GeographiesInvolved, @BusinessRelationship, @HeadOfficeAddress, @AnnualSales, @MonthlySales, @AverageTransaction, @Iban, @AccountTitle, @BankName, @BranchName, @BranchCode, @DocumentContactEmail,
         @RegistrationAuthority, @RegistrationNumber, @PlaceOfIncorporation, @OutletAddress, @DirectorsList,
         @Status, GETDATE())
      `);

    // Extract the exact ID generated by SQL Server
    const newId = result.recordset[0].Id;

    // Save files locally under uploads/<newId>/
    saveUploadedFiles(String(newId), files as any[]);

    // Phase 5.2: persist multi-UBO / multi-POC into the optimized tables (source of
    // truth going forward). The legacy UboList / ContactName columns are still written
    // above, so nothing that reads the old shape breaks.
    const ubos = parseArrayField(data.ubo).map((u: any) => ({
      name: u.name, cnic: u.cnic, email: u.email, phone: u.phone,
    }));
    const pocs = parseArrayField(data.poc).map((p: any) => ({
      name: p.name, designation: p.designation, email: p.email, phone: p.phone,
    }));
    if (ubos.length || pocs.length) {
      const onboarding = await import('./kyc-integration/onboardingRepository.js');
      if (ubos.length) await onboarding.replaceUbos(String(newId), ubos);
      if (pocs.length) await onboarding.replacePocs(String(newId), pocs);
    }

    // 2. Log it in your audit_log table (THIS IS THE UPDATED BULLETPROOF SECTION)
    await pool.request()
      .input('app_id', sql.UniqueIdentifier, newId)
      .input('event', sql.NVarChar, 'kyc_submitted')
      .input('actor', sql.NVarChar, data.email || 'system_merchant') 
      .input('role', sql.NVarChar, 'merchant')
      .input('details', sql.NVarChar, '{}')
      .query(`
        INSERT INTO audit_log 
        (ApplicationId, EventType, Actor, ActorRole, Details, CreatedAt) 
        VALUES 
        (@app_id, @event, @actor, @role, @details, GETDATE())
      `);

    // Fire-and-forget: a multi-document run takes minutes, far longer than an
    // HTTP request should wait. The merchant gets their confirmation immediately.
    startVerification(String(newId));
    syncGoogle(String(newId));   // Phase 5.1: create/update the sheet row on submit

    res.json({ success: true, applicationId: newId, totalFilesReceived: files?.length });
  } catch (err) {
    console.error('Submit KYC Error:', err);
    res.status(500).json({ error: err.message || JSON.stringify(err) }); 
  }
});
// ============================================================================
// CLEAN REST API ENDPOINTS FOR ADMIN PORTAL
// ============================================================================

// Helper to verify and decode token from request headers
function getAdminFromToken(req: any) {
  const authHeader = req.headers.authorization || req.headers.Authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    try {
      return jwt.verify(token, JWT_SECRET) as any;
    } catch {
      return null;
    }
  }
  return null;
}

// Middleware for Admin auth
function requireAdminAuth(req: any, res: any, next: any) {
  const decoded = getAdminFromToken(req);
  if (!decoded) return res.status(401).json({ error: 'Unauthorized' });
  req.admin = decoded;
  next();
}

// Restrict a workflow action to specific roles. 'admin' is always allowed as a
// superuser. Must be chained AFTER requireAdminAuth (reads req.admin.role, which
// is baked into the JWT at login). Enforces WHAT a role may do; it never hides data.
function requireRole(...roles: string[]) {
  return (req: any, res: any, next: any) => {
    const role = req.admin?.role || 'admin';
    if (role === 'admin' || roles.includes(role)) return next();
    return res.status(403).json({ error: `Forbidden: this action requires role ${roles.join(' or ')}` });
  };
}

// ── DEV/DEMO helper (gated) ──────────────────────────────────────────────────
// When DEV_AUTH_HELPERS=true, the merchant KYC form can obtain a session without a
// token in the URL. This mints only a low-privilege MERCHANT token (lets you submit
// a KYC application — the same thing the public form does). Returns 404 when the
// flag is off. Never mints admin/role tokens.
const DEV_AUTH_HELPERS = process.env.DEV_AUTH_HELPERS === 'true';
app.get('/api/dev/merchant-token', (_req, res) => {
  if (!DEV_AUTH_HELPERS) return res.status(404).json({ error: 'Not found' });
  const email = `demo-${Date.now()}@swich.local`;
  const token = jwt.sign({ email, purpose: 'merchant-auth', type: 'merchant-session' }, JWT_SECRET, { expiresIn: '7d' });
  res.json({ token, email });
});

// 1. Login
// ── Phase 3: user activity + system logging (activity_log) ────────────────────
// Integration types (Agreement/Integration workflow). 'api' & 'pwa' kept for back-compat.
const INTEGRATION_LABELS: Record<string, string> = {
  api: 'Direct API', pwa: 'PWA', woocommerce: 'WooCommerce', wordpress: 'WordPress',
  shopify_custom: 'Shopify - Custom', shopify_unumpay: 'Shopify - UnumPay',
  shopify: 'Shopify',
};

function clientIp(req: any): string | null {
  const xf = req?.headers?.['x-forwarded-for'];
  const raw = (Array.isArray(xf) ? xf[0] : String(xf || '').split(',')[0]).trim()
    || req?.ip || req?.socket?.remoteAddress || null;
  return raw ? String(raw).replace(/^::ffff:/, '') : null;
}
// Append a row to activity_log. Fire-and-forget — never blocks or fails a request.
async function recordActivity(req: any, action: string,
  opts: { applicationId?: string | null; details?: any; kind?: string; actor?: string; role?: string } = {}) {
  try {
    const pool = await poolPromise;
    await pool.request()
      .input('Id', sql.UniqueIdentifier, crypto.randomUUID())
      .input('Kind', sql.NVarChar, opts.kind || 'user')
      .input('Actor', sql.NVarChar, opts.actor || req?.admin?.email || 'System')
      .input('ActorRole', sql.NVarChar, opts.role || req?.admin?.role || null)
      .input('Action', sql.NVarChar, action)
      .input('ApplicationId', sql.UniqueIdentifier, opts.applicationId || null)
      .input('Details', sql.NVarChar, JSON.stringify(opts.details || {}))
      .input('IpAddress', sql.NVarChar, clientIp(req))
      .query(`INSERT INTO activity_log (Id, Kind, Actor, ActorRole, Action, ApplicationId, Details, IpAddress, CreatedAt)
              VALUES (@Id, @Kind, @Actor, @ActorRole, @Action, @ApplicationId, @Details, @IpAddress, GETDATE())`);
  } catch (e: any) {
    console.error('[activity] record failed:', e?.message || e);
  }
}

// Agreement gate: true once the merchant has approved the draft (or moved past it).
// Authoritative server-side check — the frontend gate alone is trivially bypassable.
const AGREEMENT_POST_APPROVAL = ['approved_by_merchant', 'dispatched', 'signed_uploaded', 'live_requested', 'live'];
async function merchantApprovedAgreement(pool: any, id: string): Promise<boolean> {
  const row = (await pool.request().input('id', sql.UniqueIdentifier, id)
    .query('SELECT AgreementStatus FROM kyc_applications WHERE Id = @id')).recordset[0];
  return !!row && AGREEMENT_POST_APPROVAL.includes(String(row.AgreementStatus || ''));
}

// Write an audit_log milestone directly (used by server-side workflow steps such as
// auto agreement generation and integration submission). Fire-and-forget.
async function insertAuditEventDirect(applicationId: string, eventType: string, details: any, actor = 'System', role = 'system') {
  try {
    const pool = await poolPromise;
    await pool.request()
      .input('id', sql.UniqueIdentifier, crypto.randomUUID())
      .input('appId', sql.UniqueIdentifier, applicationId)
      .input('event', sql.NVarChar, eventType)
      .input('actor', sql.NVarChar, actor)
      .input('role', sql.NVarChar, role)
      .input('details', sql.NVarChar, JSON.stringify(details || {}))
      .query(`INSERT INTO audit_log (Id, ApplicationId, EventType, Actor, ActorRole, Details, CreatedAt)
              VALUES (@id, @appId, @event, @actor, @role, @details, GETDATE())`);
  } catch (e: any) {
    console.error(`[audit] ${eventType} insert failed:`, e?.message || e);
  }
}

app.post('/api/admin/login', async (req, res) => {
  const { email, password } = req.body;
  try {
    const pool = await poolPromise;
    const userResult = await pool.request()
      .input('email', sql.NVarChar, email)
      .query('SELECT * FROM admin_users WHERE Email = @email');
    
    if (userResult.recordset.length === 0) {
      return res.status(400).json({ error: 'User does not exist' });
    }
    
    const user = userResult.recordset[0];
    if (user.Password !== password) {
      return res.status(400).json({ error: 'Invalid credentials' });
    }
    
    const roleResult = await pool.request()
      .input('userId', sql.UniqueIdentifier, user.Id)
      .query('SELECT Role FROM user_roles WHERE UserId = @userId');
    
    const role = roleResult.recordset[0]?.Role || 'admin';
    
    const accessToken = jwt.sign({ sub: user.Id, email: user.Email, role }, JWT_SECRET, { expiresIn: '8h' });

    recordActivity(req, 'login', { actor: user.Email, role });
    res.json({
      access_token: accessToken,
      token_type: 'bearer',
      user: { id: user.Id, email: user.Email, role }
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Fetch User Roles
app.get('/api/admin/user_roles', requireAdminAuth, async (req, res) => {
  const userId = req.query.user_id;
  try {
    const pool = await poolPromise;
    const request = pool.request();
    let query = 'SELECT * FROM user_roles';
    if (userId) {
      query += ' WHERE UserId = @userId';
      request.input('userId', sql.UniqueIdentifier, userId);
    }
    const result = await request.query(query);
    const roles = result.recordset.map(r => ({
      id: r.Id,
      user_id: r.UserId,
      role: r.Role,
      created_at: r.CreatedAt
    }));
    res.json(roles);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Fetch Applications
app.get('/api/admin/kyc_applications', requireAdminAuth, async (req, res) => {
  try {
    const pool = await poolPromise;
    const result = await pool.request().query('SELECT * FROM kyc_applications ORDER BY CreatedAt DESC');

    // Phase 5.2: fetch every live UBO/POC in two queries and group in memory (avoids an
    // N+1 across the application list). Grouped by ApplicationId, preserving Position.
    const uboAll = await pool.request().query(
      'SELECT * FROM dbo.kyc_ubo WHERE DeletedAt IS NULL ORDER BY Position, CreatedAt');
    const pocAll = await pool.request().query(
      'SELECT * FROM dbo.kyc_poc WHERE DeletedAt IS NULL ORDER BY Position, CreatedAt');
    const groupByApp = (rows: any[]) => {
      const m = new Map<string, any[]>();
      for (const row of rows) {
        const k = String(row.ApplicationId);
        if (!m.has(k)) m.set(k, []);
        m.get(k)!.push(row);
      }
      return m;
    };
    const uboByApp = groupByApp(uboAll.recordset);
    const pocByApp = groupByApp(pocAll.recordset);

    const apps = result.recordset.map(r => ({
      id: r.Id,
      email: r.Email,
      business_name: r.BusinessName,
      business_type: r.BusinessType,
      business_category: r.BusinessCategory,
      monthly_volume: r.MonthlyVolume,
      website_url: r.WebsiteUrl,
      contact_name: r.ContactName,
      designation: r.Designation,
      phone: r.Phone,
      address: r.Address,
      ubo_list: safeJsonParse(r.UboList),
      settlement_bank_name: r.SettlementBankName,
      settlement_account_title: r.SettlementAccountTitle,
      settlement_account_number: r.SettlementAccountNumber,
      filer_status: r.FilerStatus,
      goods_or_services: r.GoodsOrServices,
      ntn: r.NTN,
      mcc_code: r.MCCCode,
      date_of_incorporation: r.DateOfIncorporation,
      status: r.Status,
      // Automated verification state — required by the admin live-refresh so the open
      // merchant's detail re-renders when a background verify() completes (previously
      // absent, which is why real-time updates never reached the open merchant).
      verification_status: r.VerificationStatus || null,
      verification_confidence: r.VerificationConfidence ?? null,
      verified_at: r.VerifiedAt || null,
      created_at: r.CreatedAt,
      agreement_status: r.AgreementStatus || 'not_started',
      agreement_version: r.AgreementVersion || null,
      agreement_generated_at: r.AgreementGeneratedAt || null,
      agreement_generated_by: r.AgreementGeneratedBy || null,
      agreement_feedback: safeJsonParse(r.AgreementFeedback),
      declined_fields: safeJsonParse(r.DeclinedFields),
      integration_type: r.IntegrationType || '',
      integration_details: safeJsonParse(r.IntegrationDetails, null),
      callback_url: r.CallbackUrl || '',
      whitelist_ip: r.WhitelistIp || '',
      live_website_url: r.SuccessRedirectUrl || '',
      // Directors/partners roster (JSON [{name,cnic,position}]) — so admin/legal can see it.
      directors: safeJsonParse(r.DirectorsList, []),
      activated_by: r.ActivatedBy || '',
      activated_at: r.ActivatedAt || null,
      drive_folder_url: r.DriveFolderUrl || '',
      drive_folder_id: r.DriveFolderId || '',
      reviewer_notes: r.ReviewerNotes || '',
      reviewed_at: r.ReviewedAt,
      reviewed_by: r.ReviewedBy,
      tracking_link: r.TrackingLink || '',
      legal_draft_path: r.LegalDraftPath || '',
      signed_agreement_path: r.SignedAgreementPath || '',
      // Phase 5.2 additive fields (migration 005)
      short_name: r.ShortName,
      nature_of_business: r.NatureOfBusiness,
      nature_of_business_other: r.NatureOfBusinessOther,
      company_age_bracket: r.CompanyAgeBracket,
      geographies_involved: r.GeographiesInvolved,
      business_relationship: r.BusinessRelationship,
      head_office_address: r.HeadOfficeAddress,
      annual_sales: r.AnnualSales,
      monthly_sales: r.MonthlySales,
      average_transaction: r.AverageTransaction,
      iban: r.Iban,
      account_title: r.AccountTitle,
      bank_name: r.BankName,
      branch_name: r.BranchName,
      branch_code: r.BranchCode,
      document_contact_email: r.DocumentContactEmail,
      registration_authority: r.RegistrationAuthority,
      registration_number: r.RegistrationNumber,
      place_of_incorporation: r.PlaceOfIncorporation,
      outlet_address: r.OutletAddress,
      ubos: uboListWithFallback(uboByApp.get(String(r.Id)) || [], r),
      pocs: pocListWithFallback(pocByApp.get(String(r.Id)) || [], r)
    }));
    res.json(apps);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 3.1 Fetch Single Application
app.get('/api/admin/kyc_applications/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  recordActivity(req, 'merchant_viewed', { applicationId: id });
  try {
    const pool = await poolPromise;
    const result = await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query('SELECT * FROM kyc_applications WHERE Id = @id');
    
    if (result.recordset.length === 0) {
      return res.json([]);
    }
    
    const r = result.recordset[0];

    // Phase 5.2 dual-read: the kyc_ubo / kyc_poc tables are the source of truth; the
    // legacy ubo_list JSON is still returned below as a fallback for older records.
    const onboarding = await import('./kyc-integration/onboardingRepository.js');
    const ubos = await onboarding.listUbos(String(id));
    const pocs = await onboarding.listPocs(String(id));

    const app = {
      id: r.Id,
      email: r.Email,
      business_name: r.BusinessName,
      business_type: r.BusinessType,
      business_category: r.BusinessCategory,
      monthly_volume: r.MonthlyVolume,
      website_url: r.WebsiteUrl,
      contact_name: r.ContactName,
      designation: r.Designation,
      phone: r.Phone,
      address: r.Address,
      ubo_list: safeJsonParse(r.UboList),
      settlement_bank_name: r.SettlementBankName,
      settlement_account_title: r.SettlementAccountTitle,
      settlement_account_number: r.SettlementAccountNumber,
      filer_status: r.FilerStatus,
      goods_or_services: r.GoodsOrServices,
      ntn: r.NTN,
      mcc_code: r.MCCCode,
      date_of_incorporation: r.DateOfIncorporation,
      status: r.Status,
      // Automated verification state — required by the admin live-refresh so the open
      // merchant's detail re-renders when a background verify() completes (previously
      // absent, which is why real-time updates never reached the open merchant).
      verification_status: r.VerificationStatus || null,
      verification_confidence: r.VerificationConfidence ?? null,
      verified_at: r.VerifiedAt || null,
      created_at: r.CreatedAt,
      agreement_status: r.AgreementStatus || 'not_started',
      agreement_version: r.AgreementVersion || null,
      agreement_generated_at: r.AgreementGeneratedAt || null,
      agreement_generated_by: r.AgreementGeneratedBy || null,
      agreement_feedback: safeJsonParse(r.AgreementFeedback),
      declined_fields: safeJsonParse(r.DeclinedFields),
      integration_type: r.IntegrationType || '',
      integration_details: safeJsonParse(r.IntegrationDetails, null),
      callback_url: r.CallbackUrl || '',
      whitelist_ip: r.WhitelistIp || '',
      live_website_url: r.SuccessRedirectUrl || '',
      // Directors/partners roster (JSON [{name,cnic,position}]) — so admin/legal can see it.
      directors: safeJsonParse(r.DirectorsList, []),
      activated_by: r.ActivatedBy || '',
      activated_at: r.ActivatedAt || null,
      drive_folder_url: r.DriveFolderUrl || '',
      drive_folder_id: r.DriveFolderId || '',
      reviewer_notes: r.ReviewerNotes || '',
      reviewed_at: r.ReviewedAt,
      reviewed_by: r.ReviewedBy,
      tracking_link: r.TrackingLink || '',
      legal_draft_path: r.LegalDraftPath || '',
      signed_agreement_path: r.SignedAgreementPath || '',
      // Phase 5.2 additive fields (migration 005)
      short_name: r.ShortName,
      nature_of_business: r.NatureOfBusiness,
      nature_of_business_other: r.NatureOfBusinessOther,
      company_age_bracket: r.CompanyAgeBracket,
      geographies_involved: r.GeographiesInvolved,
      business_relationship: r.BusinessRelationship,
      head_office_address: r.HeadOfficeAddress,
      annual_sales: r.AnnualSales,
      monthly_sales: r.MonthlySales,
      average_transaction: r.AverageTransaction,
      iban: r.Iban,
      account_title: r.AccountTitle,
      bank_name: r.BankName,
      branch_name: r.BranchName,
      branch_code: r.BranchCode,
      document_contact_email: r.DocumentContactEmail,
      registration_authority: r.RegistrationAuthority,
      registration_number: r.RegistrationNumber,
      place_of_incorporation: r.PlaceOfIncorporation,
      outlet_address: r.OutletAddress,
      ubos: uboListWithFallback(ubos, r),
      pocs: pocListWithFallback(pocs, r)
    };

    res.json([app]); // Return as an array to match frontend expectation
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 3b. Verification result for an application: the latest run plus the fields the
// engine read out of each document. Feeds the admin OCR extraction log.
app.get('/api/admin/kyc_applications/:id/verification', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const pool = await poolPromise;

    const runResult = await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query(`SELECT TOP 1 * FROM kyc_verification_runs WHERE ApplicationId = @id ORDER BY StartedAt DESC`);

    if (!runResult.recordset.length) {
      return res.json({ status: 'not_run', run: null, documents: [], fields: [] });
    }
    const run = runResult.recordset[0];

    const [docs, fields] = await Promise.all([
      pool.request().input('id', sql.UniqueIdentifier, id).query(`
        WITH ranked AS (
          SELECT Id, Slot, DocumentType, FileName, OcrStatus, OcrConfidence, OcrMs, Version,
                 ROW_NUMBER() OVER (PARTITION BY Slot ORDER BY Version DESC) AS rn
          FROM kyc_documents WHERE ApplicationId = @id AND DeletedAt IS NULL
        )
        SELECT Id, Slot, DocumentType, FileName, OcrStatus, OcrConfidence, OcrMs, Version
        FROM ranked WHERE rn = 1 ORDER BY Slot`),
      pool.request().input('runId', sql.UniqueIdentifier, run.Id).query(`
        SELECT DocumentName, FieldName, OcrValue, Confidence, ExtractionMethod, PageNumber
        FROM kyc_ocr_results WHERE VerificationRunId = @runId ORDER BY FieldName`),
    ]);

    res.json({
      status: run.Status,
      run: {
        id: run.Id,
        status: run.Status,
        confidence: run.Confidence,
        reason: run.Reason,
        technical_reason: run.TechnicalReason,
        started_at: run.StartedAt,
        completed_at: run.CompletedAt,
        duration_ms: run.DurationMs,
        ai_model: run.AiModel,
        ocr_engine: run.OcrEngine,
        result: safeJsonParse(run.Result, {}),
      },
      documents: docs.recordset,
      fields: fields.recordset,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 3c. Re-run verification by hand — after a reviewer replaces a document, or once
// a failed dependency (Ollama, the OCR venv) has been fixed.
app.post('/api/admin/kyc_applications/:id/verify', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const pool = await poolPromise;
    const exists = await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query('SELECT Id FROM kyc_applications WHERE Id = @id');
    if (!exists.recordset.length) return res.status(404).json({ error: 'Application not found' });

    startVerification(id);
    res.status(202).json({ success: true, status: 'queued' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Fire the Google Apps Script sync without blocking. Safe to call anywhere: it is a
// no-op unless GOOGLE_SYNC_ENABLED is on, and it never throws into the caller.
async function syncGoogle(applicationId: string) {
  try {
    const { config } = await import('./kyc-integration/config.js');
    if (!config.sync.enabled) return;
    const { syncApplicationInBackground } = await import('./kyc-integration/googleSync.js');
    syncApplicationInBackground(applicationId);
  } catch (err: any) {
    console.error(`[google] could not start sync for ${applicationId}:`, err?.message || err);
  }
}

// 3d. Manually retry the Google Apps Script sync for an application — after an
// outage, or once GOOGLE_SCRIPT_URL is configured. 400 when sync is disabled.
app.post('/api/admin/kyc_applications/:id/google-sync', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const pool = await poolPromise;
    const result = await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query('SELECT Id FROM kyc_applications WHERE Id = @id');
    if (!result.recordset.length) return res.status(404).json({ error: 'Application not found' });

    const { config } = await import('./kyc-integration/config.js');
    if (!config.sync.enabled) {
      return res.status(400).json({ error: 'Google sync is disabled (GOOGLE_SYNC_ENABLED=false).' });
    }
    await syncGoogle(id);
    res.status(202).json({ success: true, status: 'queued' });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 4. Update Application
app.patch('/api/admin/kyc_applications/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  const data = req.body;
  // KYC approve/decline is a KYC-reviewer action: only a KYC reviewer (the 'kyc' role)
  // or an admin super-user may change the human workflow Status to approved/declined.
  // Legal/sales flows touch other columns (agreement_status, etc.) and are unaffected.
  if (data.status === 'approved' || data.status === 'declined') {
    const role = req.admin?.role || 'admin';
    if (role !== 'admin' && role !== 'kyc') {
      return res.status(403).json({ error: 'Forbidden: only a KYC reviewer may approve or decline an application' });
    }
  }
  try {
    const pool = await poolPromise;
    const request = pool.request().input('id', sql.UniqueIdentifier, id);

    const sets: string[] = [];
    if (data.status !== undefined) {
      sets.push('Status = @status');
      request.input('status', sql.NVarChar, data.status);
    }
    if (data.declined_fields !== undefined) {
      sets.push('DeclinedFields = @declined_fields');
      request.input('declined_fields', sql.NVarChar, JSON.stringify(data.declined_fields));
    }
    if (data.reviewer_notes !== undefined) {
      sets.push('ReviewerNotes = @reviewer_notes');
      request.input('reviewer_notes', sql.NVarChar, data.reviewer_notes);
    }
    if (data.reviewed_at !== undefined) {
      sets.push('ReviewedAt = GETDATE()');
    }
    if (data.reviewed_by !== undefined) {
      sets.push('ReviewedBy = @reviewed_by');
      request.input('reviewed_by', sql.NVarChar, data.reviewed_by);
    }
    if (data.agreement_status !== undefined) {
      sets.push('AgreementStatus = @agreement_status');
      request.input('agreement_status', sql.NVarChar, data.agreement_status);
      // Account Creation: record WHO marked the merchant live and WHEN (authoritative,
      // server-side — not reliant on the client audit event).
      if (data.agreement_status === 'live') {
        sets.push('ActivatedBy = @activated_by');
        sets.push('ActivatedAt = SYSUTCDATETIME()');
        request.input('activated_by', sql.NVarChar, req.admin?.email || 'Admin');
      }
    }
    if (data.agreement_feedback !== undefined) {
      sets.push('AgreementFeedback = @agreement_feedback');
      request.input('agreement_feedback', sql.NVarChar, data.agreement_feedback);
    }
    if (data.tracking_link !== undefined) {
      sets.push('TrackingLink = @tracking_link');
      request.input('tracking_link', sql.NVarChar, data.tracking_link);
    }
    if (data.legal_draft_path !== undefined) {
      sets.push('LegalDraftPath = @legal_draft_path');
      request.input('legal_draft_path', sql.NVarChar, data.legal_draft_path);
    }
    if (data.signed_agreement_path !== undefined) {
      sets.push('SignedAgreementPath = @signed_agreement_path');
      request.input('signed_agreement_path', sql.NVarChar, data.signed_agreement_path);
    }
    
    if (sets.length === 0) return res.json({ success: true });

    await request.query(`UPDATE kyc_applications SET ${sets.join(', ')} WHERE Id = @id`);
    res.json({ success: true });

    // Activity trail (#4): record the meaningful action behind this PATCH.
    const act = data.status === 'approved' ? 'approved'
      : data.status === 'declined' ? 'rejected'
      : data.agreement_status ? 'agreement_status_changed'
      : 'merchant_edited';
    recordActivity(req, act, { applicationId: id, details: { status: data.status, agreement_status: data.agreement_status } });

    // Live Google Sheet sync (Phase 5.1): mirror EVERY workflow change (status, decline,
    // reviewer notes, agreement status, tracking, mark-live, …) so the sheet always holds
    // the latest state. Fire-and-forget; no-op unless a Google flag is on.
    syncGoogle(id);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Export every UBO of one application as a single .xlsx (shortname_ubo_details.xlsx).
// Any authenticated reviewer may export — it's the same UBO data already shown in the panel.
app.get('/api/admin/kyc_applications/:id/ubo-export', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const pool = await poolPromise;
    const appRow = (await pool.request().input('id', sql.UniqueIdentifier, id)
      .query('SELECT ShortName, BusinessName FROM kyc_applications WHERE Id = @id')).recordset[0];
    if (!appRow) return res.status(404).json({ error: 'Application not found' });

    const onboarding = await import('./kyc-integration/onboardingRepository.js');
    const ubos = await onboarding.listUbos(String(id));                 // all UBOs, ordered by Position
    const { buildUboXlsx, uboExportFileName } = await import('./kyc-integration/uboExcel.js');

    const shortName = appRow.ShortName || appRow.BusinessName || 'merchant';
    const buf = buildUboXlsx(shortName, ubos);
    const fileName = uboExportFileName(shortName);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.send(buf);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 5. Fetch Sales Submissions
app.get('/api/admin/sales_submissions', requireAdminAuth, async (req, res) => {
  try {
    const pool = await poolPromise;
    const result = await pool.request().query('SELECT * FROM sales_submissions ORDER BY SubmittedAt DESC');
    const subs = result.recordset.map(r => ({
      id: r.Id,
      application_id: r.ApplicationId,
      settlement_time: r.SettlementTime,
      sales_poc: r.SalesPoc,
      channels: safeJsonParse(r.Channels),
      status: r.Status,
      submitted_by: r.SubmittedBy,
      submitted_at: r.SubmittedAt,
      reviewed_by: r.ReviewedBy,
      reviewed_at: r.ReviewedAt,
      rejection_comment: r.RejectionComment,
      notes: r.Notes || ''
    }));
    res.json(subs);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Submit Sales Submission
app.post('/api/admin/sales_submissions', requireAdminAuth, requireRole('sales'), async (req, res) => {
  const data = req.body;
  try {
    const pool = await poolPromise;
    await pool.request()
      .input('appId', sql.UniqueIdentifier, data.application_id)
      .input('settlement', sql.NVarChar, data.settlement_time || '')
      .input('poc', sql.NVarChar, data.sales_poc || '')
      .input('channels', sql.NVarChar, JSON.stringify(data.channels || []))
      .input('status', sql.NVarChar, data.status || 'pending')
      .input('by', sql.NVarChar, data.submitted_by || '')
      .input('notes', sql.NVarChar, data.notes || '')
      .query(`
        INSERT INTO sales_submissions (ApplicationId, SettlementTime, SalesPoc, Channels, Status, SubmittedBy, SubmittedAt, Notes)
        VALUES (@appId, @settlement, @poc, @channels, @status, @by, GETDATE(), @notes)
      `);
    if (data.application_id) syncGoogle(String(data.application_id));   // Phase 5.1: sales submit → sheet
    res.status(201).json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Update Sales Submission
app.patch('/api/admin/sales_submissions/:id', requireAdminAuth, requireRole('sales_head'), async (req, res) => {
  const { id } = req.params;
  const data = req.body;
  try {
    const pool = await poolPromise;
    // Id is a UNIQUEIDENTIFIER (GUID) — must be bound as such, not parsed as an Int
    // (the old sql.Int/parseInt bind never matched a row, so approve/reject no-opped).
    const request = pool.request().input('id', sql.UniqueIdentifier, id);
    
    const sets: string[] = [];
    if (data.status !== undefined) {
      sets.push('Status = @status');
      request.input('status', sql.NVarChar, data.status);
    }
    if (data.settlement_time !== undefined) {
      sets.push('SettlementTime = @settlement');
      request.input('settlement', sql.NVarChar, data.settlement_time);
    }
    if (data.sales_poc !== undefined) {
      sets.push('SalesPoc = @poc');
      request.input('poc', sql.NVarChar, data.sales_poc);
    }
    if (data.channels !== undefined) {
      sets.push('Channels = @channels');
      request.input('channels', sql.NVarChar, JSON.stringify(data.channels));
    }
    if (data.reviewed_by !== undefined) {
      sets.push('ReviewedBy = @reviewed_by');
      request.input('reviewed_by', sql.NVarChar, data.reviewed_by);
      sets.push('ReviewedAt = GETDATE()');
    }
    if (data.rejection_comment !== undefined) {
      sets.push('RejectionComment = @comment');
      request.input('comment', sql.NVarChar, data.rejection_comment);
    }
    if (data.notes !== undefined) {
      sets.push('Notes = @notes');
      request.input('notes', sql.NVarChar, data.notes);
    }
    
    if (sets.length === 0) return res.json({ success: true });
    await request.query(`UPDATE sales_submissions SET ${sets.join(', ')} WHERE Id = @id`);
    res.json({ success: true });

    const appId = (await pool.request().input('id', sql.UniqueIdentifier, id)
      .query('SELECT ApplicationId FROM sales_submissions WHERE Id = @id')).recordset[0]?.ApplicationId;
    if (appId) {
      const sAppId = String(appId);
      const by = req.admin?.email || 'Sales Head';
      const role = req.admin?.role || 'sales_head';

      // Phase 5.1 #2: audit Sales-Head field edits. (The client already logs approve /
      // reject; a status-less PATCH is a pure edit to MDR/services/rates/settlement/notes
      // — inheriting all Sales permissions — and must leave its own audit trail.)
      if (data.status === undefined) {
        const edited: string[] = [];
        if (data.settlement_time !== undefined) edited.push('settlement details');
        if (data.sales_poc !== undefined) edited.push('sales POC');
        if (data.channels !== undefined) edited.push('services / MDR / rates');
        if (data.rejection_comment !== undefined || data.notes !== undefined) edited.push('notes');
        if (edited.length) {
          await insertAuditEventDirect(sAppId, 'sales_head_edited',
            { message: `Sales Head edited: ${edited.join(', ')}.`, fields: edited }, by, role);
          recordActivity(req, 'sales_head_edited', { applicationId: sAppId, details: { fields: edited } });
        }
      }

      // Phase 5.1 #1: the Google Sheet reflects EVERY sales-head action (edit/approve/
      // reject/return). Reject only changes the sales row's status (→ back to the Sales
      // queue via STAGE_CONFIG); it never declines the KYC application.
      syncGoogle(sAppId);

      // Agreement workflow: on Sales Head APPROVAL, auto-generate the merchant agreement
      // (forward-only) → 'draft_generated' so the merchant sees Download/Approve/Feedback.
      if (data.status === 'approved') {
        (async () => {
          try {
            const r = await generateAgreementForApp(pool, sAppId, by);
            await insertAuditEventDirect(sAppId, 'agreement_generated',
              { message: `Agreement draft v${r.version} auto-generated on Sales Head approval.`, version: r.version, auto: true }, by, role);
            recordActivity(req, 'agreement_generated', { applicationId: sAppId, details: { version: r.version, auto: true } });
            syncGoogle(sAppId);   // Phase 5.1: re-sync AFTER auto-generation so draft_generated + version reach the sheet (the sync above ran before generation)
          } catch (e: any) {
            console.error('[agreement] auto-generate on sales-head approval failed:', e?.message || e);
          }
        })();
      }
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 6. Audit Logs
app.get('/api/admin/audit_log', requireAdminAuth, async (req, res) => {
  const appId = req.query.application_id;
  try {
    const pool = await poolPromise;
    const request = pool.request();
    let query = 'SELECT * FROM audit_log';
    if (appId) {
      query += ' WHERE ApplicationId = @appId';
      request.input('appId', sql.UniqueIdentifier, appId);
    }
    query += ' ORDER BY CreatedAt ASC';
    const result = await request.query(query);
    const logs = result.recordset.map(r => ({
      id: r.Id,
      application_id: r.ApplicationId,
      event_type: r.EventType,
      actor: r.Actor,
      actor_role: r.ActorRole,
      details: safeJsonParse(r.Details, {}),
      created_at: r.CreatedAt
    }));
    res.json(logs);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/audit_log', requireAdminAuth, async (req, res) => {
  const data = req.body;
  try {
    const pool = await poolPromise;
    const newId = crypto.randomUUID();
    await pool.request()
      .input('id', sql.UniqueIdentifier, newId)
      .input('appId', sql.UniqueIdentifier, data.application_id)
      .input('event', sql.NVarChar, data.event_type)
      .input('actor', sql.NVarChar, data.actor || 'Admin')
      .input('role', sql.NVarChar, data.actor_role || 'admin')
      .input('details', sql.NVarChar, JSON.stringify(data.details || {}))
      .query(`
        INSERT INTO audit_log (Id, ApplicationId, EventType, Actor, ActorRole, Details, CreatedAt)
        VALUES (@id, @appId, @event, @actor, @role, @details, GETDATE())
      `);
    res.status(201).json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Phase 3 #4 + #14 — searchable stream of user actions ('user') and system events
// ('system' incl. failures). Admin-only. Filter by ?kind= and ?search=.
app.get('/api/admin/activity_log', requireAdminAuth, async (req, res) => {
  try {
    const pool = await poolPromise;
    const kind = String(req.query.kind || '').trim();
    const q = `%${String(req.query.search || '').trim()}%`;
    const r = await pool.request()
      .input('kind', sql.NVarChar, kind || null)
      .input('q', sql.NVarChar, q)
      .query(`
        SELECT TOP 200 al.Id, al.Kind, al.Actor, al.ActorRole, al.Action, al.ApplicationId,
               al.Details, al.IpAddress, al.CreatedAt, a.BusinessName, a.ShortName
        FROM activity_log al
        LEFT JOIN kyc_applications a ON a.Id = al.ApplicationId
        WHERE (@kind IS NULL OR al.Kind = @kind)
          AND (@q = '%%' OR al.Actor LIKE @q OR al.Action LIKE @q OR a.BusinessName LIKE @q OR a.ShortName LIKE @q)
        ORDER BY al.CreatedAt DESC
      `);
    res.json(r.recordset.map((x: any) => ({
      id: x.Id, kind: x.Kind, actor: x.Actor, actor_role: x.ActorRole, action: x.Action,
      application_id: x.ApplicationId, business_name: x.BusinessName, short_name: x.ShortName,
      details: safeJsonParse(x.Details, {}), ip: x.IpAddress, created_at: x.CreatedAt,
    })));
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// Phase 3 #3 — notification feed derived from the audit trail (newest notify-worthy events).
const NOTIFY_EVENTS = ['kyc_submitted','ocr_completed','ocr_failed','website_completed','website_failed','kyc_declined','documents_resubmitted','sales_submitted','sales_resubmitted','sales_head_approved','sales_head_rejected','assigned_to_legal','kyc_approved','new_ocr_cycle'];
app.get('/api/admin/notifications', requireAdminAuth, async (req, res) => {
  try {
    const pool = await poolPromise;
    const r = await pool.request().query(`
      SELECT TOP 120 al.Id, al.EventType, al.Actor, al.Details, al.CreatedAt,
             al.ApplicationId, a.BusinessName, a.ShortName
      FROM audit_log al LEFT JOIN kyc_applications a ON a.Id = al.ApplicationId
      ORDER BY al.CreatedAt DESC
    `);
    const items = r.recordset
      .filter((x: any) => NOTIFY_EVENTS.includes(x.EventType))
      .slice(0, 40)
      .map((x: any) => ({
        id: x.Id, event_type: x.EventType, actor: x.Actor, application_id: x.ApplicationId,
        business_name: x.BusinessName || x.ShortName || 'Application',
        details: safeJsonParse(x.Details, {}), created_at: x.CreatedAt,
      }));
    res.json(items);
  } catch (err: any) { res.status(500).json({ error: err.message }); }
});

// Secure logout — records the activity; the client discards its token afterward.
app.post('/api/admin/logout', requireAdminAuth, async (req, res) => {
  recordActivity(req, 'logout');
  res.json({ success: true });
});

// 7. Users management
app.get('/api/admin/users', requireAdminAuth, async (req, res) => {
  if (req.admin.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
  try {
    const pool = await poolPromise;
    const result = await pool.request().query('SELECT Id, Email, CreatedAt FROM admin_users');
    res.json(result.recordset.map(u => ({
      id: u.Id,
      email: u.Email,
      created_at: u.CreatedAt
    })));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users', requireAdminAuth, async (req, res) => {
  if (req.admin.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
  const { email, password } = req.body;
  const newId = crypto.randomUUID();
  try {
    const pool = await poolPromise;
    await pool.request()
      .input('id', sql.UniqueIdentifier, newId)
      .input('email', sql.NVarChar, email)
      .input('password', sql.NVarChar, password)
      .query('INSERT INTO admin_users (Id, Email, Password, CreatedAt) VALUES (@id, @email, @password, GETDATE())');
    res.status(201).json({ id: newId, email });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.put('/api/admin/users/:userId', requireAdminAuth, async (req, res) => {
  if (req.admin.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
  const { password } = req.body;
  const { userId } = req.params;
  try {
    const pool = await poolPromise;
    await pool.request()
      .input('id', sql.UniqueIdentifier, userId)
      .input('password', sql.NVarChar, password)
      .query('UPDATE admin_users SET Password = @password WHERE Id = @id');
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/users/:userId', requireAdminAuth, async (req, res) => {
  if (req.admin.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
  const { userId } = req.params;
  try {
    const pool = await poolPromise;
    await pool.request()
      .input('id', sql.UniqueIdentifier, userId)
      .query('DELETE FROM admin_users WHERE Id = @id');
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Roles management
app.post('/api/admin/user_roles', requireAdminAuth, async (req, res) => {
  if (req.admin.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
  const { user_id, role } = req.body;
  try {
    const pool = await poolPromise;
    await pool.request()
      .input('userId', sql.UniqueIdentifier, user_id)
      .input('role', sql.NVarChar, role)
      .query('INSERT INTO user_roles (UserId, Role, CreatedAt) VALUES (@userId, @role, GETDATE())');
    res.status(201).json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/admin/user_roles/:userId', requireAdminAuth, async (req, res) => {
  if (req.admin.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
  const { userId } = req.params;
  try {
    const pool = await poolPromise;
    await pool.request()
      .input('userId', sql.UniqueIdentifier, userId)
      .query('DELETE FROM user_roles WHERE UserId = @userId');
    res.status(204).end();
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

function resolveAppUploadDir(appId: string) {
  const exactDir = path.join(UPLOADS_BASE_DIR, appId);
  if (fs.existsSync(exactDir)) return exactDir;

  try {
    const entries = fs.readdirSync(UPLOADS_BASE_DIR, { withFileTypes: true });
    const match = entries.find(entry => entry.isDirectory() && entry.name.toLowerCase() === appId.toLowerCase());
    if (match) return path.join(UPLOADS_BASE_DIR, match.name);
  } catch {
    // ignore
  }

  return exactDir;
}

// 8. Files Listing
app.get('/api/admin/files/:appId', requireAdminAuth, async (req, res) => {
  const { appId } = req.params;
  const debug = req.query.debug === '1';
  const appDir = resolveAppUploadDir(appId);
  const appDirExists = fs.existsSync(appDir);

  if (!appDirExists) {
    if (debug) {
      return res.json({ files: [], appId, appDir, appDirExists: false });
    }
    return res.json([]);
  }

  try {
    const files = fs.readdirSync(appDir);
    const fileList = files.map(file => {
      const stats = fs.statSync(path.join(appDir, file));
      return {
        name: file,
        size: stats.size
      };
    });
    if (debug) {
      return res.json({ files: fileList, appId, appDir, appDirExists: true });
    }
    res.json(fileList);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 9. Document Upload (like draft agreements)
const docUpload = multer({ dest: tempUploadDir });
app.post('/api/admin/upload-draft/:appId/:fileName', requireAdminAuth, docUpload.single('file'), async (req, res) => {
  const { appId, fileName } = req.params;
  const file = req.file;
  if (!file) return res.status(400).json({ error: 'No file uploaded' });
  
  const appDir = path.join(UPLOADS_BASE_DIR, appId);
  if (!fs.existsSync(appDir)) fs.mkdirSync(appDir, { recursive: true });
  
  const destPath = path.join(appDir, fileName);
  fs.copyFileSync(file.path, destPath);
  try {
    fs.unlinkSync(file.path);
  } catch {}
  
  res.json({ Key: `${appId}/${fileName}` });
});

// ── Legal Agreement Automation (Phase 1) ─────────────────────────────────────
// One-click generation from onboarding + sales data, versioned download, dispatch
// tracking, and signed-agreement upload. All writes go to the LOCAL database.

// Generate a populated agreement (new version each time; never overwrites).
// Generate (or regenerate) the merchant agreement for an application and advance it to
// 'draft_generated' so the merchant sees the draft. Shared by the Legal manual endpoint
// AND the automatic generation on Sales Head approval. Returns the version/filename.
async function generateAgreementForApp(pool: any, id: string, by: string) {
  const appRow = (await pool.request().input('id', sql.UniqueIdentifier, id)
    .query('SELECT * FROM kyc_applications WHERE Id = @id')).recordset[0];
  if (!appRow) throw new Error('Application not found');
  const sales = (await pool.request().input('id', sql.UniqueIdentifier, id)
    .query("SELECT TOP 1 * FROM sales_submissions WHERE ApplicationId = @id AND Status = 'approved' ORDER BY COALESCE(ReviewedAt, SubmittedAt) DESC")).recordset[0] || null;
  const maxV = (await pool.request().input('id', sql.UniqueIdentifier, id)
    .query('SELECT MAX(Version) AS m FROM agreement_versions WHERE ApplicationId = @id')).recordset[0]?.m || 0;
  const version = Number(maxV) + 1;

  const { generateAgreementFile, AGREEMENT_TEMPLATE_VERSION } = await import('./kyc-integration/agreementService.js');
  const out = generateAgreementFile(appRow, sales, version, UPLOADS_BASE_DIR);

  await pool.request()
    .input('appId', sql.UniqueIdentifier, id).input('v', sql.Int, version)
    .input('tv', sql.NVarChar, AGREEMENT_TEMPLATE_VERSION)
    .input('fp', sql.NVarChar, out.relativePath).input('fn', sql.NVarChar, out.filename)
    .input('by', sql.NVarChar, by)
    .query('INSERT INTO agreement_versions (ApplicationId, Version, TemplateVersion, FilePath, FileName, GeneratedBy) VALUES (@appId, @v, @tv, @fp, @fn, @by)');
  await pool.request()
    .input('id', sql.UniqueIdentifier, id).input('by', sql.NVarChar, by)
    .input('v', sql.Int, version).input('fp', sql.NVarChar, out.relativePath)
    .query("UPDATE kyc_applications SET AgreementGeneratedAt = SYSUTCDATETIME(), AgreementGeneratedBy = @by, AgreementVersion = @v, LegalDraftPath = @fp, AgreementStatus = 'draft_generated' WHERE Id = @id");
  syncGoogle(id);   // Phase 5.1: mirror the new draft state to the sheet
  return { version, filename: out.filename, hasSales: !!sales, mdrRows: out.data.mdr.length };
}

app.post('/api/admin/kyc_applications/:id/generate-agreement', requireAdminAuth, requireRole('legal'), async (req, res) => {
  const { id } = req.params;
  try {
    const pool = await poolPromise;
    const r = await generateAgreementForApp(pool, id, req.admin?.email || 'Legal');
    res.json({ success: true, version: r.version, filename: r.filename, has_sales: r.hasSales, mdr_rows: r.mdrRows });
    recordActivity(req, 'agreement_generated', { applicationId: id, details: { version: r.version } });
    syncGoogle(id);   // Phase 5.1: agreement (re)generated → mirror draft_generated + version to sheet
  } catch (err: any) {
    console.error('[agreement] generate failed:', err);
    res.status(err.message === 'Application not found' ? 404 : 500).json({ error: err.message });
  }
});

// Download a generated agreement .docx (latest by default, or ?version=N).
app.get('/api/admin/kyc_applications/:id/agreement/download', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  const version = req.query.version;
  try {
    const pool = await poolPromise;
    // HARD GATE: the Legal-side download is locked until the merchant approves the draft.
    if (!(await merchantApprovedAgreement(pool, id))) {
      return res.status(409).send('Waiting for merchant draft approval.');
    }
    const rq = pool.request().input('id', sql.UniqueIdentifier, id);
    let q = 'SELECT TOP 1 FilePath, FileName FROM agreement_versions WHERE ApplicationId = @id';
    if (version) { q += ' AND Version = @v'; rq.input('v', sql.Int, Number(version)); }
    q += ' ORDER BY Version DESC';
    const row = (await rq.query(q)).recordset[0];
    if (!row || !row.FilePath) return res.status(404).send('No generated agreement found.');
    const abs = path.join(UPLOADS_BASE_DIR, row.FilePath);
    if (!fs.existsSync(abs)) return res.status(404).send('Agreement file missing on server.');
    // Download name per spec: Agreement_<ShortName>.docx (sanitised; falls back to company name).
    const appRow = (await pool.request().input('id', sql.UniqueIdentifier, id)
      .query('SELECT BusinessName, ShortName FROM kyc_applications WHERE Id = @id')).recordset[0] || {};
    const { agreementFileName } = await import('./kyc-integration/agreementService.js');
    recordActivity(req, 'agreement_downloaded', { applicationId: id });
    res.download(abs, agreementFileName(appRow, 'docx'));
  } catch (err: any) {
    res.status(500).send('Error: ' + err.message);
  }
});

// Version history for the legal panel.
app.get('/api/admin/kyc_applications/:id/agreement-versions', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const pool = await poolPromise;
    const rows = (await pool.request().input('id', sql.UniqueIdentifier, id)
      .query('SELECT * FROM agreement_versions WHERE ApplicationId = @id ORDER BY Version DESC')).recordset;
    res.json(rows.map((r: any) => ({
      id: r.Id, version: r.Version, template_version: r.TemplateVersion, file_name: r.FileName,
      generated_by: r.GeneratedBy, generated_at: r.GeneratedAt,
      tracking_courier: r.TrackingCourier, tracking_link: r.TrackingLink, dispatched_at: r.DispatchedAt,
      signed_file_name: r.SignedFileName, signed_uploaded_by: r.SignedUploadedBy, signed_uploaded_at: r.SignedUploadedAt,
    })));
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Record courier / tracking and mark the agreement dispatched.
app.post('/api/admin/kyc_applications/:id/dispatch-agreement', requireAdminAuth, requireRole('legal'), async (req, res) => {
  const { id } = req.params;
  const { courier, tracking_link } = req.body;
  try {
    const pool = await poolPromise;
    // HARD GATE: Legal cannot dispatch until the MERCHANT has approved the draft.
    if (!(await merchantApprovedAgreement(pool, id))) {
      return res.status(409).json({ error: 'Waiting for merchant draft approval — cannot dispatch yet.' });
    }
    const latest = (await pool.request().input('id', sql.UniqueIdentifier, id)
      .query('SELECT TOP 1 Id FROM agreement_versions WHERE ApplicationId = @id ORDER BY Version DESC')).recordset[0];
    if (!latest) return res.status(400).json({ error: 'Generate an agreement before dispatching.' });
    await pool.request().input('vid', sql.UniqueIdentifier, latest.Id)
      .input('c', sql.NVarChar, courier || '').input('t', sql.NVarChar, tracking_link || '')
      .query('UPDATE agreement_versions SET TrackingCourier = @c, TrackingLink = @t, DispatchedAt = SYSUTCDATETIME() WHERE Id = @vid');
    await pool.request().input('id', sql.UniqueIdentifier, id).input('t', sql.NVarChar, tracking_link || '')
      .query("UPDATE kyc_applications SET AgreementStatus = 'dispatched', TrackingLink = @t, AgreementDispatchedAt = SYSUTCDATETIME() WHERE Id = @id");
    syncGoogle(id);   // Phase 5.1: agreement dispatched → sheet
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Upload the signed agreement; updates version history + merchant status.
app.post('/api/admin/kyc_applications/:id/upload-signed', requireAdminAuth, requireRole('legal'), docUpload.single('file'), async (req, res) => {
  const { id } = req.params;
  const file = req.file;
  if (!file) return res.status(400).json({ error: 'No file uploaded' });
  try {
    const pool = await poolPromise;
    const latest = (await pool.request().input('id', sql.UniqueIdentifier, id)
      .query('SELECT TOP 1 Id, Version FROM agreement_versions WHERE ApplicationId = @id ORDER BY Version DESC')).recordset[0];
    const version = latest?.Version || 1;
    const ext = (file.originalname.split('.').pop() || 'pdf').replace(/[^\w]/g, '');
    const dir = path.join(UPLOADS_BASE_DIR, id, 'agreements');
    fs.mkdirSync(dir, { recursive: true });
    const fn = `signed-agreement-v${version}.${ext}`;
    fs.copyFileSync(file.path, path.join(dir, fn));
    try { fs.unlinkSync(file.path); } catch {}
    const rel = path.join(id, 'agreements', fn);
    const by = req.admin?.email || 'Legal';
    if (latest) {
      await pool.request().input('vid', sql.UniqueIdentifier, latest.Id)
        .input('sp', sql.NVarChar, rel).input('sn', sql.NVarChar, file.originalname).input('by', sql.NVarChar, by)
        .query('UPDATE agreement_versions SET SignedFilePath = @sp, SignedFileName = @sn, SignedUploadedBy = @by, SignedUploadedAt = SYSUTCDATETIME() WHERE Id = @vid');
    }
    await pool.request().input('id', sql.UniqueIdentifier, id).input('sp', sql.NVarChar, rel)
      .query("UPDATE kyc_applications SET SignedAgreementPath = @sp, SignedAgreementUploadedAt = SYSUTCDATETIME(), AgreementStatus = 'signed_uploaded' WHERE Id = @id");
    res.json({ success: true, file_name: fn });
    recordActivity(req, 'agreement_uploaded', { applicationId: id, details: { file_name: fn } });
    syncGoogle(id);   // Phase 5.1: signed agreement uploaded → sheet
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 10. Send emails from Admin actions
app.post('/api/admin/send-email', requireAdminAuth, async (req, res) => {
  const { type, app, declined_fields, reason } = req.body;
  try {
    if (type === "approved") {
      await sendEmail({ to: merchantRecipients(app), subject: "Your KYC Application is Approved!", html: tmplApproved(app) });
    } else if (type === "declined") {
      await sendEmail({ to: merchantRecipients(app), subject: "KYC Application Documents Need Attention", html: tmplDeclined(app, declined_fields) });
    } else if (type === "rejected") {
      await sendEmail({ to: merchantRecipients(app), subject: "Update on your KYC Application", html: tmplRejected(app, reason) });
    }
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 11. Download Signed Agreement (Merchant side helper)
app.get('/api/download-signed', async (req, res) => {
  const { id } = req.query;
  if (!id) return res.status(400).json({ error: 'Missing application id' });
  try {
    const pool = await poolPromise;
    const result = await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query('SELECT SignedAgreementPath FROM kyc_applications WHERE Id = @id');
    
    if (result.recordset.length === 0 || !result.recordset[0].SignedAgreementPath) {
      return res.status(404).send('Signed agreement file not found or not uploaded yet.');
    }
    
    const filePath = path.join(UPLOADS_BASE_DIR, result.recordset[0].SignedAgreementPath);
    if (!fs.existsSync(filePath)) {
      return res.status(404).send('File does not exist on server.');
    }
    
    res.download(filePath);
  } catch (err: any) {
    res.status(500).send('Internal server error: ' + err.message);
  }
});

// Database schema validation and tables creation on startup
async function initializeDatabase() {
  try {
    const pool = await poolPromise;

    // Ensure kyc_applications has all the columns the admin panel needs
    const columnsToAdd = [
      { name: 'ReviewerNotes', type: 'NVARCHAR(MAX) NULL' },
      { name: 'ReviewedAt', type: 'DATETIME NULL' },
      { name: 'ReviewedBy', type: 'NVARCHAR(100) NULL' },
      { name: 'TrackingLink', type: 'NVARCHAR(500) NULL' },
      { name: 'LegalDraftPath', type: 'NVARCHAR(500) NULL' },
      { name: 'SignedAgreementPath', type: 'NVARCHAR(500) NULL' },
      { name: 'AgreementStatus', type: "NVARCHAR(50) NULL DEFAULT 'not_started'" },
      { name: 'AgreementFeedback', type: 'NVARCHAR(MAX) NULL' },
      { name: 'DeclinedFields', type: 'NVARCHAR(MAX) NULL' },
      { name: 'IntegrationType', type: 'NVARCHAR(50) NULL' },
      { name: 'Notes', type: 'NVARCHAR(MAX) NULL' },
      // Directors/partners roster (JSON) for Pvt/Public Ltd — name/cnic/position.
      { name: 'DirectorsList', type: 'NVARCHAR(MAX) NULL' }
    ];

    for (const col of columnsToAdd) {
      await pool.query(`
        IF NOT EXISTS (
          SELECT * FROM sys.columns 
          WHERE object_id = OBJECT_ID('kyc_applications') AND name = '${col.name}'
        )
        BEGIN
          ALTER TABLE kyc_applications ADD ${col.name} ${col.type};
        END
      `);
    }

    console.log('✅ Database schema checks complete (Auto-healed columns if missing).');
  } catch (err) {
    console.error('❌ Database schema check failed:', err);
  }
}

/**
 * Re-queue runs left mid-flight by a restart.
 *
 * Verification is fire-and-forget in process memory, so a crash or redeploy during
 * a run leaves its row stuck at 'verifying' with nothing scheduled to finish it.
 * That row is the only durable record that work was in progress, which is why the
 * sweep exists — without it those applications wait forever.
 */
async function resumeInterruptedVerifications() {
  try {
    const pool = await poolPromise;
    const stuck = await pool.request()
      .query(`SELECT DISTINCT ApplicationId FROM kyc_verification_runs WHERE Status = 'verifying'`);
    if (!stuck.recordset.length) return;

    console.log(`[kyc] re-queueing ${stuck.recordset.length} interrupted verification(s)`);
    for (const row of stuck.recordset) startVerification(String(row.ApplicationId));
  } catch (err: any) {
    // Typically means the migration has not been applied yet. Not fatal — the rest
    // of the KYC flow works without verification.
    console.warn('[kyc] could not check for interrupted verifications:', err?.message || err);
  }
}

// Start Server
const PORT = Number(process.env.PORT || 8000);
app.listen(PORT, async () => {
  console.log(`Independent Backend running on port ${PORT}`);
  await initializeDatabase();
  await resumeInterruptedVerifications();
});