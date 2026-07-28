/*==============================================================================
  Swich KYC — OCR / verification schema extension
  ------------------------------------------------------------------------------
  Adds everything the OCR/KYC verification pipeline needs to an EXISTING database.

  SAFETY
    - Additive only. No DROP, no data modification, no column type changes.
    - Every new column is NULLable with no default, so each ALTER is a
      metadata-only operation: instant, no table rewrite, no long lock.
    - Fully idempotent — running it twice changes nothing the second time.
    - Aborts before making any change if the database does not look as expected.

  RUN
    Open in SSMS against the KYC database and Execute. It is written as one run.
    Take a backup first regardless: this is a production database.

  NOTE ON PROVENANCE
    The live schema could not be inspected from the development machine, so the
    expectations below were reconstructed from the queries in send-kyc-email.ts.
    Section 0 verifies those expectations and stops with a clear message rather
    than half-applying if anything differs.
==============================================================================*/

SET NOCOUNT ON;
SET XACT_ABORT ON;
GO

/*==============================================================================
  SECTION 0 — Preflight
  Verify the assumptions this script depends on before changing anything.
==============================================================================*/
PRINT '--- Section 0: preflight ---';
GO

/*
  Aborting is done with SET NOEXEC ON, not RAISERROR.

  Two reasons, both of which would otherwise make the guards useless:
    - GO splits this file into separate batches, and RAISERROR (even at high
      severity) only aborts the CURRENT batch — every later section would still
      run, half-applying the migration.
    - RAISERROR at severity 20+ with WITH LOG requires sysadmin, which the
      application login is unlikely to have; the guard itself would error.

  NOEXEC persists across batches for the rest of the session: SQL Server compiles
  but does not execute. It is switched off again in Section 7.
*/

IF OBJECT_ID('dbo.kyc_applications', 'U') IS NULL
BEGIN
    PRINT 'ABORT: dbo.kyc_applications not found. Are you connected to the KYC database?';
    SET NOEXEC ON;
END
GO

-- Foreign keys require a PRIMARY KEY or UNIQUE constraint on the referenced column.
-- Without one, every FK below fails; better to say so up front than part-way through.
IF OBJECT_ID('dbo.kyc_applications', 'U') IS NOT NULL
   AND NOT EXISTS (
    SELECT 1
    FROM sys.key_constraints kc
    JOIN sys.index_columns ic ON ic.object_id = kc.parent_object_id AND ic.index_id = kc.unique_index_id
    JOIN sys.columns c        ON c.object_id  = ic.object_id        AND c.column_id = ic.column_id
    WHERE kc.parent_object_id = OBJECT_ID('dbo.kyc_applications')
      AND kc.type IN ('PK', 'UQ')
      AND c.name = 'Id'
)
BEGIN
    PRINT 'ABORT: dbo.kyc_applications.Id has no PRIMARY KEY or UNIQUE constraint; foreign keys cannot reference it.';
    SET NOEXEC ON;
END
GO

-- The child tables declare ApplicationId as UNIQUEIDENTIFIER. A type mismatch
-- would fail at FK creation with a much less obvious message.
IF OBJECT_ID('dbo.kyc_applications', 'U') IS NOT NULL
   AND NOT EXISTS (
    SELECT 1 FROM sys.columns c
    JOIN sys.types t ON t.user_type_id = c.user_type_id
    WHERE c.object_id = OBJECT_ID('dbo.kyc_applications') AND c.name = 'Id' AND t.name = 'uniqueidentifier'
)
BEGIN
    PRINT 'ABORT: dbo.kyc_applications.Id is not UNIQUEIDENTIFIER. Adjust the ApplicationId column types below to match.';
    SET NOEXEC ON;
END
GO

PRINT 'Preflight OK.';
GO


/*==============================================================================
  SECTION 1 — dbo.kyc_applications: new columns

  All NULLable with no default => metadata-only, safe on a live table.
==============================================================================*/
PRINT '--- Section 1: kyc_applications columns ---';
GO

