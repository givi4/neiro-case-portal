# Opens the portal port to devices on the local subnet only, on Private networks only.
# Run once from an Administrator PowerShell window:
#   powershell -ExecutionPolicy Bypass -File scripts\allow-on-network.ps1
# To undo:
#   Remove-NetFirewallRule -DisplayName "Psychological Case Portal"

$port = (Get-Content (Join-Path $PSScriptRoot '..\config\portal.json') -Raw | ConvertFrom-Json).port

Get-NetFirewallRule -DisplayName 'Psychological Case Portal' -ErrorAction SilentlyContinue | Remove-NetFirewallRule

New-NetFirewallRule -DisplayName 'Psychological Case Portal' `
  -Direction Inbound -Action Allow -Protocol TCP -LocalPort $port `
  -Profile Private -RemoteAddress LocalSubnet | Out-Null

Write-Host "Firewall rule added for TCP port $port (Private networks, local subnet only)."

$public = Get-NetConnectionProfile | Where-Object { $_.NetworkCategory -eq 'Public' }
if ($public) {
  Write-Host ''
  Write-Host 'This network is set to Public, so the rule will not apply yet:' -ForegroundColor Yellow
  $public | ForEach-Object { Write-Host "  $($_.Name) ($($_.InterfaceAlias))" }
  Write-Host 'Only if you trust this network, set it to Private in Settings > Network & internet > Properties.'
}
