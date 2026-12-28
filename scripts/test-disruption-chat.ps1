# Tests replies to a disruption alert on your own computer, without Meta's webhook.
# It signs each message the way Meta does, sends it to your local server and prints the reply.
#
# Start the server first (npm run dev), then in a second window:
#   powershell -ExecutionPolicy Bypass -File scripts/test-disruption-chat.ps1 -Phone +9715XXXXXXXX
#   powershell -ExecutionPolicy Bypass -File scripts/test-disruption-chat.ps1 -Phone +9715XXXXXXXX -Message 1
#
# With real WhatsApp keys in .env, the alert and the replies also arrive on that phone.
# Bookings are Duffel test bookings. Secrets from .env are never printed.
param(
  [Parameter(Mandatory = $true)][string]$Phone, # With country code, e.g. +9715XXXXXXXX
  [string]$Message,                             # Send only this message, then stop
  [int]$Port = 3000
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$baseUrl = "http://localhost:$Port"
$failed = 0

# ---- Settings ----
$settings = @{}
foreach ($line in Get-Content (Join-Path $PSScriptRoot '..\.env') -Encoding UTF8) {
  if ($line -match '^\s*([A-Z0-9_]+)\s*=\s*(.*)$') {
    $settings[$Matches[1]] = $Matches[2].Trim().Trim('"', "'")
  }
}
foreach ($name in 'META_WHATSAPP_APP_SECRET', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'DISRUPTION_API_KEY') {
  if (-not $settings[$name]) { throw "$name is missing in .env" }
}
if (-not "$($settings['DUFFEL_ACCESS_TOKEN'])".StartsWith('duffel_test_')) {
  throw 'DUFFEL_ACCESS_TOKEN is not a test key, so this script will not book anything.'
}
$digits = $Phone -replace '\D', ''
if ($digits.Length -lt 10 -or $digits.StartsWith('0')) {
  throw 'Write the phone number with its country code, e.g. +9715XXXXXXXX.'
}
$traveler = "whatsapp:+$digits"

# ---- Helpers ----
function Get-Rows([string]$Query) {
  $key = $settings['SUPABASE_SERVICE_ROLE_KEY']
  $uri = "$($settings['SUPABASE_URL'].TrimEnd('/'))/rest/v1/$Query"
  # Supabase refuses secret keys from PowerShell's default browser-like name
  $response = Invoke-WebRequest -UseBasicParsing -Uri $uri -UserAgent 'najm-local-test' -Headers @{ apikey = $key; Authorization = "Bearer $key" }
  $json = [Text.Encoding]::UTF8.GetString($response.RawContentStream.ToArray())
  # Two steps: Windows PowerShell passes a JSON list on as one object
  $rows = ConvertFrom-Json $json
  return @($rows | Where-Object { $_ })
}

function Get-LastReply {
  $person = [Uri]::EscapeDataString($traveler)
  return Get-Rows "session_messages?phone_number=eq.$person&role=eq.assistant&select=id,agent,content&order=id.desc&limit=1" |
    Select-Object -First 1
}

# Sends one signed message and waits for the saved reply
function Send-ChatMessage([string]$Text) {
  $before = Get-LastReply
  $payload = @{
    object = 'whatsapp_business_account'
    entry  = @(@{ changes = @(@{ field = 'messages'; value = @{
      messages = @(@{
        id = "wamid.local-$([guid]::NewGuid())"; from = $digits; type = 'text'; text = @{ body = $Text }
      })
    } }) })
  } | ConvertTo-Json -Depth 10 -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($payload)
  $hmac = New-Object Security.Cryptography.HMACSHA256 (, [Text.Encoding]::UTF8.GetBytes($settings['META_WHATSAPP_APP_SECRET']))
  $signature = 'sha256=' + (-join ($hmac.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') }))
  Invoke-RestMethod -Method Post -Uri "$baseUrl/webhook/whatsapp" -Body $bytes -ContentType 'application/json' `
    -Headers @{ 'X-Hub-Signature-256' = $signature } | Out-Null

  Write-Host "`nYou: $Text" -ForegroundColor Cyan
  $giveUpAt = (Get-Date).AddSeconds(75)
  while ((Get-Date) -lt $giveUpAt) {
    Start-Sleep -Seconds 1
    $reply = Get-LastReply
    if ($reply -and (-not $before -or $reply.id -ne $before.id)) {
      Write-Host "[$($reply.agent)] $($reply.content)"
      return $reply
    }
  }
  throw 'No reply after 75 seconds. Look at the server window for the error.'
}

function Assert-That([bool]$Ok, [string]$What) {
  if ($Ok) { Write-Host "  PASS  $What" -ForegroundColor Green }
  else { Write-Host "  FAIL  $What" -ForegroundColor Red; $script:failed++ }
}

if ($Message) { Send-ChatMessage $Message | Out-Null; return }

# ---- Full test ----
$person = [Uri]::EscapeDataString($traveler)
$order = Get-Rows "orders?phone_number=eq.$person&status=eq.confirmed&select=id,flight&order=created_at.desc" |
  Where-Object { -not $_.flight.returnFlight } | Select-Object -First 1
$traveled = Get-Rows "profiles?phone_number=eq.$person&select=id"
if (-not $order -and -not $traveled) {
  throw 'This number has no booking and no traveler details, so CONFIRM cannot book. Book a one-way test flight in the chat first.'
}

# The same alert is sent only once in 10 minutes, so each run uses another delay
$alert = @{
  phoneNumber = $traveler; status = 'DELAYED'; delayMinutes = (Get-Random -Minimum 120 -Maximum 600)
  passengerCount = 1; language = 'en'
}
if ($order) {
  $alert.orderId = $order.id
} else {
  Write-Host 'No one-way booking found for this number, so cancelling the old ticket is not tested.' -ForegroundColor Yellow
  $alert.originIata = 'DXB'; $alert.destinationIata = 'LHR'; $alert.flightNumber = 'EK 924'
  $alert.departureDate = (Get-Date).AddDays(20).ToString('yyyy-MM-dd')
}
$event = Invoke-RestMethod -Method Post -Uri "$baseUrl/api/trigger-disruption" -ContentType 'application/json' `
  -Headers @{ 'x-disruption-key' = $settings['DISRUPTION_API_KEY'] } -Body ($alert | ConvertTo-Json)
Write-Host "Alert $($event.disruptionEventId): $(@($event.options).Count) option(s)"
Assert-That $event.whatsappAlert.sent "The alert was sent ($($event.whatsappAlert.reason))"
if (-not $event.whatsappAlert.sent) { throw 'Without a sent alert, "1" keeps its normal meaning. Stopping.' }

$booked = { Get-Rows "disruption_rebookings?disruption_event_id=eq.$($event.disruptionEventId)&status=in.(confirmed,expired_refreshed)&select=new_pnr" }

$reply = Send-ChatMessage '1'
Assert-That ($reply.agent -eq 'disruption_agent') '"1" went to Agent 3'
Assert-That ($reply.content -match 'CONFIRM') 'It shows the details and asks for CONFIRM'
Assert-That ($reply.content -match 'Old ticket') 'It says what happens to the old ticket'
Assert-That (@(& $booked).Count -eq 0) 'Nothing is booked yet'

$reply = Send-ChatMessage 'CONFIRM'
if ($reply.content -match 'offer changed') { $reply = Send-ChatMessage 'CONFIRM' } # New price: agree again
if ($reply.content -match 'did not accept' -and @($event.options).Count -gt 1) {
  # Duffel's test system cannot issue tickets for every airline
  Write-Host '  The airline refused option 1, so trying option 2.' -ForegroundColor Yellow
  Send-ChatMessage '2' | Out-Null
  $reply = Send-ChatMessage 'CONFIRM'
}
Assert-That ($reply.content -match 'PNR') 'CONFIRM booked the new flight'
$bookings = @(& $booked).Count
Assert-That ($bookings -eq 1) 'The booking is saved'
if ($order) {
  $status = (Get-Rows "orders?id=eq.$($order.id)&select=status")[0].status
  Write-Host "  Old booking is now: $status (cancelled = refunded, rebooked = kept because it has no refund)"
  Assert-That ($status -in 'cancelled', 'rebooked') 'The old booking cannot be rebooked again'
}

Send-ChatMessage 'CONFIRM' | Out-Null
Assert-That (@(& $booked).Count -eq $bookings) 'A second CONFIRM books nothing'

$reply = Send-ChatMessage "New search: Dubai to London on $((Get-Date).AddDays(30).ToString('yyyy-MM-dd')), one way, one bag"
Assert-That ($reply.agent -eq 'search_agent') 'A new search goes back to Agent 1'

if ($failed) { Write-Host "`n$failed check(s) failed." -ForegroundColor Red; exit 1 }
Write-Host "`nAll checks passed." -ForegroundColor Green
