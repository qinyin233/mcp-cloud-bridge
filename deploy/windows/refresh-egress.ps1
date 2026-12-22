# Run with PowerShell 7. Preserve ranges maintained manually for other providers.
$ErrorActionPreference = 'Stop'
$file = Join-Path (Split-Path -Parent $PSScriptRoot) 'egress.json'
$next = Get-Content -Raw -LiteralPath $file | ConvertFrom-Json -AsHashtable
$feed = Invoke-RestMethod -Uri 'https://openai.com/chatgpt-connectors.json' -MaximumRedirection 0 -TimeoutSec 30
# Grok Bot publishes its MCP egress via the Cursor feed. Only use cloudAgents, not gitEgressProxy.
# https://docs.grok.com/grok-bot/mcp
# https://docs.grok.com/build/agents-window/cloud-agent/security-network
$grok = Invoke-RestMethod -Uri 'https://cursor.com/docs/ips.json' -MaximumRedirection 0 -TimeoutSec 30
if ($feed.prefixes -isnot [array] -or $grok.version -ne 1 -or $grok.cloudAgents -isnot [pscustomobject]) {
  throw 'Unexpected egress feed format.'
}
$openaiRanges = @($feed.prefixes | ForEach-Object { $_.ipv4Prefix; $_.ipv6Prefix } | Where-Object { $_ } | Sort-Object -Unique)
if ($openaiRanges.Count -ne $feed.prefixes.Count) { throw 'Review unexpected connector feed format.' }
$grokRanges = @(foreach ($cluster in $grok.cloudAgents.PSObject.Properties) {
  if ($cluster.Value -isnot [array] -or !$cluster.Value.Count) { throw 'Invalid Grok cluster.' }
  $cluster.Value
})
$updates = [ordered]@{ openai = $openaiRanges; grok = @($grokRanges | Sort-Object -Unique) }
foreach ($name in $updates.Keys) {
  $list = $updates[$name]
  if ($list.Count -lt 1 -or $list.Count -lt ($next[$name].Count / 2)) {
    throw "Review unexpected egress feed size change for $name"
  }
  foreach ($cidr in $list) {
    if ($cidr -isnot [string] -or $cidr -notmatch '^([a-fA-F0-9.:]+)/([1-9]\d{0,2})$') { throw "Invalid range for $name" }
    $literal = $Matches[1]
    $prefix = [int]$Matches[2]
    $address = [System.Net.IPAddress]::Parse($literal)
    $bits = $address.GetAddressBytes().Length * 8
    if ($prefix -lt 8 -or $prefix -gt $bits -or ($bits -eq 32 -and $address.ToString() -ne $literal)) {
      throw "Review unusual address or prefix for $name"
    }
  }
  Write-Output "$name $($next[$name].Count) -> $($list.Count)"
  $next[$name] = $list
}
$tmp = "$file.$([guid]::NewGuid()).tmp"
try {
  $next | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $tmp -Encoding utf8NoBOM
  [System.IO.File]::Move($tmp, $file, $true)
} finally {
  if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
}
Write-Output "Review manual ranges, rebuild WAF rules and restart the bridge."