-- Drives which SECP statutory forms are required. Under 18 months a company files
-- Form 1; at 18 months or older, Form A + Form 29. Without this the engine cannot
-- evaluate the required-document rule for companies, and a missing mandatory
-- document is a hard reject.
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'DateOfIncorporation')
BEGIN
    ALTER TABLE dbo.kyc_applications ADD DateOfIncorporation DATE NULL;
    PRINT '  + DateOfIncorporation';
END
GO

-- Latest automated verdict, denormalised onto the application row so the admin
-- list can render hundreds of rows without joining to the runs table.
-- Deliberately SEPARATE from the existing Status column: Status is the human
-- workflow state and a re-run must never overwrite a reviewer's decision.
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'VerificationStatus')
BEGIN
    ALTER TABLE dbo.kyc_applications ADD VerificationStatus NVARCHAR(24) NULL;
    PRINT '  + VerificationStatus';
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'VerificationConfidence')
BEGIN
    ALTER TABLE dbo.kyc_applications ADD VerificationConfidence DECIMAL(5,2) NULL;
    PRINT '  + VerificationConfidence';
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'VerifiedAt')
BEGIN
    ALTER TABLE dbo.kyc_applications ADD VerifiedAt DATETIME2(3) NULL;
    PRINT '  + VerifiedAt';
END
GO

-- Pointer to the newest run, so the detail view can fetch the full payload in one
-- hop. No FK: kyc_verification_runs already cascades from kyc_applications, and a
-- reverse FK would create the multiple-cascade-path cycle SQL Server rejects.
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'LatestVerificationRunId')
BEGIN
    ALTER TABLE dbo.kyc_applications ADD LatestVerificationRunId UNIQUEIDENTIFIER NULL;
    PRINT '  + LatestVerificationRunId';
END
GO

-- SECP incorporation details. The engine extracts these from the Certificate of
-- Incorporation and compares them to what the merchant declared. The Swich form
-- does not collect them today, so they start NULL and are auto-filled from OCR
-- when confidence is high enough — which is exactly the pipeline's autofill path.
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'RegistrationNumber')
BEGIN
    ALTER TABLE dbo.kyc_applications ADD RegistrationNumber NVARCHAR(64) NULL;
    PRINT '  + RegistrationNumber';
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'PlaceOfIncorporation')
BEGIN
    ALTER TABLE dbo.kyc_applications ADD PlaceOfIncorporation NVARCHAR(128) NULL;
    PRINT '  + PlaceOfIncorporation';
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'RegistrationAuthority')
BEGIN
    ALTER TABLE dbo.kyc_applications ADD RegistrationAuthority NVARCHAR(128) NULL;
    PRINT '  + RegistrationAuthority';
END
GO

-- Swich collects ONE address; the engine checks the head office against the NTN
-- certificate and the outlet against the utility bill. Until the form collects
-- both, the single Address is compared twice. This column lets the two checks
-- become independent later without another migration.
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'OutletAddress')
BEGIN
    ALTER TABLE dbo.kyc_applications ADD OutletAddress NVARCHAR(512) NULL;
    PRINT '  + OutletAddress';
END
GO

-- JSON map: { "<column>": { "source": "ocr|form", "confidence": 0-100 } }.
-- Records WHICH values came from a document rather than the merchant, so a
-- reviewer can see that e.g. RegistrationNumber was read off a scan at 91%
-- confidence rather than typed in. Without it, an auto-filled value is
-- indistinguishable from a declared one.
IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = 'FieldMetadata')
BEGIN
    ALTER TABLE dbo.kyc_applications ADD FieldMetadata NVARCHAR(MAX) NULL;
    PRINT '  + FieldMetadata';
END
GO


/*==============================================================================
  SECTION 2 — dbo.kyc_documents (new)

  One row per uploaded document VERSION. Documents are never overwritten, so a
  replaced upload stays auditable.
==============================================================================*/
PRINT '--- Section 2: kyc_documents ---';
GO

