/*==============================================================================
  000 — Create the KYC database
  ------------------------------------------------------------------------------
  Run FIRST, once, against a fresh local SQL Server (connect to `master`).
  Safe to re-run: creates the database only if it does not already exist.

  The remaining scripts (001–003) run INSIDE this database, in order.
==============================================================================*/

IF DB_ID('KYC') IS NULL
BEGIN
    PRINT 'Creating database KYC...';
    CREATE DATABASE KYC;
END
ELSE
    PRINT 'Database KYC already exists - skipped.';
GO
