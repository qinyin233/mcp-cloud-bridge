# Run with PowerShell 7. Public vendor egress feeds only. Never sends bridge credentials.
$ErrorActionPreference = 'Stop'
$file = Join-Path (Split-Path -Parent $PSScriptRoot) 'egress.json'
$old = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json -AsHashtable
$op = Invoke-RestMethod -Uri 'https://openai.com/chatgpt-connectors.json' -MaximumRedirection 0 -TimeoutSec 30
$gr = Invoke-RestMethod -Uri 'https://cursor.com/docs/ips.json' -MaximumRedirection 0 -TimeoutSec 30
$openai = @($op.prefixes | ForEach-Object { $_.ipv4Prefix; $_.ipv6Prefix } | Where-Object { $_ } | Sort-Object -Unique)
$grok = @($gr.cloudAgents.PSObject.Properties.Value | ForEach-Object { $_ } | Sort-Object -Unique)
if ($openai.Count -ne $op.prefixes.Count -or $gr.version -ne 1) { throw 'Unexpected feed format' }
# Anthropic publishes connector CIDRs in docs separately from a JSON feed:
# https://platform.claude.com/docs/en/api/ip-addresses
# Preserve manually managed entries, including custom IPv6 ranges.
$next = [ordered]@{}
foreach ($key in $old.psbase.Keys) { $next[$key] = $old[$key] }
$next['openai'] = $openai
$next['grok'] = $grok
foreach ($name in @('openai', 'claude', 'grok')) {
  if (-not $next.Contains($name)) { continue }
  $list = $next[$name]
  if ($list.Count -lt 1 -or $list.Count -lt ($old.$name.Count / 2)) { throw "Review unexpected shrink: $name" }
  foreach ($cidr in $list) {
    if ($cidr -notmatch '^(\d+\.\d+\.\d+\.\d+)/([1-9]\d?)$' -or
        [int]$Matches[2] -lt 8 -or [int]$Matches[2] -gt 32 -or
        ([System.Net.IPAddress]::Parse($Matches[1])).ToString() -ne $Matches[1]) {
      throw "Review new address format or prefix for $name"
    }
  }
  Write-Output "$name $($old.$name.Count) -> $($list.Count)"
}
$tmp = "$file.$([guid]::NewGuid()).tmp"
$next | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $tmp -Encoding utf8NoBOM
[System.IO.File]::Move($tmp, $file, $true)
Write-Output 'Updated deploy/egress.json. Rebuild WAF rules (npm run waf) and restart the bridge to apply.'
