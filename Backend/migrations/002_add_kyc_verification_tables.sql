-- OCR and verification tables for the KYC pipeline integration.
--
-- Mirrors merchant_documents, ocr_results and verification_runs from the pipeline's
-- Postgres schema, translated to SQL Server:
--   jsonb        -> NVARCHAR(MAX)          (SQL Server has no native JSON type;
--                                           ISJSON/JSON_VALUE work on NVARCHAR)
--   timestamptz  -> DATETIME2(3)
--   gen_random_uuid() -> NEWID()
--   numeric(5,2) -> DECIMAL(5,2)
--
-- Applications are keyed by kyc_applications.Id, not by a short name, because that
-- is the identifier Swich already uses for the uploads/<applicationId>/ folder.
--
-- Idempotent: safe to run repeatedly.

------------------------------------------------------------------------------
-- 1. kyc_documents — one row per uploaded document version
------------------------------------------------------------------------------
IF OBJECT_ID('dbo.kyc_documents', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.kyc_documents (
        Id              UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_kyc_documents_Id DEFAULT NEWID(),
        ApplicationId   UNIQUEIDENTIFIER NOT NULL,

        -- Swich upload slot, e.g. 'ntn_company'. Kept alongside DocumentType so a
        -- reviewer can see which form field a file arrived through.
        Slot            NVARCHAR(64)     NOT NULL,
        -- Pipeline document type, e.g. 'ntn'. What the verification engine reads.
        DocumentType    NVARCHAR(64)     NOT NULL,

        FileName        NVARCHAR(512)    NOT NULL,
        -- Path relative to the uploads root, so rows survive the folder moving.
        RelativePath    NVARCHAR(1024)   NOT NULL,
        MimeType        NVARCHAR(128)    NULL,
        FileSize        BIGINT           NULL,

        -- SHA-256 of the bytes. Load-bearing beyond integrity: this is the OCR cache
        -- key, so the same file uploaded into two slots is read once, not twice.
        FileHash        CHAR(64)         NULL,

        OcrStatus       NVARCHAR(16)     NOT NULL CONSTRAINT DF_kyc_documents_OcrStatus DEFAULT 'pending',
        OcrConfidence   DECIMAL(5,2)     NULL,
        -- Cached worker output: { engine, pages, full_text, confidence, file_hash }.
        -- Bounding boxes are stripped before caching to keep this small.
        OcrCache        NVARCHAR(MAX)    NULL,
        OcrMs           INT              NULL,
        OcrCachedAt     DATETIME2(3)     NULL,

        -- Incremented per resubmission of the same slot. Documents are never
        -- overwritten, so a rejected upload stays auditable.
        Version         INT              NOT NULL CONSTRAINT DF_kyc_documents_Version DEFAULT 1,

        UploadedAt      DATETIME2(3)     NOT NULL CONSTRAINT DF_kyc_documents_UploadedAt DEFAULT SYSUTCDATETIME(),
        CreatedAt       DATETIME2(3)     NOT NULL CONSTRAINT DF_kyc_documents_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedAt       DATETIME2(3)     NOT NULL CONSTRAINT DF_kyc_documents_UpdatedAt DEFAULT SYSUTCDATETIME(),
        DeletedAt       DATETIME2(3)     NULL,

        CONSTRAINT PK_kyc_documents PRIMARY KEY (Id),
        CONSTRAINT FK_kyc_documents_Application FOREIGN KEY (ApplicationId)
            REFERENCES dbo.kyc_applications (Id) ON DELETE CASCADE,
        CONSTRAINT CK_kyc_documents_OcrStatus
            CHECK (OcrStatus IN ('pending', 'running', 'done', 'failed', 'skipped')),
        CONSTRAINT UQ_kyc_documents_Version UNIQUE (ApplicationId, Slot, Version)
    );

    CREATE INDEX IX_kyc_documents_Application ON dbo.kyc_documents (ApplicationId) WHERE DeletedAt IS NULL;
    -- Lets a re-verification reuse OCR across applications when the same file is
    -- uploaded twice, which is common with shared director CNIC packages.
    CREATE INDEX IX_kyc_documents_FileHash    ON dbo.kyc_documents (FileHash)      WHERE FileHash IS NOT NULL;
END
GO

------------------------------------------------------------------------------
-- 2. kyc_verification_runs — one row per verification attempt
------------------------------------------------------------------------------
IF OBJECT_ID('dbo.kyc_verification_runs', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.kyc_verification_runs (
        Id              UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_kyc_runs_Id DEFAULT NEWID(),
        ApplicationId   UNIQUEIDENTIFIER NOT NULL,

        -- 'pass' | 'manual_review' | 'reject', matching the pipeline's
        -- VerificationStatus values exactly. 'verifying' marks an in-flight run:
        -- runs live in Node process memory, so this row is the only way to find
        -- work that was interrupted by a restart.
        Status          NVARCHAR(24)     NOT NULL,
        Confidence      DECIMAL(5,2)     NULL,
        Reason          NVARCHAR(MAX)    NULL,
        TechnicalReason NVARCHAR(MAX)    NULL,

        StartedAt       DATETIME2(3)     NOT NULL CONSTRAINT DF_kyc_runs_StartedAt DEFAULT SYSUTCDATETIME(),
        CompletedAt     DATETIME2(3)     NULL,
        DurationMs      INT              NULL,

        AiModel         NVARCHAR(128)    NULL,   -- e.g. 'ollama:llama3.1'
        OcrEngine       NVARCHAR(128)    NULL,   -- e.g. 'rapidocr-v4mobile+v5server'

        -- { validation, roster, website, decision, audit } — the full run payload.
        Result          NVARCHAR(MAX)    NULL,

        CreatedAt       DATETIME2(3)     NOT NULL CONSTRAINT DF_kyc_runs_CreatedAt DEFAULT SYSUTCDATETIME(),

        CONSTRAINT PK_kyc_verification_runs PRIMARY KEY (Id),
        CONSTRAINT FK_kyc_runs_Application FOREIGN KEY (ApplicationId)
            REFERENCES dbo.kyc_applications (Id) ON DELETE CASCADE,
        CONSTRAINT CK_kyc_runs_Status
            CHECK (Status IN ('verifying', 'pass', 'manual_review', 'reject', 'error'))
    );

    CREATE INDEX IX_kyc_runs_Application ON dbo.kyc_verification_runs (ApplicationId, StartedAt DESC);
    -- Finds runs orphaned by a process restart.
    CREATE INDEX IX_kyc_runs_InFlight    ON dbo.kyc_verification_runs (Status) WHERE Status = 'verifying';
END
GO

------------------------------------------------------------------------------
-- 3. kyc_ocr_results — one row per extracted field
------------------------------------------------------------------------------
IF OBJECT_ID('dbo.kyc_ocr_results', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.kyc_ocr_results (
        Id                UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_kyc_ocr_Id DEFAULT NEWID(),
        ApplicationId     UNIQUEIDENTIFIER NOT NULL,
        DocumentId        UNIQUEIDENTIFIER NULL,
        VerificationRunId UNIQUEIDENTIFIER NULL,

        DocumentName      NVARCHAR(512)    NULL,
        FieldName         NVARCHAR(128)    NOT NULL,   -- e.g. 'ntn', 'father_name'
        OcrValue          NVARCHAR(MAX)    NULL,
        Confidence        DECIMAL(5,2)     NULL,       -- 0.00 - 100.00
        -- 'regex' | 'llm' | 'label:same-line' | 'label:+N'
        ExtractionMethod  NVARCHAR(32)     NULL,
        PageNumber        INT              NULL,
        BoundingBox       NVARCHAR(256)    NULL,       -- {x,y,w,h}

        CreatedAt         DATETIME2(3)     NOT NULL CONSTRAINT DF_kyc_ocr_CreatedAt DEFAULT SYSUTCDATETIME(),

        CONSTRAINT PK_kyc_ocr_results PRIMARY KEY (Id),
        CONSTRAINT FK_kyc_ocr_Application FOREIGN KEY (ApplicationId)
            REFERENCES dbo.kyc_applications (Id) ON DELETE CASCADE,
        -- No cascade here: deleting a document should not erase the audit trail of
        -- what was read from it.
        CONSTRAINT FK_kyc_ocr_Document FOREIGN KEY (DocumentId)
            REFERENCES dbo.kyc_documents (Id),
        CONSTRAINT FK_kyc_ocr_Run FOREIGN KEY (VerificationRunId)
            REFERENCES dbo.kyc_verification_runs (Id)
    );

    CREATE INDEX IX_kyc_ocr_Run      ON dbo.kyc_ocr_results (VerificationRunId);
    CREATE INDEX IX_kyc_ocr_Document ON dbo.kyc_ocr_results (DocumentId);
END
GO

------------------------------------------------------------------------------
-- 4. Verification summary on the application row, for cheap list rendering
------------------------------------------------------------------------------
IF NOT EXISTS (SELECT 1 FROM sys.columns
               WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'VerificationStatus')
BEGIN
    ALTER TABLE dbo.kyc_applications ADD VerificationStatus NVARCHAR(24) NULL;
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.columns
               WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'VerificationConfidence')
BEGIN
    ALTER TABLE dbo.kyc_applications ADD VerificationConfidence DECIMAL(5,2) NULL;
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.columns
               WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'VerifiedAt')
BEGIN
    ALTER TABLE dbo.kyc_applications ADD VerifiedAt DATETIME2(3) NULL;
END
GO