IF OBJECT_ID('dbo.kyc_documents', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.kyc_documents (
        Id              UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_kyc_documents_Id        DEFAULT NEWID(),
        ApplicationId   UNIQUEIDENTIFIER NOT NULL,

        -- Swich upload slot ('ntn_company'). Kept next to DocumentType so a reviewer
        -- can see which form field the file arrived through.
        Slot            NVARCHAR(64)     NOT NULL,
        -- Pipeline document type ('ntn'). What the verification engine reads.
        DocumentType    NVARCHAR(64)     NOT NULL,

        FileName        NVARCHAR(512)    NOT NULL,
        -- Path relative to the uploads root, so rows survive the folder moving.
        RelativePath    NVARCHAR(1024)   NOT NULL,
        MimeType        NVARCHAR(128)    NULL,
        FileSize        BIGINT           NULL,

        -- SHA-256 of the bytes. Load-bearing beyond integrity: this is the OCR
        -- cache key, so a file uploaded into two slots is read once, not twice.
        FileHash        CHAR(64)         NULL,

        OcrStatus       NVARCHAR(16)     NOT NULL CONSTRAINT DF_kyc_documents_OcrStatus DEFAULT 'pending',
        OcrConfidence   DECIMAL(5,2)     NULL,
        -- { engine, pages, full_text, confidence, file_hash }. Bounding boxes are
        -- stripped before caching to keep this small.
        OcrCache        NVARCHAR(MAX)    NULL,
        OcrMs           INT              NULL,
        OcrCachedAt     DATETIME2(3)     NULL,

        Version         INT              NOT NULL CONSTRAINT DF_kyc_documents_Version   DEFAULT 1,

        UploadedAt      DATETIME2(3)     NOT NULL CONSTRAINT DF_kyc_documents_UploadedAt DEFAULT SYSUTCDATETIME(),
        CreatedAt       DATETIME2(3)     NOT NULL CONSTRAINT DF_kyc_documents_CreatedAt  DEFAULT SYSUTCDATETIME(),
        UpdatedAt       DATETIME2(3)     NOT NULL CONSTRAINT DF_kyc_documents_UpdatedAt  DEFAULT SYSUTCDATETIME(),
        DeletedAt       DATETIME2(3)     NULL,

        CONSTRAINT PK_kyc_documents        PRIMARY KEY (Id),
        CONSTRAINT UQ_kyc_documents_Version UNIQUE (ApplicationId, Slot, Version),
        CONSTRAINT CK_kyc_documents_OcrStatus
            CHECK (OcrStatus IN ('pending', 'running', 'done', 'failed', 'skipped')),
        CONSTRAINT CK_kyc_documents_OcrCache_Json
            CHECK (OcrCache IS NULL OR ISJSON(OcrCache) = 1)
    );
    PRINT '  created dbo.kyc_documents';
END
ELSE
    PRINT '  dbo.kyc_documents already exists - skipped';
GO


/*==============================================================================
  SECTION 3 — dbo.kyc_verification_runs (new)

  One row per verification attempt. 'verifying' marks in-flight work: runs live in
  Node process memory, so this row is the only way to find a run interrupted by a
  restart.
==============================================================================*/
PRINT '--- Section 3: kyc_verification_runs ---';
GO

IF OBJECT_ID('dbo.kyc_verification_runs', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.kyc_verification_runs (
        Id              UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_kyc_runs_Id        DEFAULT NEWID(),
        ApplicationId   UNIQUEIDENTIFIER NOT NULL,

        Status          NVARCHAR(24)     NOT NULL,
        Confidence      DECIMAL(5,2)     NULL,
        -- Merchant-facing wording.
        Reason          NVARCHAR(MAX)    NULL,
        -- Internal detail: which rules fired. Never shown to the merchant.
        TechnicalReason NVARCHAR(MAX)    NULL,

        StartedAt       DATETIME2(3)     NOT NULL CONSTRAINT DF_kyc_runs_StartedAt DEFAULT SYSUTCDATETIME(),
        CompletedAt     DATETIME2(3)     NULL,
        DurationMs      INT              NULL,

        AiModel         NVARCHAR(128)    NULL,   -- 'ollama:llama3.1' or 'rule-engine'
        OcrEngine       NVARCHAR(128)    NULL,   -- 'rapidocr-v4mobile+v5server'

        -- Full payload: { validation, roster, website, decision, audit }.
        Result          NVARCHAR(MAX)    NULL,

        CreatedAt       DATETIME2(3)     NOT NULL CONSTRAINT DF_kyc_runs_CreatedAt DEFAULT SYSUTCDATETIME(),

        CONSTRAINT PK_kyc_verification_runs PRIMARY KEY (Id),
        CONSTRAINT CK_kyc_runs_Status
            CHECK (Status IN ('verifying', 'pass', 'manual_review', 'reject', 'error')),
        CONSTRAINT CK_kyc_runs_Result_Json
            CHECK (Result IS NULL OR ISJSON(Result) = 1)
    );
    PRINT '  created dbo.kyc_verification_runs';
END
ELSE
    PRINT '  dbo.kyc_verification_runs already exists - skipped';
GO


/*==============================================================================
  SECTION 4 — dbo.kyc_ocr_results (new)

  One row per extracted field, per run. This is the audit trail answering "where
  did this value come from, and how sure were we?"
==============================================================================*/
PRINT '--- Section 4: kyc_ocr_results ---';
GO

IF OBJECT_ID('dbo.kyc_ocr_results', 'U') IS NULL
BEGIN
    CREATE TABLE dbo.kyc_ocr_results (
        Id                UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_kyc_ocr_Id        DEFAULT NEWID(),
        ApplicationId     UNIQUEIDENTIFIER NOT NULL,
        DocumentId        UNIQUEIDENTIFIER NULL,
        VerificationRunId UNIQUEIDENTIFIER NULL,

        DocumentName      NVARCHAR(512)    NULL,
        FieldName         NVARCHAR(128)    NOT NULL,   -- 'ntn', 'father_name', ...
        OcrValue          NVARCHAR(MAX)    NULL,
        Confidence        DECIMAL(5,2)     NULL,       -- 0.00 - 100.00
        -- 'regex' | 'llm' | 'label:same-line' | 'label:+N' — distinguishes a
        -- deterministic read from a model's interpretation, which matters when a
        -- reviewer is deciding how much to trust a value.
        ExtractionMethod  NVARCHAR(32)     NULL,
        PageNumber        INT              NULL,
        BoundingBox       NVARCHAR(256)    NULL,       -- {x,y,w,h} for highlighting

        CreatedAt         DATETIME2(3)     NOT NULL CONSTRAINT DF_kyc_ocr_CreatedAt DEFAULT SYSUTCDATETIME(),

        CONSTRAINT PK_kyc_ocr_results PRIMARY KEY (Id),
        CONSTRAINT CK_kyc_ocr_BoundingBox_Json
            CHECK (BoundingBox IS NULL OR ISJSON(BoundingBox) = 1)
    );
    PRINT '  created dbo.kyc_ocr_results';
END
ELSE
    PRINT '  dbo.kyc_ocr_results already exists - skipped';
GO


/*==============================================================================
  SECTION 5 — Indexes
==============================================================================*/
PRINT '--- Section 5: indexes ---';
GO

-- Every verification run starts by listing an application's live documents.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_kyc_documents_Application' AND object_id = OBJECT_ID('dbo.kyc_documents'))
BEGIN
    CREATE INDEX IX_kyc_documents_Application ON dbo.kyc_documents (ApplicationId) WHERE DeletedAt IS NULL;
    PRINT '  + IX_kyc_documents_Application';
END
GO

-- Lets a re-run reuse OCR across applications when the same bytes were uploaded
-- twice — common for shared director CNIC packages.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_kyc_documents_FileHash' AND object_id = OBJECT_ID('dbo.kyc_documents'))
BEGIN
    CREATE INDEX IX_kyc_documents_FileHash ON dbo.kyc_documents (FileHash) WHERE FileHash IS NOT NULL;
    PRINT '  + IX_kyc_documents_FileHash';
END
GO

-- "Latest run for this application" — the detail view's main query.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_kyc_runs_Application' AND object_id = OBJECT_ID('dbo.kyc_verification_runs'))
BEGIN
    CREATE INDEX IX_kyc_runs_Application ON dbo.kyc_verification_runs (ApplicationId, StartedAt DESC);
    PRINT '  + IX_kyc_runs_Application';
