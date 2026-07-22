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


// --- CONFIGURATION ---
const ADMIN_EMAIL   = "abdulbasit@numbers.pk";
const LEGAL_EMAIL   = "abdulbasit@numbers.pk";
const FROM_EMAIL    = "noreply@numbers.pk";
const FROM_NAME     = "Swich KYC";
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
const localPath = path.resolve(scriptDir, '../frontend/uploads');

if (fs.existsSync(path.resolve(scriptDir, '../SwichKYC'))) {
  UPLOADS_BASE_DIR = serverPath;
} else if (fs.existsSync(path.resolve(scriptDir, '../frontend'))) {
  UPLOADS_BASE_DIR = localPath;
} else {
  UPLOADS_BASE_DIR = path.resolve(scriptDir, 'uploads');
}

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
  credentials: true
}));

app.use(express.json());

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

// 1. Generate JWT instead of DB token
app.post('/api/send-auth-link', async (req, res) => {
    const { email } = req.body;

    const token = createMerchantToken(email);
    const loginLink = buildAuthLink(req, token);

    await sendEmail({ to: email, subject: "Your Sign-in Link", html: tmplAuthLink(loginLink) });
    res.json({ success: true });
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

app.post('/api/request-go-live', requireMerchantAuth, async (req, res) => {
  const { id, email, integration_type, success_redirect_url, failure_redirect_url, callback_url, whitelist_ip } = req.body;
  try {
    const pool = await poolPromise;
    await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .input('type', sql.NVarChar, integration_type)
      .input('success', sql.NVarChar, success_redirect_url || '')
      .input('failure', sql.NVarChar, failure_redirect_url || '')
      .input('callback', sql.NVarChar, callback_url || '')
      .input('ip', sql.NVarChar, whitelist_ip || '')
      .query(`
        UPDATE kyc_applications 
        SET AgreementStatus = 'live_requested', 
            GoLiveRequestedAt = GETDATE(),
            IntegrationType = @type
        WHERE Id = @id
      `);
	  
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

    res.json({ success: true, filesUploaded: files?.length });
  } catch (err) {
    console.error('File Upload Error:', err);
    res.status(500).json({ error: 'Upload Failed' });
  }
});

// ==========================================
// 5. LEGACY NOTIFICATION ROUTE
// ==========================================
// This keeps your old logic alive in case other systems still post to it
app.post('/api/send-notification', async (req, res) => {
  try {
    const { type, app, declined_fields, feedback_message } = req.body;
    if (type === "new_application") await sendEmail({ to: ADMIN_EMAIL, subject: "New KYC", html: tmplAdminNew(app) });
    else if (type === "approved") await sendEmail({ to: app.email, subject: "Approved", html: tmplApproved(app) });
    else if (type === "declined") await sendEmail({ to: app.email, subject: "Action Required", html: tmplDeclined(app, declined_fields) });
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

  if (!data.email || !data.business_name) {
    return res.status(400).json({ error: 'Email and Business Name are required.' });
  }

  try {
    const pool = await poolPromise;

    // 1. Insert into KYC Applications Table
    const result = await pool.request()
      .input('Email', sql.NVarChar, data.email)
      .input('BusinessName', sql.NVarChar, data.business_name)
      .input('BusinessType', sql.NVarChar, data.business_type || '')
      .input('BusinessCategory', sql.NVarChar, data.business_category || '')
      .input('MonthlyVolume', sql.NVarChar, data.monthly_volume || '')
      .input('WebsiteUrl', sql.NVarChar, data.website_url || '')
      .input('ContactName', sql.NVarChar, data.contact_name || '')
      .input('Designation', sql.NVarChar, data.designation || '')
      .input('Phone', sql.NVarChar, data.phone || '')
      .input('Address', sql.NVarChar, data.address || '')
      .input('City', sql.NVarChar, data.city || '')
      .input('Province', sql.NVarChar, data.province || '')
      .input('UboList', sql.NVarChar, data.ubo_list || '[]')
      .input('SettlementBankName', sql.NVarChar, data.settlement_bank_name || '')
      .input('SettlementAccountTitle', sql.NVarChar, data.settlement_account_title || '')
      .input('SettlementAccountNumber', sql.NVarChar, data.settlement_account_number || '')
      .input('FilerStatus', sql.NVarChar, data.filer_status || '')
      .input('GoodsOrServices', sql.NVarChar, data.goods_or_services || '')
      .input('NTN', sql.NVarChar, data.ntn || '')
      .input('MCCCode', sql.NVarChar, data.mcc_code || '')
      .input('DateOfIncorporation', sql.Date, data.date_of_incorporation || null)
      .input('Status', sql.NVarChar, 'pending')
      .query(`
        INSERT INTO kyc_applications
        (Email, BusinessName, BusinessType, BusinessCategory, MonthlyVolume, WebsiteUrl, ContactName, Designation, Phone, Address, City, Province, UboList, SettlementBankName, SettlementAccountTitle, SettlementAccountNumber, FilerStatus, GoodsOrServices, NTN, MCCCode, DateOfIncorporation, Status, CreatedAt)
        OUTPUT INSERTED.Id
        VALUES
        (@Email, @BusinessName, @BusinessType, @BusinessCategory, @MonthlyVolume, @WebsiteUrl, @ContactName, @Designation, @Phone, @Address, @City, @Province, @UboList, @SettlementBankName, @SettlementAccountTitle, @SettlementAccountNumber, @FilerStatus, @GoodsOrServices, @NTN, @MCCCode, @DateOfIncorporation, @Status, GETDATE())
      `);

    // Extract the exact ID generated by SQL Server
    const newId = result.recordset[0].Id;

    // Save files locally under uploads/<newId>/
    saveUploadedFiles(String(newId), files as any[]);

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

// 1. Login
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
      city: r.City,
      province: r.Province,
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
      created_at: r.CreatedAt,
      agreement_status: r.AgreementStatus || 'not_started',
      agreement_feedback: safeJsonParse(r.AgreementFeedback),
      declined_fields: safeJsonParse(r.DeclinedFields),
      integration_type: r.IntegrationType || '',
      reviewer_notes: r.ReviewerNotes || '',
      reviewed_at: r.ReviewedAt,
      reviewed_by: r.ReviewedBy,
      tracking_link: r.TrackingLink || '',
      legal_draft_path: r.LegalDraftPath || '',
      signed_agreement_path: r.SignedAgreementPath || ''
    }));
    res.json(apps);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 3.1 Fetch Single Application
app.get('/api/admin/kyc_applications/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  try {
    const pool = await poolPromise;
    const result = await pool.request()
      .input('id', sql.UniqueIdentifier, id)
      .query('SELECT * FROM kyc_applications WHERE Id = @id');
    
    if (result.recordset.length === 0) {
      return res.json([]);
    }
    
    const r = result.recordset[0];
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
      city: r.City,
      province: r.Province,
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
      created_at: r.CreatedAt,
      agreement_status: r.AgreementStatus || 'not_started',
      agreement_feedback: safeJsonParse(r.AgreementFeedback),
      declined_fields: safeJsonParse(r.DeclinedFields),
      integration_type: r.IntegrationType || '',
      reviewer_notes: r.ReviewerNotes || '',
      reviewed_at: r.ReviewedAt,
      reviewed_by: r.ReviewedBy,
      tracking_link: r.TrackingLink || '',
      legal_draft_path: r.LegalDraftPath || '',
      signed_agreement_path: r.SignedAgreementPath || ''
    };
    
    res.json([app]); // Return as an array to match frontend expectation
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// 3b. Verification result for an application: the latest run plus the fields the
// engine read out of each document. This is what the reviewer needs in order to
// judge an automated verdict rather than just take it on trust.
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
        reason: run.Reason,                      // merchant-facing wording
        technical_reason: run.TechnicalReason,   // internal: which rules fired
        started_at: run.StartedAt,
        completed_at: run.CompletedAt,
        duration_ms: run.DurationMs,
        ai_model: run.AiModel,
        ocr_engine: run.OcrEngine,
        // Full { validation, decision, audit } payload. Parsed here so the client
        // does not have to know it was stored as text.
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

// 4. Update Application
app.patch('/api/admin/kyc_applications/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  const data = req.body;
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
      rejection_comment: r.RejectionComment
    }));
    res.json(subs);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Submit Sales Submission
app.post('/api/admin/sales_submissions', requireAdminAuth, async (req, res) => {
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
      .query(`
        INSERT INTO sales_submissions (ApplicationId, SettlementTime, SalesPoc, Channels, Status, SubmittedBy, SubmittedAt)
        VALUES (@appId, @settlement, @poc, @channels, @status, @by, GETDATE())
      `);
    res.status(201).json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// Update Sales Submission
app.patch('/api/admin/sales_submissions/:id', requireAdminAuth, async (req, res) => {
  const { id } = req.params;
  const data = req.body;
  try {
    const pool = await poolPromise;
    const request = pool.request().input('id', sql.Int, parseInt(id));
    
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
    
    if (sets.length === 0) return res.json({ success: true });
    await request.query(`UPDATE sales_submissions SET ${sets.join(', ')} WHERE Id = @id`);
    res.json({ success: true });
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

// 8. Files Listing
app.get('/api/admin/files/:appId', requireAdminAuth, async (req, res) => {
  const { appId } = req.params;
  const appDir = path.join(UPLOADS_BASE_DIR, appId);
  if (!fs.existsSync(appDir)) return res.json([]);
  
  try {
    const files = fs.readdirSync(appDir);
    const fileList = files.map(file => {
      const stats = fs.statSync(path.join(appDir, file));
      return {
        name: file,
        size: stats.size
      };
    });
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

// 10. Send emails from Admin actions
app.post('/api/admin/send-email', requireAdminAuth, async (req, res) => {
  const { type, app, declined_fields } = req.body;
  try {
    if (type === "approved") {
      await sendEmail({ to: app.email, subject: "Your KYC Application is Approved!", html: tmplApproved(app) });
    } else if (type === "declined") {
      await sendEmail({ to: app.email, subject: "KYC Application Documents Need Attention", html: tmplDeclined(app, declined_fields) });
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
      { name: 'Notes', type: 'NVARCHAR(MAX) NULL' }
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