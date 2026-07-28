-- ===========================================================================
-- 006 · Legal Agreement Automation (Phase 1)
-- ---------------------------------------------------------------------------
-- Adds agreement-generation metadata to kyc_applications and an append-only
-- version-history table. This is the SQL SERVER (production) form, kept for a
-- FUTURE deploy only. Development runs on the local SQLite clone — the schema
-- there is applied by scripts/apply-agreement-schema-local.ts. Do NOT run this
-- against production until an explicit deploy is authorised.
-- ===========================================================================

-- Metadata on the application (latest agreement snapshot; history lives below).
IF COL_LENGTH('kyc_applications','AgreementGeneratedAt') IS NULL
  ALTER TABLE kyc_applications ADD AgreementGeneratedAt DATETIME2(3) NULL;
IF COL_LENGTH('kyc_applications','AgreementGeneratedBy') IS NULL
  ALTER TABLE kyc_applications ADD AgreementGeneratedBy NVARCHAR(200) NULL;
IF COL_LENGTH('kyc_applications','AgreementVersion') IS NULL
  ALTER TABLE kyc_applications ADD AgreementVersion INT NULL;
IF COL_LENGTH('kyc_applications','AgreementDispatchedAt') IS NULL
  ALTER TABLE kyc_applications ADD AgreementDispatchedAt DATETIME2(3) NULL;
IF COL_LENGTH('kyc_applications','SignedAgreementUploadedAt') IS NULL
  ALTER TABLE kyc_applications ADD SignedAgreementUploadedAt DATETIME2(3) NULL;

-- Append-only version history — one row per generated agreement. Dispatch and
-- signed-upload update the row in place; a NEW generation always inserts a NEW
-- row (previous agreements are never overwritten).
IF OBJECT_ID('dbo.agreement_versions','U') IS NULL
CREATE TABLE dbo.agreement_versions (
    Id                UNIQUEIDENTIFIER DEFAULT (newid()) NOT NULL PRIMARY KEY,
    ApplicationId     UNIQUEIDENTIFIER NOT NULL,
    Version           INT NOT NULL,
    TemplateVersion   NVARCHAR(20) NULL,
    FilePath          NVARCHAR(500) NULL,   -- relative path to generated .docx
    FileName          NVARCHAR(300) NULL,
    GeneratedBy       NVARCHAR(200) NULL,
    GeneratedAt       DATETIME2(3) DEFAULT (SYSUTCDATETIME()) NULL,
    TrackingCourier   NVARCHAR(200) NULL,
    TrackingLink      NVARCHAR(500) NULL,
    DispatchedAt      DATETIME2(3) NULL,
    SignedFilePath    NVARCHAR(500) NULL,
    SignedFileName    NVARCHAR(300) NULL,
    SignedUploadedBy  NVARCHAR(200) NULL,
    SignedUploadedAt  DATETIME2(3) NULL,
    CreatedAt         DATETIME2(3) DEFAULT (SYSUTCDATETIME()) NULL
);
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name='IX_agreement_versions_App')
  CREATE INDEX IX_agreement_versions_App ON dbo.agreement_versions (ApplicationId, Version);
