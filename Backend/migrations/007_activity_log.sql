-- Phase 3 (#4 User Activity + #14 Logging): a single append-only stream of
-- user actions ('user' kind: login/logout/view/approve/decline/agreement…) and
-- system events ('system' kind: OCR/crawl/agreement/background failures). Searchable
-- via GET /api/admin/activity_log. Notifications (#3) are derived from audit_log.
IF NOT EXISTS (SELECT * FROM sys.tables WHERE name = 'activity_log')
BEGIN
    CREATE TABLE dbo.activity_log (
        Id UNIQUEIDENTIFIER DEFAULT (newid()) NOT NULL,
        Kind NVARCHAR(20) DEFAULT ('user') NOT NULL,     -- 'user' | 'system'
        Actor NVARCHAR(MAX) NOT NULL,                    -- email or 'System'
        ActorRole NVARCHAR(40) NULL,
        Action NVARCHAR(80) NOT NULL,                    -- login, logout, merchant_viewed, approved, ...
        ApplicationId UNIQUEIDENTIFIER NULL,
        Details NVARCHAR(MAX) DEFAULT ('{}') NULL,
        IpAddress NVARCHAR(64) NULL,
        CreatedAt DATETIME2(7) DEFAULT (getdate()) NULL,
        CONSTRAINT PK_activity_log PRIMARY KEY (Id)
    );
    PRINT '  created dbo.activity_log';
END
