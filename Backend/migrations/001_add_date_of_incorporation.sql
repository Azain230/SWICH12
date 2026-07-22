-- Date of incorporation, captured on the KYC form for Pvt/Public Ltd companies only.
--
-- The KYC pipeline uses this to decide which SECP statutory forms an application
-- must contain: under 18 months -> Form 1; 18 months or older -> Form A + Form 29
-- (see formsForCompanyAge in the pipeline's config/constants.js). Without it the
-- verification engine cannot evaluate the required-document rule for companies.
--
-- NULL for sole proprietors and partnerships, which have no incorporation date.

IF NOT EXISTS (
    SELECT 1 FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.kyc_applications')
      AND name = 'DateOfIncorporation'
)
BEGIN
    ALTER TABLE dbo.kyc_applications ADD DateOfIncorporation DATE NULL;
END
GO