END
GO

-- Finds runs orphaned by a process restart, so they can be re-queued at startup.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_kyc_runs_InFlight' AND object_id = OBJECT_ID('dbo.kyc_verification_runs'))
BEGIN
    CREATE INDEX IX_kyc_runs_InFlight ON dbo.kyc_verification_runs (Status) WHERE Status = 'verifying';
    PRINT '  + IX_kyc_runs_InFlight';
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_kyc_ocr_Run' AND object_id = OBJECT_ID('dbo.kyc_ocr_results'))
BEGIN
    CREATE INDEX IX_kyc_ocr_Run ON dbo.kyc_ocr_results (VerificationRunId);
    PRINT '  + IX_kyc_ocr_Run';
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_kyc_ocr_Document' AND object_id = OBJECT_ID('dbo.kyc_ocr_results'))
BEGIN
    CREATE INDEX IX_kyc_ocr_Document ON dbo.kyc_ocr_results (DocumentId);
    PRINT '  + IX_kyc_ocr_Document';
END
GO

-- Admin list filters on the automated verdict.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_kyc_applications_VerificationStatus' AND object_id = OBJECT_ID('dbo.kyc_applications'))
BEGIN
    CREATE INDEX IX_kyc_applications_VerificationStatus ON dbo.kyc_applications (VerificationStatus) WHERE VerificationStatus IS NOT NULL;
    PRINT '  + IX_kyc_applications_VerificationStatus';
