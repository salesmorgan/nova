<#
.SYNOPSIS
  Creates a self-signed code-signing certificate for local installer tests.

.DESCRIPTION
  This is the development half of the signing setup: it proves the pipeline
  (thumbprint or PFX -> signtool -> verify) without a purchased certificate.
  A self-signed certificate is NOT trusted by other machines; Windows SmartScreen
  will still warn, so distribution still needs a certificate you own.

  The certificate goes into Cert:\CurrentUser\My and is exported next to the
  script (PFX + CER) unless -NoExport is passed.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/dev-certificate.ps1 -Password 'dev-only'
#>
param(
  [string]$Subject = "CN=Nova Development",
  [string]$OutDir = (Join-Path $PSScriptRoot "..\.secrets"),
  [string]$Password = "nova-dev",
  [int]$Years = 2,
  [switch]$NoExport,
  [switch]$Force
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $OutDir)) {
  New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
}
$pfxPath = Join-Path $OutDir "nova-dev.pfx"
$cerPath = Join-Path $OutDir "nova-dev.cer"

$existing = Get-ChildItem Cert:\CurrentUser\My | Where-Object { $_.Subject -eq $Subject } | Select-Object -First 1
if ($existing -and -not $Force) {
  Write-Host "Using the existing certificate:" $existing.Thumbprint
  $cert = $existing
} else {
  $cert = New-SelfSignedCertificate `
    -Type CodeSigningCert `
    -Subject $Subject `
    -KeyAlgorithm RSA `
    -KeyLength 3072 `
    -HashAlgorithm SHA256 `
    -CertStoreLocation "Cert:\CurrentUser\My" `
    -NotAfter (Get-Date).AddYears($Years) `
    -KeyExportPolicy Exportable
  Write-Host "Created certificate:" $cert.Thumbprint
}

if (-not $NoExport) {
  $secure = ConvertTo-SecureString -String $Password -Force -AsPlainText
  Export-PfxCertificate -Cert $cert -FilePath $pfxPath -Password $secure | Out-Null
  Export-Certificate -Cert $cert -FilePath $cerPath | Out-Null
  Write-Host "Exported:" $pfxPath
  Write-Host "Exported:" $cerPath
}

Write-Host ""
Write-Host "Thumbprint mode (certificate already in CurrentUser\My):"
Write-Host "  `$env:NOVA_SIGN_CERT_THUMBPRINT = '$($cert.Thumbprint)'"
Write-Host ""
Write-Host "PFX mode (the password stays in the environment):"
Write-Host "  `$env:NOVA_SIGN_PFX = '$pfxPath'"
Write-Host "  `$env:NOVA_SIGN_PFX_PASSWORD = '$Password'"
Write-Host ""
Write-Host "Then: pnpm installer:build   (in apps/desktop)"
