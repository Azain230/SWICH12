/*==============================================================================
  003 — Seed a local admin account
  ------------------------------------------------------------------------------
  The admin panel login (/api/admin/login) looks up admin_users by Email and
  compares Password. Without a row there is no way into the admin panel, so this
  seeds one for local development.

  Run LAST, connected to the KYC database, after 001.

  Credentials (LOCAL DEVELOPMENT ONLY):
      email    : admin@swich.local
      password : admin123

  SECURITY: the backend stores and compares this password in PLAINTEXT. That is
  the application's existing behaviour, not introduced here. NEVER seed a real or
  reused password, and never run this against production.

  Idempotent: does nothing if the email already exists.
==============================================================================*/

SET NOCOUNT ON;
GO

IF NOT EXISTS (SELECT 1 FROM dbo.admin_users WHERE Email = 'admin@swich.local')
BEGIN
    DECLARE @adminId UNIQUEIDENTIFIER = NEWID();

    INSERT INTO dbo.admin_users (Id, Email, Password)
    VALUES (@adminId, 'admin@swich.local', 'admin123');

    INSERT INTO dbo.user_roles (UserId, Role)
    VALUES (@adminId, 'admin');

    PRINT 'Seeded admin: admin@swich.local / admin123 (LOCAL ONLY)';
END
ELSE
    PRINT 'Admin admin@swich.local already exists - skipped.';
GO