END
GO


/*==============================================================================
  SECTION 6 — Foreign keys

  CASCADE APPEARS ON EXACTLY ONE PATH PER TABLE, DELIBERATELY.

  kyc_ocr_results references applications, documents AND runs. If more than one of
  those cascaded, SQL Server would reject the schema with error 1785 ("may cause
  cycles or multiple cascade paths"), because deleting an application would reach
  kyc_ocr_results by several routes at once.

  So: documents and runs cascade from the application; ocr_results does not. The
  trade-off is that deleting an application row requires clearing kyc_ocr_results
  first — see the note at the end of this script. Swich never deletes applications
  today, so this is a theoretical cost, and the benefit is that the extraction
  audit trail cannot be silently destroyed.
==============================================================================*/
PRINT '--- Section 6: foreign keys ---';
GO

IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_kyc_documents_Application')
BEGIN
    ALTER TABLE dbo.kyc_documents WITH CHECK
        ADD CONSTRAINT FK_kyc_documents_Application
        FOREIGN KEY (ApplicationId) REFERENCES dbo.kyc_applications (Id) ON DELETE CASCADE;
    PRINT '  + FK_kyc_documents_Application (CASCADE)';
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_kyc_runs_Application')
BEGIN
    ALTER TABLE dbo.kyc_verification_runs WITH CHECK
        ADD CONSTRAINT FK_kyc_runs_Application
        FOREIGN KEY (ApplicationId) REFERENCES dbo.kyc_applications (Id) ON DELETE CASCADE;
    PRINT '  + FK_kyc_runs_Application (CASCADE)';
END
GO

-- NO ACTION on all three: see the block comment above.
IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_kyc_ocr_Application')
BEGIN
    ALTER TABLE dbo.kyc_ocr_results WITH CHECK
        ADD CONSTRAINT FK_kyc_ocr_Application
        FOREIGN KEY (ApplicationId) REFERENCES dbo.kyc_applications (Id);
    PRINT '  + FK_kyc_ocr_Application (NO ACTION)';
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_kyc_ocr_Document')
BEGIN
    ALTER TABLE dbo.kyc_ocr_results WITH CHECK
        ADD CONSTRAINT FK_kyc_ocr_Document
        FOREIGN KEY (DocumentId) REFERENCES dbo.kyc_documents (Id);
    PRINT '  + FK_kyc_ocr_Document (NO ACTION)';
END
GO

IF NOT EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = 'FK_kyc_ocr_Run')
BEGIN
    ALTER TABLE dbo.kyc_ocr_results WITH CHECK
        ADD CONSTRAINT FK_kyc_ocr_Run
        FOREIGN KEY (VerificationRunId) REFERENCES dbo.kyc_verification_runs (Id);
    PRINT '  + FK_kyc_ocr_Run (NO ACTION)';
