-- Columns added during the Phase 5.x / audit-fix work. Idempotent ADD COLUMN guards so a
-- fresh SQLite rebuild from migrations matches the live schema.
-- (DirectorsList holds the directors/partners roster JSON; ActivatedBy/At record who/when
--  a merchant was marked Live; DriveFolder* + IntegrationDetails back the Google sync.)
IF COL_LENGTH('dbo.kyc_applications', 'DirectorsList') IS NULL
    ALTER TABLE dbo.kyc_applications ADD DirectorsList NVARCHAR(MAX) NULL;
IF COL_LENGTH('dbo.kyc_applications', 'IntegrationDetails') IS NULL
    ALTER TABLE dbo.kyc_applications ADD IntegrationDetails NVARCHAR(MAX) NULL;
IF COL_LENGTH('dbo.kyc_applications', 'DriveFolderId') IS NULL
    ALTER TABLE dbo.kyc_applications ADD DriveFolderId NVARCHAR(255) NULL;
IF COL_LENGTH('dbo.kyc_applications', 'DriveFolderUrl') IS NULL
    ALTER TABLE dbo.kyc_applications ADD DriveFolderUrl NVARCHAR(MAX) NULL;
IF COL_LENGTH('dbo.kyc_applications', 'ActivatedBy') IS NULL
    ALTER TABLE dbo.kyc_applications ADD ActivatedBy NVARCHAR(255) NULL;
IF COL_LENGTH('dbo.kyc_applications', 'ActivatedAt') IS NULL
    ALTER TABLE dbo.kyc_applications ADD ActivatedAt DATETIME2(7) NULL;
