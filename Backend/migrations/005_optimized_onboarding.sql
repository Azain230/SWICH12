/*==============================================================================
  005 — Optimized merchant onboarding (Phase 5.1)
  ------------------------------------------------------------------------------
  Backward-compatible, additive only:
    - New NULLable columns on kyc_applications for the redesigned form.
    - New kyc_ubo table (many UBOs per application).
    - New kyc_poc table (many POCs per application).

  NO drops, NO renames, NO type changes. Every new column is NULLable with no
  default => metadata-only ALTER (instant, no table rewrite, no long lock).
  Idempotent. Existing columns (Address/City/Province, ContactName/Designation,
  Settlement*, UboList, MonthlyVolume, BusinessCategory, ...) are RETAINED for
  backward compatibility.

  Decisions applied:
    - Company name stays in the existing BusinessName column (no CompanyName).
    - ShortName added (merchant-typed; never OCR-populated).
    - VerificationStatus NOT added here (already exists; system-set, not a form field).
    - UboPhone/UboEmail NOT added to kyc_applications — they live per-UBO in kyc_ubo.
    - Bank: clean IBAN/AccountTitle/BankName/BranchName/BranchCode added; Settlement*
      columns kept for backward compatibility.
    - HeadOfficeAddress added; OutletAddress reused (already exists).

  Run connected to the KYC database, after 003.
==============================================================================*/

SET NOCOUNT ON;
GO

/*------------------------------------------------------------------------------
  1. New columns on kyc_applications (company / sales / bank / contact)
------------------------------------------------------------------------------*/
PRINT '--- Section 1: kyc_applications columns ---';
GO

-- Merchant-typed short name. Never OCR-populated or overwritten.
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'ShortName')
BEGIN ALTER TABLE dbo.kyc_applications ADD ShortName NVARCHAR(200) NULL; PRINT '  + ShortName'; END
GO

-- Nature of business (dropdown) + free-text when "Others". Replaces BusinessCategory
-- on the form; BusinessCategory column is retained for back-compat.
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'NatureOfBusiness')
BEGIN ALTER TABLE dbo.kyc_applications ADD NatureOfBusiness NVARCHAR(300) NULL; PRINT '  + NatureOfBusiness'; END
GO
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'NatureOfBusinessOther')
BEGIN ALTER TABLE dbo.kyc_applications ADD NatureOfBusinessOther NVARCHAR(300) NULL; PRINT '  + NatureOfBusinessOther'; END
GO

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'CompanyAgeBracket')
BEGIN ALTER TABLE dbo.kyc_applications ADD CompanyAgeBracket NVARCHAR(32) NULL; PRINT '  + CompanyAgeBracket'; END
GO
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'GeographiesInvolved')
BEGIN ALTER TABLE dbo.kyc_applications ADD GeographiesInvolved NVARCHAR(512) NULL; PRINT '  + GeographiesInvolved'; END
GO
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'BusinessRelationship')
BEGIN ALTER TABLE dbo.kyc_applications ADD BusinessRelationship NVARCHAR(256) NULL; PRINT '  + BusinessRelationship'; END
GO

-- Head office address (as per NTN). Replaces Address/City/Province on the form;
-- those columns are retained for back-compat. OutletAddress already exists.
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'HeadOfficeAddress')
BEGIN ALTER TABLE dbo.kyc_applications ADD HeadOfficeAddress NVARCHAR(1024) NULL; PRINT '  + HeadOfficeAddress'; END
GO

-- Sales (numeric). Replace the MonthlyVolume band string on the form; MonthlyVolume kept.
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'AnnualSales')
BEGIN ALTER TABLE dbo.kyc_applications ADD AnnualSales DECIMAL(18,2) NULL; PRINT '  + AnnualSales'; END
GO
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'MonthlySales')
BEGIN ALTER TABLE dbo.kyc_applications ADD MonthlySales DECIMAL(18,2) NULL; PRINT '  + MonthlySales'; END
GO
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'AverageTransaction')
BEGIN ALTER TABLE dbo.kyc_applications ADD AverageTransaction DECIMAL(18,2) NULL; PRINT '  + AverageTransaction'; END
GO

-- Clean bank columns. Settlement* columns are kept for backward compatibility;
-- all new development uses these.
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'Iban')
BEGIN ALTER TABLE dbo.kyc_applications ADD Iban NVARCHAR(34) NULL; PRINT '  + Iban'; END
GO
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'AccountTitle')
BEGIN ALTER TABLE dbo.kyc_applications ADD AccountTitle NVARCHAR(256) NULL; PRINT '  + AccountTitle'; END
GO
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'BankName')
BEGIN ALTER TABLE dbo.kyc_applications ADD BankName NVARCHAR(128) NULL; PRINT '  + BankName'; END
GO
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'BranchName')
BEGIN ALTER TABLE dbo.kyc_applications ADD BranchName NVARCHAR(128) NULL; PRINT '  + BranchName'; END
GO
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'BranchCode')
BEGIN ALTER TABLE dbo.kyc_applications ADD BranchCode NVARCHAR(32) NULL; PRINT '  + BranchCode'; END
GO