END
GO


/*==============================================================================
  SECTION 7 — Verification report
==============================================================================*/
PRINT '';
PRINT '=== Result ===';
GO

/*
  Reports what SHOULD exist against what does, so a missing object shows up as a
  row saying MISSING rather than as an absent row nobody notices.
*/
WITH expected AS (
    SELECT 'table' AS Item, 'kyc_documents'           AS Name UNION ALL
    SELECT 'table', 'kyc_verification_runs'                    UNION ALL
    SELECT 'table', 'kyc_ocr_results'                          UNION ALL
    SELECT 'column', 'DateOfIncorporation'                     UNION ALL
    SELECT 'column', 'VerificationStatus'                      UNION ALL
    SELECT 'column', 'VerificationConfidence'                  UNION ALL
    SELECT 'column', 'VerifiedAt'                              UNION ALL
    SELECT 'column', 'LatestVerificationRunId'                 UNION ALL
    SELECT 'column', 'RegistrationNumber'                      UNION ALL
    SELECT 'column', 'PlaceOfIncorporation'                    UNION ALL
    SELECT 'column', 'RegistrationAuthority'                   UNION ALL
    SELECT 'column', 'OutletAddress'                           UNION ALL
    SELECT 'column', 'FieldMetadata'                           UNION ALL
    SELECT 'foreign key', 'FK_kyc_documents_Application'       UNION ALL
    SELECT 'foreign key', 'FK_kyc_runs_Application'            UNION ALL
    SELECT 'foreign key', 'FK_kyc_ocr_Application'             UNION ALL
    SELECT 'foreign key', 'FK_kyc_ocr_Document'                UNION ALL
    SELECT 'foreign key', 'FK_kyc_ocr_Run'                     UNION ALL
    SELECT 'index', 'IX_kyc_documents_Application'             UNION ALL
    SELECT 'index', 'IX_kyc_documents_FileHash'                UNION ALL
    SELECT 'index', 'IX_kyc_runs_Application'                  UNION ALL
    SELECT 'index', 'IX_kyc_runs_InFlight'                     UNION ALL
    SELECT 'index', 'IX_kyc_ocr_Run'                           UNION ALL
    SELECT 'index', 'IX_kyc_ocr_Document'                      UNION ALL
    SELECT 'index', 'IX_kyc_applications_VerificationStatus'
)
SELECT e.Item, e.Name,
       CASE WHEN (e.Item = 'table'       AND EXISTS (SELECT 1 FROM sys.tables       WHERE name = e.Name))
              OR (e.Item = 'column'      AND EXISTS (SELECT 1 FROM sys.columns      WHERE object_id = OBJECT_ID('dbo.kyc_applications') AND name = e.Name))
              OR (e.Item = 'foreign key' AND EXISTS (SELECT 1 FROM sys.foreign_keys WHERE name = e.Name))
              OR (e.Item = 'index'       AND EXISTS (SELECT 1 FROM sys.indexes      WHERE name = e.Name))
            THEN 'OK' ELSE '*** MISSING ***' END AS Status
FROM expected e
ORDER BY CASE e.Item WHEN 'table' THEN 1 WHEN 'column' THEN 2 WHEN 'index' THEN 3 ELSE 4 END, e.Name;
GO

PRINT '';
PRINT 'Expected: 3 tables, 10 columns, 5 foreign keys, 7 indexes.';
PRINT 'Existing data untouched — this script only adds.';
PRINT '';
PRINT 'NOTE: because kyc_ocr_results does not cascade, deleting an application row';
PRINT 'requires clearing its extraction rows first:';
PRINT '    DELETE FROM dbo.kyc_ocr_results WHERE ApplicationId = @Id;';
PRINT '    DELETE FROM dbo.kyc_applications WHERE Id = @Id;   -- cascades the rest';
GO

-- Release the guard set in Section 0. Must be the last statement: without it a
-- failed preflight would leave the SSMS session unable to execute anything.
SET NOEXEC OFF;
GO
