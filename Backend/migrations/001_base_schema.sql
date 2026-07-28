/*==============================================================================
  001 — Base schema
  ------------------------------------------------------------------------------
  The core tables the Swich KYC backend expects. These have no creation script
  elsewhere in the repo — they existed only inside the production database, so
  this DDL was DUMPED from that live schema (sys.columns / sys.indexes), not
  hand-guessed. Column names, types, lengths, defaults and primary keys match
  production exactly.

  The 10 verification columns that migration 002 adds to kyc_applications
  (DateOfIncorporation, VerificationStatus, ...) are deliberately NOT created
  here — 002 owns them. Run order: 000 -> 001 -> 002 -> 003.

  Idempotent: each table is created only if absent, so re-running is safe and
  running against a database that already has these tables changes nothing.

  Run this connected to the KYC database.
==============================================================================*/

SET NOCOUNT ON;
GO

-- kyc_applications ------------------------------------------------------------
-- The merchant application. NVARCHAR(MAX) on most text fields mirrors production.
IF OBJECT_ID('dbo.kyc_applications', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.kyc_applications (
        Id UNIQUEIDENTIFIER DEFAULT (newid()) NOT NULL,
        CreatedAt DATETIME2(7) DEFAULT (getdate()) NULL,
        BusinessName NVARCHAR(MAX) NOT NULL,
        BusinessType NVARCHAR(MAX) NOT NULL,
        BusinessCategory NVARCHAR(MAX) NOT NULL,
        MonthlyVolume NVARCHAR(MAX) NOT NULL,
        WebsiteUrl NVARCHAR(MAX) NOT NULL,
        ContactName NVARCHAR(MAX) NOT NULL,
        Designation NVARCHAR(MAX) NULL,
        Email NVARCHAR(MAX) NOT NULL,
        Phone NVARCHAR(MAX) NOT NULL,
        Address NVARCHAR(MAX) NOT NULL,
        Status NVARCHAR(20) DEFAULT ('pending') NULL,
        ReviewerNotes NVARCHAR(MAX) NULL,
        ReviewedAt DATETIME2(7) NULL,
        ReviewedBy NVARCHAR(MAX) NULL,
        MerchantId UNIQUEIDENTIFIER NULL,
        DeclinedFields NVARCHAR(MAX) DEFAULT ('[]') NULL,
        AgreementStatus NVARCHAR(50) DEFAULT ('not_started') NULL,
        DraftAgreementPath NVARCHAR(MAX) NULL,
        SignedAgreementPath NVARCHAR(MAX) NULL,
        AgreementFeedback NVARCHAR(MAX) DEFAULT ('[]') NULL,
        IntegrationType NVARCHAR(MAX) NULL,
        SuccessRedirectUrl NVARCHAR(MAX) NULL,
        FailureRedirectUrl NVARCHAR(MAX) NULL,
        CallbackUrl NVARCHAR(MAX) NULL,
        WhitelistIp NVARCHAR(MAX) NULL,
        GoLiveRequestedAt DATETIME2(7) NULL,
        LegalDraftPath NVARCHAR(MAX) NULL,
        TrackingLink NVARCHAR(MAX) NULL,
        UboList NVARCHAR(MAX) DEFAULT ('[]') NULL,
        SettlementBankName NVARCHAR(MAX) NULL,
        SettlementAccountTitle NVARCHAR(MAX) NULL,
        SettlementAccountNumber NVARCHAR(MAX) NULL,
        FilerStatus NVARCHAR(MAX) NULL,
        GoodsOrServices NVARCHAR(MAX) NULL,
        NTN NVARCHAR(MAX) NULL,
        MCCCode NVARCHAR(MAX) NULL,
        Notes NVARCHAR(MAX) NULL,
        CONSTRAINT PK_kyc_applications PRIMARY KEY (Id)
    );
    PRINT '  created dbo.kyc_applications';
END
ELSE PRINT '  dbo.kyc_applications already exists - skipped';
GO

-- admin_users -----------------------------------------------------------------
-- Admin panel logins. NOTE: the backend compares Password in PLAINTEXT. That is
-- the existing behaviour, preserved here; do not treat this as secure storage.
IF OBJECT_ID('dbo.admin_users', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.admin_users (
        Id UNIQUEIDENTIFIER NOT NULL,
        Email NVARCHAR(100) NOT NULL,
        Password NVARCHAR(100) NOT NULL,
        CreatedAt DATETIME DEFAULT (getdate()) NOT NULL,
        CONSTRAINT PK_admin_users PRIMARY KEY (Id)
    );
    PRINT '  created dbo.admin_users';
END
ELSE PRINT '  dbo.admin_users already exists - skipped';
GO

-- user_roles ------------------------------------------------------------------
-- Role per admin user (UserId -> admin_users.Id). No FK in production; preserved.
IF OBJECT_ID('dbo.user_roles', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.user_roles (
        Id UNIQUEIDENTIFIER DEFAULT (newid()) NOT NULL,
        UserId UNIQUEIDENTIFIER NULL,
        Role NVARCHAR(20) NOT NULL,
        CreatedAt DATETIME2(7) DEFAULT (getdate()) NULL,
        CONSTRAINT PK_user_roles PRIMARY KEY (Id)
    );
    PRINT '  created dbo.user_roles';
END
ELSE PRINT '  dbo.user_roles already exists - skipped';
GO

-- audit_log -------------------------------------------------------------------
IF OBJECT_ID('dbo.audit_log', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.audit_log (
        Id UNIQUEIDENTIFIER DEFAULT (newid()) NOT NULL,
        ApplicationId UNIQUEIDENTIFIER NULL,
        EventType NVARCHAR(MAX) NOT NULL,
        Actor NVARCHAR(MAX) NOT NULL,
        ActorRole NVARCHAR(20) NOT NULL,
        Details NVARCHAR(MAX) DEFAULT ('{}') NULL,
        CreatedAt DATETIME2(7) DEFAULT (getdate()) NULL,
        CONSTRAINT PK_audit_log PRIMARY KEY (Id)
    );
    PRINT '  created dbo.audit_log';
END
ELSE PRINT '  dbo.audit_log already exists - skipped';
GO

-- sales_submissions -----------------------------------------------------------
IF OBJECT_ID('dbo.sales_submissions', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.sales_submissions (
        Id UNIQUEIDENTIFIER DEFAULT (newid()) NOT NULL,
        ApplicationId UNIQUEIDENTIFIER NULL,
        SettlementTime NVARCHAR(MAX) NULL,
        Channels NVARCHAR(MAX) DEFAULT ('[]') NULL,
        Status NVARCHAR(20) DEFAULT ('pending') NULL,
        SubmittedBy NVARCHAR(MAX) NULL,
        SubmittedAt DATETIME2(7) DEFAULT (getdate()) NULL,
        ReviewedBy NVARCHAR(MAX) NULL,
        ReviewedAt DATETIME2(7) NULL,
        RejectionComment NVARCHAR(MAX) NULL,
        CreatedAt DATETIME2(7) DEFAULT (getdate()) NULL,
        SalesPOC NVARCHAR(MAX) NULL,
        CONSTRAINT PK_sales_submissions PRIMARY KEY (Id)
    );
    PRINT '  created dbo.sales_submissions';
END
ELSE PRINT '  dbo.sales_submissions already exists - skipped';
GO

PRINT 'Base schema ready.';
GO