-- Contact email for document correspondence (form-required in the new design).
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'DocumentContactEmail')
BEGIN ALTER TABLE dbo.kyc_applications ADD DocumentContactEmail NVARCHAR(254) NULL; PRINT '  + DocumentContactEmail'; END
GO

/*------------------------------------------------------------------------------
  2. kyc_ubo — many UBOs per application
     Merchant enters Name / Cnic / Email / Phone. Everything else is OCR-filled
     from the CNIC package (never overwriting merchant input). FieldMetadata holds
     per-field provenance { source, confidence } so low-confidence OCR values can
     still populate and be flagged in the UI.
------------------------------------------------------------------------------*/
PRINT '--- Section 2: kyc_ubo ---';
GO

IF OBJECT_ID('dbo.kyc_ubo', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.kyc_ubo (
        Id                 UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_kyc_ubo_Id        DEFAULT NEWID(),
        ApplicationId      UNIQUEIDENTIFIER NOT NULL,

        -- Merchant-entered
        Name               NVARCHAR(200)    NULL,
        Cnic               NVARCHAR(20)     NULL,
        Email              NVARCHAR(254)    NULL,
        Phone              NVARCHAR(32)     NULL,

        -- OCR-populated from the CNIC (compare-only against any merchant value)
        FatherName         NVARCHAR(200)    NULL,
        Gender             NVARCHAR(16)     NULL,
        DateOfBirth        DATE             NULL,
        IssueDate          DATE             NULL,
        ExpiryDate         DATE             NULL,
        Nationality        NVARCHAR(64)     NULL,
        ResidentialAddress NVARCHAR(1024)   NULL,
        PlaceOfStay        NVARCHAR(128)    NULL,

        -- Per-field provenance: { "<field>": { "source": "user|ocr", "confidence": n } }
        FieldMetadata      NVARCHAR(MAX)    NULL,
        -- Preserve merchant ordering; the FIRST UBO (by Position) is the one mirrored
        -- to the Google Sheet in the later phase.
        Position           INT              NOT NULL CONSTRAINT DF_kyc_ubo_Position   DEFAULT 0,

        CreatedAt          DATETIME2(3)     NOT NULL CONSTRAINT DF_kyc_ubo_CreatedAt  DEFAULT SYSUTCDATETIME(),
        UpdatedAt          DATETIME2(3)     NOT NULL CONSTRAINT DF_kyc_ubo_UpdatedAt  DEFAULT SYSUTCDATETIME(),
        DeletedAt          DATETIME2(3)     NULL,

        CONSTRAINT PK_kyc_ubo PRIMARY KEY (Id),
        CONSTRAINT FK_kyc_ubo_Application FOREIGN KEY (ApplicationId)
            REFERENCES dbo.kyc_applications (Id) ON DELETE CASCADE,
        CONSTRAINT CK_kyc_ubo_FieldMetadata_Json
            CHECK (FieldMetadata IS NULL OR ISJSON(FieldMetadata) = 1)
    );
    CREATE INDEX IX_kyc_ubo_Application ON dbo.kyc_ubo (ApplicationId) WHERE DeletedAt IS NULL;
    PRINT '  created dbo.kyc_ubo';
END
ELSE PRINT '  dbo.kyc_ubo already exists - skipped';
GO

/*------------------------------------------------------------------------------
  3. kyc_poc — many POCs per application. Name / Designation / Email / Phone only.
------------------------------------------------------------------------------*/
PRINT '--- Section 3: kyc_poc ---';
GO

IF OBJECT_ID('dbo.kyc_poc', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.kyc_poc (
        Id            UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_kyc_poc_Id        DEFAULT NEWID(),
        ApplicationId UNIQUEIDENTIFIER NOT NULL,

        Name          NVARCHAR(200)    NULL,
        Designation   NVARCHAR(200)    NULL,
        Email         NVARCHAR(254)    NULL,
        Phone         NVARCHAR(32)     NULL,

        Position      INT              NOT NULL CONSTRAINT DF_kyc_poc_Position   DEFAULT 0,
        CreatedAt     DATETIME2(3)     NOT NULL CONSTRAINT DF_kyc_poc_CreatedAt  DEFAULT SYSUTCDATETIME(),
        UpdatedAt     DATETIME2(3)     NOT NULL CONSTRAINT DF_kyc_poc_UpdatedAt  DEFAULT SYSUTCDATETIME(),
        DeletedAt     DATETIME2(3)     NULL,

        CONSTRAINT PK_kyc_poc PRIMARY KEY (Id),
        CONSTRAINT FK_kyc_poc_Application FOREIGN KEY (ApplicationId)
            REFERENCES dbo.kyc_applications (Id) ON DELETE CASCADE
    );
    CREATE INDEX IX_kyc_poc_Application ON dbo.kyc_poc (ApplicationId) WHERE DeletedAt IS NULL;
    PRINT '  created dbo.kyc_poc';
END
ELSE PRINT '  dbo.kyc_poc already exists - skipped';
GO

PRINT '';
PRINT 'Migration 005 complete — additive only, existing columns/tables untouched.';
GO
