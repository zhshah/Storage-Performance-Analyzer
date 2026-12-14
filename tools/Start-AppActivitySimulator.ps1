#Requires -Version 5.1

<#
.SYNOPSIS
    Application activity simulator for the app-driven tests of Azure Storage Performance Analyzer: it stands in for a
    document application and uploads, downloads, edits, renames and deletes test documents on one storage account, on
    an on-premises folder (a local disk, an SMB share or NAS, an NFS mount), or on both at once, so an activity capture
    has real application activity to record.

.DESCRIPTION
    THIS SCRIPT WRITES TO THE STORAGE. The analyzer is read-only; this simulator plays the part of your application,
    so it creates, changes and deletes files. It works only in a folder of its own - appsim/<date>-<time>-<id>/ in the
    container, appsim-<date>-<time>-<id> in the on-premises folder - never touches anything else, and deletes
    everything it created at the end.

    -Target Azure (the default), OnPrem or Both. For Azure, the storage account is the one in the subscription,
    resource group and account name you give; any of them you leave out comes from the analyzer's settings
    (data\settings.json), so by default it is the account the analyzer captures. The account is looked up in Azure
    Resource Manager before anything is written: a wrong subscription, resource group or name stops the script. For
    OnPrem, -Path is the folder the application works in (default: the folder of the analyzer's last on-premises
    capture, or its on-premises target). With Both, every sub-test works on the account and on the folder at the same
    time, like a hybrid application, inside the same Start and Finish markers.

    It runs the sub-tests of an app-driven test one after another, the way a document application does them:
      Bulk upload                     new documents (Put Blob) and two large drawings in 4 MiB blocks
      Bulk download                   documents downloaded, others viewed (their first 64 KiB), a drawing downloaded
      Listing, search and properties  folders browsed, two searches by name, properties and metadata read
      Bulk modify                     open-edit-save, saves without reading, saves on the ETag (If-Match), property
                                      changes, a drawing saved again in blocks, snapshots created, read and deleted
      Bulk rename                     Copy Blob to the new name, then Delete Blob of the original
      Concurrent operations           three users at once: one uploads and opens a large drawing, two upload and
                                      open documents
      Many small operations (IOPS)    a burst of small requests: properties, previews, metadata and listings
      Response time (latency)         requests one at a time: properties, small reads and listings
      Bulk delete                     every document it created
    On-premises, the same sub-tests are file operations: files written and flushed (several at once), read (the
    first 64 KiB for a view), listed and searched, saved through a temporary file as Office does, overwritten, their
    attributes changed, renamed in their folder, and deleted. Reads skip the Windows file cache by default
    (-ReadCache Bypass), so the storage counters of the capture see them.
    Leave sub-tests out with -SubTests; the documents the others need are then written before the capture starts.

    With the analyzer running on this computer and a live capture of the same account (or of a folder that contains
    the simulator's folder), the simulator marks the start and finish of every sub-test in the capture and sets their
    planned numbers, so the live view and the report show each sub-test's period. It finds the analyzer on ports 8765
    to 8784 (or at -AnalyzerUrl) and reads the session token from the analyzer's page, as the browser does; when no
    capture runs yet, it waits for one. At the end it prints what it did and what the capture should report.

    Azure sign-in: Microsoft Entra ID with Azure CLI (az login) or Az PowerShell (Connect-AzAccount). -Auth Entra (the
    default) needs Storage Blob Data Contributor on the account or the container. -Auth Key reads the account key with
    your sign-in (the listKeys permission, for example Contributor) and works with a container SAS made from it, valid
    for 3 hours and kept in memory only. Looking up the account needs Reader on it. On-premises, the Windows user needs
    write access to the folder. Works with Windows PowerShell 5.1 and PowerShell 7+.

.PARAMETER Target
    Azure (default), OnPrem or Both. Without -Target: OnPrem when only -Path is given, else what the analyzer's last
    capture recorded, else Azure.

.PARAMETER Path
    The on-premises folder: a local folder (D:\AppData\Documents), a mapped drive, an SMB share or NAS
    (\\fileserver\share\documents) or an NFS mount. The simulator creates appsim-<id> in it and deletes it at the end.

.PARAMETER ReadCache
    On-premises reads: Bypass (default) reads unbuffered, from the storage, so the capture's storage counters see every
    read; Use reads through the Windows file cache, like an application that re-reads files it has just written.

.PARAMETER SubscriptionId
    The subscription of the storage account (default: the analyzer's settings).

.PARAMETER ResourceGroup
    The resource group of the storage account (default: the analyzer's settings).

.PARAMETER StorageAccount
    The name of the storage account (default: the analyzer's settings).

.PARAMETER Container
    An existing container of the account; the simulator works in a folder of its own in it (default: the analyzer's
    settings).

.PARAMETER SubTests
    The sub-tests to simulate, by name or as one comma-separated text: Upload, Download, Listing, Modify, Rename,
    Concurrent, Iops, Latency, Delete, or All (the default: all nine, in that order).

.PARAMETER Documents
    The number of test documents (10 to 500, default 20); the other figures follow from it.

.PARAMETER Parallel
    Documents uploaded, downloaded or deleted at the same time in the bulk sub-tests (1 to 32, default 4).

.PARAMETER Auth
    Entra (default): your Microsoft Entra ID sign-in. Key: the account key, read with your sign-in.

.PARAMETER PauseSeconds
    The pause between two sub-tests, so each is a separate block in the capture (0 to 300, default 8).

.PARAMETER UserAgent
    The user agent of the simulated application, as Azure's request logs record it; filter the capture on it to count
    only the simulator.

.PARAMETER AnalyzerUrl
    The analyzer's address, when it runs on a port outside 8765 to 8784 (for example http://localhost:9000/).

.PARAMETER DataPath
    The analyzer's data folder, for its settings (default: the data folder next to the analyzer).

.PARAMETER KeepFiles
    Keep the test documents: no Bulk delete sub-test and no clean-up.

.PARAMETER Force
    Start without asking and without waiting for a capture (for unattended runs).

.EXAMPLE
    .\tools\Start-AppActivitySimulator.ps1
    All nine sub-tests, on the subscription, resource group, account and container saved in the analyzer's settings.

.EXAMPLE
    .\tools\Start-AppActivitySimulator.ps1 -SubscriptionId 00000000-0000-0000-0000-000000000000 -ResourceGroup rg-docs -StorageAccount stdocsexample -Container documents

.EXAMPLE
    .\tools\Start-AppActivitySimulator.ps1 -SubTests Upload, Modify, Rename, Delete -Documents 40 -Auth Key

.EXAMPLE
    .\tools\Start-AppActivitySimulator.ps1 -Target OnPrem -Path \\fileserver\documents\perftest
    All nine sub-tests as file operations in \\fileserver\documents\perftest\appsim-<id>; no Azure sign-in needed.

.EXAMPLE
    .\tools\Start-AppActivitySimulator.ps1 -Target Both -Path D:\AppData\Documents
    Every sub-test on the analyzer's storage account and on D:\AppData\Documents at the same time.
#>
[CmdletBinding(PositionalBinding = $false)]
param(
    [ValidateSet('Azure', 'OnPrem', 'Both')]
    [string]$Target,
    [string]$Path,
    [ValidateSet('Bypass', 'Use')]
    [string]$ReadCache = 'Bypass',
    [string]$SubscriptionId,
    [string]$ResourceGroup,
    [string]$StorageAccount,
    [string]$Container,
    [string[]]$SubTests = @('All'),
    [ValidateRange(10, 500)]
    [int]$Documents = 20,
    [ValidateRange(1, 32)]
    [int]$Parallel = 4,
    [ValidateSet('Entra', 'Key')]
    [string]$Auth = 'Entra',
    [ValidateRange(0, 300)]
    [int]$PauseSeconds = 8,
    [ValidateLength(1, 200)]
    [string]$UserAgent = 'DocAppSimulator/1.0 (simulated document management application)',
    [string]$AnalyzerUrl,
    [string]$DataPath,
    [switch]$KeepFiles,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Net.Http
# Windows PowerShell 5.1 (.NET Framework): TLS 1.2 where an older default is set, more than two connections to the
# account at once, and no extra round trip before each upload. PowerShell 7 does not need them.
$tls = [Net.ServicePointManager]::SecurityProtocol
if ([int]$tls -ne 0 -and -not ($tls -band [Net.SecurityProtocolType]::Tls12)) { [Net.ServicePointManager]::SecurityProtocol = $tls -bor [Net.SecurityProtocolType]::Tls12 }
[Net.ServicePointManager]::DefaultConnectionLimit = 64
[Net.ServicePointManager]::Expect100Continue = $false

# The sub-tests in the order they run, with the code and the title the analyzer gives them.
$Catalog = @(
    [pscustomobject]@{ Key = 'Upload'; Code = 'UPLOAD'; Title = 'Bulk upload' }
    [pscustomobject]@{ Key = 'Download'; Code = 'DOWNLOAD'; Title = 'Bulk download' }
    [pscustomobject]@{ Key = 'Listing'; Code = 'META'; Title = 'Listing, search and properties' }
    [pscustomobject]@{ Key = 'Modify'; Code = 'MODIFY'; Title = 'Bulk modify' }
    [pscustomobject]@{ Key = 'Rename'; Code = 'RENAME'; Title = 'Bulk rename' }
    [pscustomobject]@{ Key = 'Concurrent'; Code = 'CONCUR'; Title = 'Concurrent operations' }
    [pscustomobject]@{ Key = 'Iops'; Code = 'IOPS'; Title = 'Many small operations (IOPS)' }
    [pscustomobject]@{ Key = 'Latency'; Code = 'LAT'; Title = 'Response time (latency)' }
    [pscustomobject]@{ Key = 'Delete'; Code = 'DEL'; Title = 'Bulk delete' }
)
# Names as typed in PowerShell (Upload, Modify) or as one text from cmd or -File ("Upload,Modify"), in the catalog's order.
$StepKeys = @($Catalog | ForEach-Object { $_.Key })
$Wanted = @($SubTests | ForEach-Object { [string]$_ -split '[,;\s]+' } | Where-Object { $_ })
if (-not $Wanted.Count -or $Wanted -contains 'All') { $Wanted = $StepKeys }
$UnknownSteps = @($Wanted | Where-Object { $StepKeys -notcontains $_ })
$SubTests = @($StepKeys | Where-Object { $Wanted -contains $_ })
if ($KeepFiles) { $SubTests = @($SubTests | Where-Object { $_ -ne 'Delete' }) }
$Steps = @($Catalog | Where-Object { $SubTests -contains $_.Key })
function Test-Step([string]$Key) { return [bool]($SubTests -contains $Key) }

function Write-Field([string]$Label, [string]$Value) { Write-Host ('  {0,-16} {1}' -f $Label, $Value) }
function Write-Note([string]$Text, [ConsoleColor]$Color = 'DarkYellow') { Write-Host ('  ' + $Text) -ForegroundColor $Color }

# ---------------------------------------------------------------- the target: given, or from the analyzer's settings
$AppRoot = Split-Path -Parent $PSScriptRoot
if (-not $DataPath) { $DataPath = Join-Path $AppRoot 'data' }
$Saved = $null
$SettingsFile = Join-Path $DataPath 'settings.json'
if (Test-Path -LiteralPath $SettingsFile) {
    try { $Saved = [IO.File]::ReadAllText($SettingsFile) | ConvertFrom-Json }
    catch { Write-Warning "Could not read the analyzer's settings ($SettingsFile): $($_.Exception.Message)" }
}
$FromSettings = New-Object System.Collections.Generic.List[string]
function Get-Setting([string]$Given, [string]$Name, [string]$Label) {
    if ($Given) { return $Given.Trim() }
    if ($Saved -and $Saved.PSObject.Properties[$Name] -and ([string]$Saved.$Name).Trim()) { $FromSettings.Add($Label); return ([string]$Saved.$Name).Trim() }
    return ''
}
$AzureGiven = [bool]($SubscriptionId -or $ResourceGroup -or $StorageAccount -or $Container)
$SubscriptionId = Get-Setting $SubscriptionId 'subscriptionId' 'subscription'
$ResourceGroup = Get-Setting $ResourceGroup 'resourceGroup' 'resource group'
$StorageAccount = (Get-Setting $StorageAccount 'account' 'account').ToLowerInvariant()
$Container = Get-Setting $Container 'container' 'container'
# What to work on: as given; OnPrem when only a folder is given; else what the analyzer's last capture recorded.
if (-not $Target) {
    $last = ''
    if ($Saved -and $Saved.PSObject.Properties['capStorage']) { $last = [string]$Saved.capStorage }
    if ($Path -and -not $AzureGiven) { $Target = 'OnPrem' }
    elseif ($last -eq 'onprem') { $Target = 'OnPrem' }
    elseif ($last -eq 'both') { $Target = 'Both' }
    else { $Target = 'Azure' }
}
$UseAzure = $Target -ne 'OnPrem'
$UseOnPrem = $Target -ne 'Azure'
if ($UseOnPrem) {
    $Path = Get-Setting $Path 'capOnpremPath' 'folder'
    if (-not $Path) { $Path = Get-Setting '' 'fsPath' 'folder' }
    if ($Path) { try { $Path = [IO.Path]::GetFullPath($Path).TrimEnd('\') } catch { } }
    if ($Path -match '^[A-Za-z]:$') { $Path += '\' }
}

Write-Host ''
Write-Host '  Azure Storage Performance Analyzer - application activity simulator' -ForegroundColor Cyan
Write-Host '  It stands in for your application in an app-driven test. Unlike the analyzer, it WRITES to the storage' -ForegroundColor Yellow
if ($Target -eq 'OnPrem') { Write-Host '  folder: only in a folder of its own, which it deletes at the end.' -ForegroundColor Yellow }
elseif ($Target -eq 'Both') { Write-Host '  account and folder: only in folders of its own, which it deletes at the end.' -ForegroundColor Yellow }
else { Write-Host '  account: only in a folder of its own, which it deletes at the end.' -ForegroundColor Yellow }
Write-Host ''

$problems = @()
if ($UseAzure) {
    if ($SubscriptionId -notmatch '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$') { $problems += '-SubscriptionId   the subscription ID (a GUID) of the storage account' }
    if ($ResourceGroup -notmatch '^[-\w\.\(\)]{1,90}$') { $problems += '-ResourceGroup    the resource group of the storage account' }
    if ($StorageAccount -notmatch '^[a-z0-9]{3,24}$') { $problems += '-StorageAccount   the storage account name (3 to 24 lowercase letters and digits)' }
    if ($Container -notmatch '^[a-z0-9](?!.*--)[a-z0-9-]{1,61}[a-z0-9]$') { $problems += '-Container        an existing container of the account' }
}
if ($UseOnPrem) {
    if (-not $Path) { $problems += '-Path             the on-premises folder the application works in (a local folder, a share or a mount)' }
    elseif (-not [IO.Directory]::Exists($Path)) { $problems += ('-Path             {0} does not exist or this Windows user cannot open it' -f $Path) }
}
if ($UnknownSteps.Count) { $problems += '-SubTests         not a sub-test: ' + ($UnknownSteps -join ', ') + ' (use All, or ' + ($StepKeys -join ', ') + ')' }
elseif (-not $Steps.Count) { $problems += '-SubTests         at least one sub-test (with -KeepFiles, another than Delete)' }
if ($problems.Count) {
    Write-Note 'Missing or not valid. Give them, or save them in the analyzer first (Settings, and Azure monitoring set-up):' Red
    foreach ($p in $problems) { Write-Note ('  ' + $p) Red }
    exit 2
}

# ---------------------------------------------------------------- Azure sign-in and Azure Resource Manager
$Http = New-Object System.Net.Http.HttpClient
$Http.Timeout = [TimeSpan]::FromMinutes(10)

# A token from Azure CLI (for the account's subscription) or else from Az PowerShell; $null without a sign-in.
function Get-AzureToken([string]$Resource) {
    $ErrorActionPreference = 'Continue'
    $az = Get-Command az -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($az) {
        $out = & $az.Source account get-access-token --resource $Resource --subscription $SubscriptionId -o json 2>$null
        if ($LASTEXITCODE -eq 0 -and $out) {
            try { $t = (($out | Out-String) | ConvertFrom-Json).accessToken; if ($t) { return [string]$t } } catch { }
        }
    }
    if (Get-Module -ListAvailable -Name Az.Accounts) {
        try {
            Import-Module Az.Accounts -ErrorAction Stop -WarningAction SilentlyContinue
            if (Get-AzContext -ErrorAction SilentlyContinue) {
                $t = (Get-AzAccessToken -ResourceUrl $Resource -ErrorAction Stop -WarningAction SilentlyContinue).Token
                if ($t -is [System.Security.SecureString]) { $t = [System.Net.NetworkCredential]::new('', $t).Password }
                if ($t) { return [string]$t }
            }
        }
        catch { }
    }
    return $null
}

# Who a token belongs to, from its claims: a name, the object ID and the application ID.
function Get-TokenIdentity([string]$Jwt) {
    try {
        $p = $Jwt.Split('.')[1].Replace('-', '+').Replace('_', '/')
        $p += '=' * ((4 - $p.Length % 4) % 4)
        $c = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($p)) | ConvertFrom-Json
        $name = @($c.upn, $c.unique_name, $c.preferred_username, $c.appid) | Where-Object { $_ } | Select-Object -First 1
        return [pscustomobject]@{ Name = [string]$name; ObjectId = [string]$c.oid; AppId = [string]$c.appid }
    }
    catch { return [pscustomobject]@{ Name = ''; ObjectId = ''; AppId = '' } }
}

function Invoke-Arm([string]$Method, [string]$Path) {
    $req = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::new($Method), [Uri]('https://management.azure.com' + $Path))
    try {
        $null = $req.Headers.TryAddWithoutValidation('Authorization', 'Bearer ' + $script:ArmToken)
        if ($Method -eq 'POST') { $req.Content = [System.Net.Http.StringContent]::new('{}', [Text.Encoding]::UTF8, 'application/json') }
        $resp = $Http.SendAsync($req).GetAwaiter().GetResult()
        $text = $resp.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        $json = $null
        try { $json = $text | ConvertFrom-Json } catch { }
        $msg = ''
        if ($json -and $json.PSObject.Properties['error'] -and $json.error) { $msg = [string]$json.error.message }
        return [pscustomobject]@{ Status = [int]$resp.StatusCode; Json = $json; Message = $msg }
    }
    finally { $req.Dispose() }
}

# A service SAS for the container (read, add, create, write, delete, delete version, list; HTTPS only), signed with
# the account key in memory. Version 2022-11-02: 16 fields in the string to sign.
function New-ContainerSas([byte[]]$Key) {
    $sv = '2022-11-02'; $sp = 'racwdxl'
    $se = [DateTime]::UtcNow.AddHours(3).ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", [Globalization.CultureInfo]::InvariantCulture)
    $toSign = @($sp, '', $se, "/blob/$StorageAccount/$Container", '', '', 'https', $sv, 'c', '', '', '', '', '', '', '') -join "`n"
    $hmac = New-Object System.Security.Cryptography.HMACSHA256 -ArgumentList (, $Key)
    try { $sig = [Convert]::ToBase64String($hmac.ComputeHash([Text.Encoding]::UTF8.GetBytes($toSign))) } finally { $hmac.Dispose() }
    return 'sv={0}&spr=https&se={1}&sr=c&sp={2}&sig={3}' -f $sv, [Uri]::EscapeDataString($se), $sp, [Uri]::EscapeDataString($sig)
}

# ---------------------------------------------------------------- requests to the blob service
$Rand = New-Object System.Random
$Noise = New-Object byte[] (20MB)
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($Noise)
$rng.Dispose()
$HouseAgent = 'AppSimulatorHousekeeping/1.0 (set-up and clean-up of the application activity simulator)'
$RetryStatus = @(0, 408, 429, 500, 502, 503, 504)
$Ops = [ordered]@{}
$script:Phase = $null
$script:StorageToken = $null
$script:Sas = $null
$script:CanWrite = $false
$script:Written = $false
$script:CleanTried = $false
$script:CopyWay = ''

function Get-BlobUri([string]$Name, [string]$Query, [bool]$Raw = $false) {
    $path = '/' + $Container
    if ($Name) {
        $full = $Name
        if (-not $Raw) { $full = $Prefix + $Name }
        $parts = $full.Split('/') | ForEach-Object { [Uri]::EscapeDataString($_) }
        $path += '/' + ($parts -join '/')
    }
    $q = @($Query, $script:Sas) | Where-Object { $_ }
    if ($q) { return $BlobBase + $path + '?' + ($q -join '&') }
    return $BlobBase + $path
}

function New-Spec([string]$Op, [string]$Method, [string]$Name, [string]$Query, [hashtable]$Headers) {
    return @{ Op = $Op; Method = $Method; Name = $Name; Query = $Query; Headers = $Headers; Try = 0 }
}

function New-BlobRequest($S) {
    $req = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::new($S.Method), [Uri](Get-BlobUri $S.Name $S.Query ([bool]$S.Raw)))
    $hd = $req.Headers
    $null = $hd.TryAddWithoutValidation('x-ms-version', '2023-11-03')
    $null = $hd.TryAddWithoutValidation('x-ms-date', [DateTime]::UtcNow.ToString('R', [Globalization.CultureInfo]::InvariantCulture))
    $null = $hd.TryAddWithoutValidation('x-ms-client-request-id', 'docapp-' + [guid]::NewGuid().ToString())
    if ($S.House) { $null = $hd.TryAddWithoutValidation('User-Agent', $HouseAgent) } else { $null = $hd.TryAddWithoutValidation('User-Agent', $UserAgent) }
    if ($script:StorageToken) { $null = $hd.TryAddWithoutValidation('Authorization', 'Bearer ' + $script:StorageToken) }
    if ($S.Headers) { foreach ($k in $S.Headers.Keys) { $null = $hd.TryAddWithoutValidation($k, [string]$S.Headers[$k]) } }
    if ($S.Bytes) { $req.Content = [System.Net.Http.ByteArrayContent]::new($S.Bytes, [int]$S.Offset, [int]$S.Count) }
    elseif ($S.Method -eq 'PUT') { $req.Content = [System.Net.Http.ByteArrayContent]::new([byte[]]::new(0)) }
    return $req
}

function Test-Ok($O) { return [bool]($O -and $O.Status -ge 200 -and $O.Status -lt 300) }

function Complete-BlobRequest($R) {
    $S = $R.Spec
    $o = [pscustomobject]@{ Spec = $S; Status = 0; Code = ''; ETag = ''; Snapshot = ''; CopyStatus = ''; Text = ''; Down = 0L; Ms = $R.Watch.Elapsed.TotalMilliseconds }
    try {
        $t = $R.Task
        if ($t.IsFaulted -or $t.IsCanceled) {
            if ($t.Exception) { $o.Code = $t.Exception.GetBaseException().Message } else { $o.Code = 'timed out' }
        }
        else {
            $resp = $t.Result
            try {
                $o.Status = [int]$resp.StatusCode
                if ($resp.Headers.ETag) { $o.ETag = $resp.Headers.ETag.Tag }
                $v = $null
                if ($resp.Headers.TryGetValues('x-ms-snapshot', [ref]$v)) { $o.Snapshot = @($v)[0] }
                if ($resp.Headers.TryGetValues('x-ms-copy-status', [ref]$v)) { $o.CopyStatus = @($v)[0] }
                $bytes = $resp.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
                $o.Down = [long]$bytes.Length
                if ($o.Status -ge 400 -or $S.Want) {
                    $text = [Text.Encoding]::UTF8.GetString($bytes).TrimStart([char]0xFEFF)
                    if ($o.Status -ge 400) {
                        $m = [regex]::Match($text, '<Code>([^<]+)</Code>')
                        if ($m.Success) { $o.Code = $m.Groups[1].Value } else { $o.Code = [string]$resp.ReasonPhrase }
                    }
                    else { $o.Text = $text }
                }
            }
            finally { $resp.Dispose() }
        }
    }
    finally { $R.Req.Dispose() }
    return $o
}

# Counts every request of the test (not the set-up and clean-up), per operation as Azure's request logs name it, and
# for the sub-test that runs.
function Add-Result($O) {
    $S = $O.Spec
    if ($S.House) { return }
    $ok = Test-Ok $O
    if ($ok -and $S.Method -eq 'PUT') { $script:Written = $true }
    if (-not $Ops.Contains($S.Op)) { $Ops[$S.Op] = [pscustomobject]@{ Requests = 0; Failed = 0; Up = 0L; Down = 0L } }
    $e = $Ops[$S.Op]
    $up = 0L
    if ($S.Bytes) { $up = [long]$S.Count }
    $e.Requests++
    $e.Up += $up
    $e.Down += $O.Down
    if (-not $ok) { $e.Failed++ }
    $p = $script:Phase
    if ($p) {
        $p.Requests++
        $p.Up += $up
        $p.Down += $O.Down
        if (-not $ok) {
            $p.Failed++
            $why = $S.Op + ' ' + $O.Status + ' ' + $O.Code
            if (-not $O.Status) { $why = $S.Op + ' ' + $O.Code }
            $p.Errors[$why] = 1 + [int]$p.Errors[$why]
        }
    }
}

function Get-AccessHint($O) {
    $c = $O.Code
    if ($c -eq 'AuthorizationPermissionMismatch') { return "Your sign-in may not write blobs in $Container ($c): it needs Storage Blob Data Contributor on the account or the container (Owner and Contributor are not enough, and a new role can take a few minutes to apply). Or run the simulator with -Auth Key." }
    if ($c -eq 'AuthorizationFailure') { return "The account refused the request ($c): its firewall or private endpoint does not let this computer in." }
    if ($c -eq 'KeyBasedAuthenticationNotPermitted') { return "Shared key access is turned off for this account ($c): run the simulator with -Auth Entra." }
    return "The account refused the request ($($O.Status) $c)."
}

# Sends requests with up to $Max running at once (a sliding window), each started after a random pause of up to
# $ThinkMs like an application at work; requests the account answers with busy or a server error are tried again.
function Invoke-Requests([object[]]$Specs, [int]$Max = 1, [int]$ThinkMs = 0) {
    $queue = New-Object System.Collections.Generic.Queue[object]
    foreach ($s in $Specs) { $queue.Enqueue($s) }
    $running = New-Object System.Collections.Generic.List[object]
    $results = New-Object System.Collections.Generic.List[object]
    while ($queue.Count -gt 0 -or $running.Count -gt 0) {
        while ($queue.Count -gt 0 -and $running.Count -lt $Max) {
            $s = $queue.Dequeue()
            if ($ThinkMs -gt 0) { Start-Sleep -Milliseconds $Rand.Next([int]($ThinkMs / 4), $ThinkMs + 1) }
            $req = New-BlobRequest $s
            $running.Add([pscustomobject]@{ Spec = $s; Req = $req; Watch = [Diagnostics.Stopwatch]::StartNew(); Task = $Http.SendAsync($req) })
        }
        $i = [System.Threading.Tasks.Task]::WaitAny([System.Threading.Tasks.Task[]]@($running | ForEach-Object { $_.Task }))
        $r = $running[$i]
        $running.RemoveAt($i)
        $o = Complete-BlobRequest $r
        Add-Result $o
        if ($RetryStatus -contains $o.Status -and $o.Spec.Try -lt 2) {
            $o.Spec.Try = $o.Spec.Try + 1
            Start-Sleep -Milliseconds (800 * $o.Spec.Try)
            $queue.Enqueue($o.Spec)
            continue
        }
        $write = $o.Spec.Method -eq 'PUT' -or $o.Spec.Method -eq 'DELETE'
        if ($write -and (Test-Ok $o)) { $script:CanWrite = $true }
        elseif ($write -and -not $script:CanWrite -and ($o.Status -eq 401 -or $o.Status -eq 403) -and $o.Spec.Op -notlike 'Copy*') { throw (Get-AccessHint $o) }
        $results.Add($o)
    }
    return , $results.ToArray()
}

function Invoke-Blob($Spec) { return (Invoke-Requests @($Spec) 1 0)[0] }
function Get-OkCount($Results) { return @($Results | Where-Object { Test-Ok $_ }).Count }

function Get-ContentType([string]$Name) { if ($Name -like '*.tif') { return 'image/tiff' } return 'application/pdf' }
function New-Size { return 180KB + $Rand.Next(0, 2200KB) }
function New-Upload([string]$Name, [int]$Size) {
    $s = New-Spec 'PutBlob' 'PUT' $Name '' @{ 'x-ms-blob-type' = 'BlockBlob'; 'x-ms-blob-content-type' = (Get-ContentType $Name) }
    $s.Bytes = $Noise; $s.Offset = $Rand.Next(0, $Noise.Length - $Size); $s.Count = $Size
    return $s
}
function New-Read([string]$Name, [int]$Bytes) {
    $s = New-Spec 'GetBlob' 'GET' $Name '' $null
    if ($Bytes -gt 0) { $s.Headers = @{ 'x-ms-range' = 'bytes=0-' + ($Bytes - 1) } }
    return $s
}
function New-Head([string]$Name) { return New-Spec 'GetBlobProperties' 'HEAD' $Name '' $null }
function New-Metadata([string]$Name) { return New-Spec 'GetBlobMetadata' 'GET' $Name 'comp=metadata' $null }
function New-List([string]$Under, [string]$More) { return New-Spec 'ListBlobs' 'GET' '' ('restype=container&comp=list&prefix=' + [Uri]::EscapeDataString($Prefix + $Under) + $More) $null }
function New-Delete([string]$Name) { return New-Spec 'DeleteBlob' 'DELETE' $Name '' @{ 'x-ms-delete-snapshots' = 'include' } }

# A large document in 4 MiB blocks (Put Block, several at once) and its commit (Put Block List).
function New-Blocks([string]$Name, [int]$Size, [int]$Session) {
    $ids = New-Object System.Collections.Generic.List[string]
    $specs = New-Object System.Collections.Generic.List[object]
    for ($b = 0; $b * 4MB -lt $Size; $b++) {
        $id = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes(('{0:d2}-{1:d6}' -f $Session, $b)))
        $ids.Add($id)
        $s = New-Spec 'PutBlock' 'PUT' $Name ('comp=block&blockid=' + [Uri]::EscapeDataString($id)) $null
        $s.Bytes = $Noise; $s.Offset = $b * 4MB; $s.Count = [Math]::Min(4MB, $Size - $b * 4MB)
        $specs.Add($s)
    }
    return [pscustomobject]@{ Name = $Name; Ids = $ids.ToArray(); Specs = $specs.ToArray() }
}
function New-Commit($Blocks) {
    $xml = '<?xml version="1.0" encoding="utf-8"?><BlockList>' + (($Blocks.Ids | ForEach-Object { '<Latest>' + $_ + '</Latest>' }) -join '') + '</BlockList>'
    $body = [Text.Encoding]::UTF8.GetBytes($xml)
    $s = New-Spec 'PutBlockList' 'PUT' $Blocks.Name 'comp=blocklist' @{ 'x-ms-blob-content-type' = (Get-ContentType $Blocks.Name) }
    $s.Bytes = $body; $s.Offset = 0; $s.Count = $body.Length
    return $s
}
function Send-Large([string]$Name, [int]$Size, [int]$Session, [bool]$House = $false) {
    $blk = New-Blocks $Name $Size $Session
    foreach ($s in $blk.Specs) { $s.House = $House }
    $parts = Invoke-Requests $blk.Specs 3 0
    if ((Get-OkCount $parts) -lt $parts.Count) { return $null }
    $c = New-Commit $blk
    $c.House = $House
    return Invoke-Blob $c
}

# A rename the way the Blob service allows it: Copy Blob to the new name, the source authorized like the destination;
# with Microsoft Entra ID, when the account asks for it, with the source authorization header or as a synchronous copy.
function Copy-Document([string]$From, [string]$To) {
    $source = Get-BlobUri $From ''
    $ways = @('Copy Blob')
    if ($script:StorageToken) { $ways += 'Copy Blob with source authorization', 'Copy Blob From URL' }
    if ($script:CopyWay) { $ways = @($script:CopyWay) }
    $r = $null
    foreach ($w in $ways) {
        $hd = @{ 'x-ms-copy-source' = $source }
        if ($w -ne 'Copy Blob') { $hd['x-ms-copy-source-authorization'] = 'Bearer ' + $script:StorageToken }
        $op = 'CopyBlob'
        if ($w -eq 'Copy Blob From URL') { $hd['x-ms-requires-sync'] = 'true'; $op = 'CopyBlobFromURL' }
        $r = Invoke-Blob (New-Spec $op 'PUT' $To '' $hd)
        if (Test-Ok $r) { $script:CopyWay = $w; return $r }
        if ($r.Status -ne 401 -and $r.Status -ne 403) { break }
    }
    return $r
}

# ---------------------------------------------------------------- on-premises: file operations in the simulator's folder
# File operations run on .NET worker threads, several at once like an application's, with their times; every path is
# inside the simulator's own folder. C# 5, so Windows PowerShell 5.1 compiles it too.
$FsCode = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

namespace AppSimFs
{
    public sealed class Op
    {
        public string Kind;   // write, overwrite, savetemp, read, stat, list, search, props, rename, delete
        public string Path;   // relative to the simulator's folder, '/' separated
        public string To;     // rename target, or search pattern
        public int Size;      // bytes to write, the most bytes to read (0 = all), or the most entries to list (0 = all)
        public static Op Of(string kind, string path, string to, int size) { var o = new Op(); o.Kind = kind; o.Path = path ?? ""; o.To = to; o.Size = size; return o; }
    }

    public sealed class Phase
    {
        public Op[] Ops;
        public int Parallel;
        public int ThinkMs;
        public static Phase Of(Op[] ops, int parallel, int thinkMs) { var p = new Phase(); p.Ops = ops ?? new Op[0]; p.Parallel = Math.Max(1, parallel); p.ThinkMs = Math.Max(0, thinkMs); return p; }
    }

    public sealed class StepResult
    {
        public int Ops, Failed, Written, Read, Saved, Attribs, Renamed, Deleted, Looked, Cached;
        public long BytesWritten, BytesRead;
        public double Ms;
        public readonly List<double> Times = new List<double>();
        public readonly Dictionary<string, int> Errors = new Dictionary<string, int>();
        public double Pct(double p)
        {
            lock (this)
            {
                if (Times.Count == 0) return 0;
                var s = Times.OrderBy(x => x).ToList();
                return s[Math.Min(s.Count - 1, (int)Math.Floor(p * s.Count))];
            }
        }
    }

    public sealed class Fs
    {
        const int Sector = 4096;
        readonly string root;
        readonly bool bypass;
        readonly byte[] noise;
        readonly Random rnd = new Random();
        readonly object sync = new object();
        int temps;

        public Fs(string root, bool bypassReads, byte[] noise) { this.root = root; bypass = bypassReads; this.noise = noise; }

        public string Full(string rel) { return System.IO.Path.Combine(root, (rel ?? "").Replace('/', '\\')); }
        int Next(int lo, int hi) { lock (sync) return rnd.Next(lo, hi); }

        void WriteFile(string path, int size, FileMode mode)
        {
            Directory.CreateDirectory(System.IO.Path.GetDirectoryName(path));
            using (var fs = new FileStream(path, mode, FileAccess.Write, FileShare.Read, 1 << 16))
            {
                int done = 0;
                while (done < size)
                {
                    int n = Math.Min(4 << 20, size - done);
                    fs.Write(noise, Next(0, noise.Length - n), n);
                    done += n;
                }
                fs.Flush(true);
            }
        }

        // Unbuffered (from the storage, not from the Windows file cache) unless the storage refuses it; viaCache then
        // tells the caller the read went through the cache.
        long ReadFile(string path, int max, out bool viaCache)
        {
            viaCache = false;
            long len = new FileInfo(path).Length;
            long want = max > 0 ? Math.Min(len, max) : len;
            if (bypass)
            {
                const int chunk = 1 << 20;
                var buf = new byte[chunk + Sector];
                var h = GCHandle.Alloc(buf, GCHandleType.Pinned);
                try
                {
                    int pad = (int)((Sector - h.AddrOfPinnedObject().ToInt64() % Sector) % Sector);
                    using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 1, (FileOptions)0x20000000))
                    {
                        long got = 0;
                        while (got < want)
                        {
                            int ask = (int)Math.Min(chunk, (want - got + Sector - 1) / Sector * Sector);
                            int n = fs.Read(buf, pad, ask);
                            if (n <= 0) break;
                            got += n;
                            if (n < ask) break;
                        }
                        return Math.Min(got, want);
                    }
                }
                catch (IOException) { }
                catch (ArgumentException) { }
                finally { h.Free(); }
                viaCache = true;
            }
            using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite, 1 << 16))
            {
                var buf = new byte[1 << 16];
                long got = 0;
                int n;
                while (got < want && (n = fs.Read(buf, 0, (int)Math.Min(buf.Length, want - got))) > 0) got += n;
                return got;
            }
        }

        void Exec(Op op, StepResult r)
        {
            var sw = Stopwatch.StartNew();
            string err = null;
            long w = 0, rd = 0;
            bool viaCache = false;
            string path = Full(op.Path);
            try
            {
                switch (op.Kind)
                {
                    case "write": WriteFile(path, op.Size, FileMode.Create); w = op.Size; break;
                    case "overwrite": WriteFile(path, op.Size, FileMode.Create); w = op.Size; break;
                    case "savetemp":
                        {
                            // as Office saves: the new content in a temporary file, the document renamed away, the
                            // temporary file renamed to the document, the old one deleted
                            int k = Interlocked.Increment(ref temps);
                            string dir = System.IO.Path.GetDirectoryName(path);
                            string tmp = System.IO.Path.Combine(dir, "~WRD" + k.ToString("0000") + ".tmp");
                            string bak = System.IO.Path.Combine(dir, "~WRL" + k.ToString("0000") + ".tmp");
                            WriteFile(tmp, op.Size, FileMode.CreateNew);
                            File.Move(path, bak);
                            File.Move(tmp, path);
                            File.Delete(bak);
                            w = op.Size;
                            break;
                        }
                    case "read": { bool vc; rd = ReadFile(path, op.Size, out vc); viaCache = vc; break; }
                    case "stat":
                        {
                            var fi = new FileInfo(path);
                            fi.Refresh();
                            if (!fi.Exists) throw new FileNotFoundException("not found", op.Path);
                            rd = 0;
                            break;
                        }
                    case "list":
                        {
                            var e = Directory.EnumerateFileSystemEntries(path);
                            int c = (op.Size > 0 ? e.Take(op.Size) : e).Count();
                            if (c < 0) throw new IOException();
                            break;
                        }
                    case "search": Directory.EnumerateFiles(path, op.To, SearchOption.AllDirectories).Count(); break;
                    case "props":
                        {
                            var a = File.GetAttributes(path);
                            File.SetAttributes(path, a ^ FileAttributes.NotContentIndexed);
                            File.SetAttributes(path, a);
                            break;
                        }
                    case "rename": File.Move(path, Full(op.To)); break;
                    case "delete":
                        if (!File.Exists(path)) throw new FileNotFoundException("not found", op.Path);
                        File.Delete(path);
                        break;
                    default: throw new ArgumentException("unknown operation " + op.Kind);
                }
            }
            catch (Exception ex) { err = op.Kind + ": " + ex.GetType().Name.Replace("Exception", ""); }
            double ms = sw.Elapsed.TotalMilliseconds;
            lock (r)
            {
                r.Ops++;
                r.Times.Add(ms);
                if (err != null)
                {
                    r.Failed++;
                    int c;
                    r.Errors.TryGetValue(err, out c);
                    r.Errors[err] = c + 1;
                    return;
                }
                r.BytesWritten += w;
                r.BytesRead += rd;
                if (viaCache) r.Cached++;
                if (op.Kind == "write") r.Written++;
                else if (op.Kind == "overwrite" || op.Kind == "savetemp") r.Saved++;
                else if (op.Kind == "props") r.Attribs++;
                else if (op.Kind == "read") r.Read++;
                else if (op.Kind == "rename") r.Renamed++;
                else if (op.Kind == "delete") r.Deleted++;
                else r.Looked++;
            }
        }

        // The phases one after another; in each, up to Parallel operations at once, each started after a random pause
        // of up to ThinkMs.
        public StepResult Run(Phase[] phases)
        {
            var r = new StepResult();
            var sw = Stopwatch.StartNew();
            foreach (var p in phases)
            {
                using (var sem = new SemaphoreSlim(p.Parallel))
                {
                    var tasks = new List<Task>();
                    foreach (var op in p.Ops)
                    {
                        if (p.ThinkMs > 0) Thread.Sleep(Next(p.ThinkMs / 4, p.ThinkMs + 1));
                        sem.Wait();
                        var o = op;
                        tasks.Add(Task.Run(() => { try { Exec(o, r); } finally { sem.Release(); } }));
                    }
                    Task.WaitAll(tasks.ToArray());
                }
            }
            r.Ms = sw.Elapsed.TotalMilliseconds;
            return r;
        }

        public Task<StepResult> Start(Phase[] phases) { return Task.Run(() => Run(phases)); }
    }
}
'@

# The simulator's names for a document on-premises: a rename stays in the document's folder (a true rename for the
# file system), so the renamed documents keep their folder there.
$OpName = @{}
function Get-OpPath([string]$Name) { if ($OpName.ContainsKey($Name)) { return [string]$OpName[$Name] } return $Name }
function New-OpSpec([string]$Kind, [string]$Name, [int]$Size = 0, [string]$To = $null) { return [AppSimFs.Op]::Of($Kind, (Get-OpPath $Name), $To, $Size) }
function New-OpPhase($Ops, [int]$Par, [int]$Think) { return [AppSimFs.Phase]::Of([AppSimFs.Op[]]@($Ops), $Par, $Think) }

# What each sub-test does on-premises: the same documents as in Azure, as file operations.
function Get-OnPremPhases([string]$Code) {
    switch ($Code) {
        'UPLOAD' { return @((New-OpPhase @($Docs | ForEach-Object { New-OpSpec 'write' $_ $Size[$_] }) $Parallel 300), (New-OpPhase @($Large | ForEach-Object { New-OpSpec 'write' $_ $Size[$_] }) 1 0)) }
        'DOWNLOAD' { return @((New-OpPhase (@($Full | ForEach-Object { New-OpSpec 'read' $_ 0 }) + @($View | ForEach-Object { New-OpSpec 'read' $_ 64KB })) $Parallel 250), (New-OpPhase @(New-OpSpec 'read' $Large[0] 0) 1 0)) }
        'META' {
            $ops = @(New-OpSpec 'list' '' 0)
            foreach ($f in $ListFolders) { $ops += New-OpSpec 'list' $f 0 }
            $ops += New-OpSpec 'search' 'Invoices' 0 'INV-2026*'
            $ops += New-OpSpec 'search' 'Projects' 0 'Tower B*'
            $ops += @($PropsRead | ForEach-Object { New-OpSpec 'stat' $_ 0 })
            $ops += @($MetaRead | ForEach-Object { New-OpSpec 'stat' $_ 0 })
            return @(New-OpPhase $ops 2 250)
        }
        'MODIFY' {
            $edit = @()
            foreach ($n in $OpenEdit) { $edit += New-OpSpec 'read' $n 0; $edit += New-OpSpec 'savetemp' $n (New-Size) }
            $tag = @()
            foreach ($n in $IfMatch) { $tag += New-OpSpec 'stat' $n 0; $tag += New-OpSpec 'overwrite' $n (New-Size) }
            return @((New-OpPhase $edit 1 450), (New-OpPhase @($Overwrite | ForEach-Object { New-OpSpec 'overwrite' $_ (New-Size) }) 2 300),
                (New-OpPhase $tag 1 200), (New-OpPhase @($Props | ForEach-Object { New-OpSpec 'props' $_ 0 }) 1 300), (New-OpPhase @(New-OpSpec 'overwrite' $Large[0] 5MB) 1 0))
        }
        'RENAME' { return @(New-OpPhase @(for ($i = 0; $i -lt $RenameFrom.Count; $i++) { New-OpSpec 'rename' $RenameFrom[$i] 0 (Get-OpPath $RenameTo[$i]) }) 1 700) }
        'CONCUR' {
            $wave = @(New-OpSpec 'write' $UserA $Size[$UserA])
            for ($i = 0; $i -lt 3; $i++) {
                $wave += New-OpSpec 'write' $Inbox[$i] $Size[$Inbox[$i]]
                $wave += New-OpSpec 'read' $ConcurRead[3 + $i] 0
                $wave += New-OpSpec 'read' $ConcurRead[$i] 0
                $wave += New-OpSpec 'write' $Inbox[3 + $i] $Size[$Inbox[3 + $i]]
            }
            return @((New-OpPhase $wave 12 60), (New-OpPhase (@(New-OpSpec 'read' $UserA 0) + @($Inbox | ForEach-Object { New-OpSpec 'read' $_ 0 })) 12 40))
        }
        'IOPS' {
            $ops = New-Object System.Collections.Generic.List[object]
            for ($i = 0; $i -lt $IopsCount; $i++) {
                $n = $IopsLive[$i % $IopsLive.Count]
                $k = $i % 10
                if ($k -lt 5 -or $k -eq 8) { $ops.Add((New-OpSpec 'stat' $n 0)) }
                elseif ($k -lt 8) { $ops.Add((New-OpSpec 'read' $Preview[$i % $Preview.Count] 4KB)) }
                else { $ops.Add((New-OpSpec 'list' $OpFolders[$i % $OpFolders.Count] 10)) }
            }
            return @(New-OpPhase $ops.ToArray() 16 0)
        }
        'LAT' {
            $ops = @()
            for ($i = 0; $i -lt 36; $i++) {
                switch ($i % 3) {
                    0 { $ops += New-OpSpec 'stat' $IopsLive[$i % $IopsLive.Count] 0 }
                    1 { $ops += New-OpSpec 'read' $Preview[$i % $Preview.Count] 64KB }
                    default { $ops += New-OpSpec 'list' $OpFolders[$i % $OpFolders.Count] 5 }
                }
            }
            return @(New-OpPhase $ops 1 450)
        }
        'DEL' { return @(New-OpPhase @($ToDelete | ForEach-Object { New-OpSpec 'delete' $_ 0 }) $Parallel 200) }
    }
    return @()
}
function Get-OnPremPlan([string]$Code) {
    switch ($Code) {
        'UPLOAD' { return '{0} documents written and flushed, {1} at a time, then 2 drawings of 9 MiB' -f $Docs.Count, $Parallel }
        'DOWNLOAD' { return '{0} documents read and {1} viewed (their first 64 KiB), {2} at a time, then a 9 MiB drawing' -f $Full.Count, $View.Count, $Parallel }
        'META' { return 'the folder, {0} sub-folders, 2 searches by name and the properties of {1} documents' -f $ListFolders.Count, ($PropsRead.Count + $MetaRead.Count) }
        'MODIFY' { return '{0} opened, edited and saved through a temporary file; {1} overwritten; {2} checked and saved; attributes of {3} changed; a drawing saved again' -f $OpenEdit.Count, $Overwrite.Count, $IfMatch.Count, $Props.Count }
        'RENAME' { return '{0} documents renamed in their folder' -f $RenameFrom.Count }
        'CONCUR' { return 'user A writes and opens a 16 MiB drawing while users B and C each write 3 documents and open 3 others, up to 12 at once' }
        'IOPS' { return '{0} small operations, 16 at a time: properties, previews (first 4 KiB) and folder listings' -f $IopsCount }
        'LAT' { return '36 operations one at a time: properties, small reads (64 KiB) and listings' }
        'DEL' { return 'all {0} documents it created, {1} at a time' -f $ToDelete.Count, $Parallel }
    }
    return ''
}
function Format-OnPremDone([string]$Code, $R) {
    $t = switch ($Code) {
        'UPLOAD' { '{0} files written ({1})' -f $R.Written, (Format-Size $R.BytesWritten) }
        'DOWNLOAD' { '{0} files read ({1})' -f $R.Read, (Format-Size $R.BytesRead) }
        'META' { '{0} listings, searches and property reads' -f $R.Looked }
        'MODIFY' { '{0} saves ({1} written); attributes of {2} changed' -f $R.Saved, (Format-Size $R.BytesWritten), $R.Attribs }
        'RENAME' { '{0} files renamed' -f $R.Renamed }
        'CONCUR' { '{0} operations, {1} written and {2} read' -f $R.Ops, (Format-Size $R.BytesWritten), (Format-Size $R.BytesRead) }
        'IOPS' { '{0} operations, about {1:N0} per second' -f $R.Ops, ($R.Ops / [Math]::Max(0.001, $R.Ms / 1000)) }
        'LAT' { '{0} operations; {1:N1} ms typically, p95 {2:N1} ms' -f $R.Ops, $R.Pct(0.5), $R.Pct(0.95) }
        'DEL' { '{0} files deleted' -f $R.Deleted }
        default { '{0} operations' -f $R.Ops }
    }
    if ($R.Failed) { $t += ' ({0} failed: {1})' -f $R.Failed, ((@($R.Errors.GetEnumerator() | ForEach-Object { '{0} x{1}' -f $_.Key, $_.Value })) -join ', ') }
    if ($R.Cached) { $t += ' ({0} read(s) went through the Windows file cache: the storage refused unbuffered reads)' -f $R.Cached }
    return $t
}
# The simulator's own on-premises folder, and nothing else: its name and its parent are checked before it is deleted.
function Remove-OnPremFolder {
    $script:OpCleanTried = $true
    if (-not $OpRoot -or -not [IO.Directory]::Exists($OpRoot)) { return [pscustomobject]@{ Found = 0; Deleted = 0 } }
    $leaf = Split-Path -Leaf $OpRoot
    $parent = (Split-Path -Parent $OpRoot).TrimEnd('\')
    if ($leaf -notlike 'appsim-*' -or $parent -ne $Path.TrimEnd('\')) { throw "Not the simulator's folder: $OpRoot" }
    $files = @([IO.Directory]::GetFiles($OpRoot, '*', [IO.SearchOption]::AllDirectories)).Count
    [IO.Directory]::Delete($OpRoot, $true)
    return [pscustomobject]@{ Found = $files; Deleted = $files }
}

# ---------------------------------------------------------------- the analyzer: markers and planned numbers
function Get-Capture($A) {
    try { return Invoke-RestMethod -Uri ($A.Url + '/api/capture/status') -Headers @{ 'X-PerfLab-Token' = $A.Token } -TimeoutSec 5 }
    catch { return $null }
}

# The analyzers running on this computer (they listen on localhost only), with their capture status.
function Find-Analyzers {
    $urls = @()
    if ($AnalyzerUrl) { $urls = @($AnalyzerUrl) }
    else {
        try {
            $ports = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() |
                Where-Object { $_.Port -ge 8765 -and $_.Port -le 8784 } | ForEach-Object { $_.Port } | Sort-Object -Unique
        }
        catch { $ports = @(8765) }
        $urls = @($ports | ForEach-Object { "http://localhost:$_/" })
    }
    $found = @()
    foreach ($u in $urls) {
        try {
            $page = Invoke-WebRequest -Uri $u -UseBasicParsing -TimeoutSec 3
            $m = [regex]::Match([string]$page.Content, 'name="perflab-token" content="([0-9a-f]{16,})"')
            if (-not $m.Success) { continue }
            $a = [pscustomobject]@{ Url = $u.TrimEnd('/'); Token = $m.Groups[1].Value; Capture = $null }
            $a.Capture = Get-Capture $a
            $found += $a
        }
        catch { }
    }
    return $found
}

# Whether a capture records what the simulator does: its account (Azure), or a folder that contains the simulator's
# folder (on-premises).
function Test-Under([string]$Inner, [string]$Outer) {
    if (-not $Inner -or -not $Outer) { return $false }
    $o = $Outer.TrimEnd('\') + '\'
    return ($Inner.TrimEnd('\') + '\').StartsWith($o, [StringComparison]::OrdinalIgnoreCase)
}
function Test-CaptureFor($C) {
    if (-not ($C -and $C.active)) { return $false }
    $st = [string]$C.storage
    if (-not $st) { $st = 'azure' }
    if ($UseAzure -and $st -ne 'onprem' -and ([string]$C.accountName).ToLowerInvariant() -eq $StorageAccount) { return $true }
    if ($UseOnPrem -and $st -ne 'azure' -and (Test-Under $Path ([string]$C.onpremPath))) { return $true }
    return $false
}

# The analyzer whose capture records this simulation, else one with any capture running (Use-Capture says what it
# watches instead), else $null.
function Select-Capture([object[]]$List, [bool]$Refresh = $false) {
    if ($Refresh) { foreach ($a in $List) { $a.Capture = Get-Capture $a } }
    $running = @($List | Where-Object { $_.Capture -and $_.Capture.active })
    $mine = @($running | Where-Object { Test-CaptureFor $_.Capture })
    if ($mine.Count) { return $mine[0] }
    if ($running.Count) { return $running[0] }
    return $null
}

function Send-Analyzer([string]$Path, $Body) {
    if (-not $script:Live) { return }
    try {
        $json = [Text.Encoding]::UTF8.GetBytes(($Body | ConvertTo-Json -Compress -Depth 4))
        $null = Invoke-RestMethod -Method Post -Uri ($script:Analyzer.Url + $Path) -Headers @{ 'X-PerfLab-Token' = $script:Analyzer.Token } -ContentType 'application/json; charset=utf-8' -Body $json -TimeoutSec 10
    }
    catch {
        $code = 0
        try { $code = [int]$_.Exception.Response.StatusCode } catch { }
        if ($code -eq 409) {
            $script:Live = $false
            Write-Note 'The capture in the analyzer has stopped: the rest of the simulation is not in it.'
        }
        else { Write-Note ('The analyzer did not take {0}: {1}' -f $Path, $_.Exception.Message) }
    }
}

function Wait-Capture([object[]]$List) {
    Write-Host ''
    Write-Note ('Start the capture now in the analyzer ({0}): App-driven tests, tick the sub-tests, Start capture.' -f ((@($List | ForEach-Object { $_.Url + '/' })) -join ' or ')) Cyan
    Write-Note 'The simulation begins as soon as the capture runs. Press Enter to begin without it, Ctrl+C to stop.' Cyan
    $until = [DateTime]::UtcNow.AddMinutes(30)
    while ([DateTime]::UtcNow -lt $until) {
        $a = Select-Capture $List $true
        if ($a) { return $a }
        try { while ([Console]::KeyAvailable) { if ([Console]::ReadKey($true).Key -eq [ConsoleKey]::Enter) { return $null } } } catch { }
        Start-Sleep -Milliseconds 1500
    }
    return $null
}

# Checks the running capture against the simulation (the account or the folder, the filter, the ticked sub-tests) and
# sets the planned numbers of the document sub-tests. $false when the capture records neither.
function Use-Capture($C) {
    $st = [string]$C.storage
    if (-not $st) { $st = 'azure' }
    $azureIn = $UseAzure -and $st -ne 'onprem' -and ([string]$C.accountName).ToLowerInvariant() -eq $StorageAccount
    $onpremIn = $UseOnPrem -and $st -ne 'azure' -and (Test-Under $Path ([string]$C.onpremPath))
    if ($UseAzure -and -not $azureIn) {
        if ($st -eq 'onprem') { Write-Note 'The capture in the analyzer records on-premises storage only: the Azure part of the simulation is not in it.' }
        else { Write-Note ('The capture in the analyzer watches {0}, not {1}: the Azure part of the simulation is not in it.' -f $C.accountName, $StorageAccount) }
    }
    if ($UseOnPrem -and -not $onpremIn) {
        if ($st -eq 'azure') { Write-Note 'The capture in the analyzer records Azure only: the on-premises part of the simulation is not in it.' }
        else { Write-Note ('The capture in the analyzer watches {0}; the simulator works in {1}, so its file events are not in the capture (its I/O is, when it is the same volume or share).' -f $C.onpremPath, $Path) }
    }
    if (-not $azureIn -and -not $onpremIn) {
        Write-Note 'The simulator does not mark its sub-tests in that capture.'
        return $false
    }
    $f = $C.filter
    if ($azureIn -and $f) {
        if ($f.userAgent -and $UserAgent.IndexOf([string]$f.userAgent, [StringComparison]::OrdinalIgnoreCase) -lt 0) { Write-Note ("The capture counts only user agents with '{0}', so it leaves the simulator ('{1}') out." -f $f.userAgent, $UserAgent) }
        if ($f.container -and [string]$f.container -ne $Container) { Write-Note ('The capture counts only container {0}; the simulator works in {1}.' -f $f.container, $Container) }
        elseif ($f.prefix -and -not $Prefix.StartsWith([string]$f.prefix)) { Write-Note ('The capture counts only blobs starting with {0}; the simulator works under {1}.' -f $f.prefix, $Prefix) }
        $mine = 'OAuth'
        if ($script:Sas) { $mine = 'SAS' }
        if ($f.authType -and [string]$f.authType -ne $mine) { Write-Note ('The capture counts only {0} requests; the simulator signs in with {1}.' -f $f.authType, $mine) }
        if ($f.identity -and ($script:Sas -or @($Identity.ObjectId, $Identity.Name, $Identity.AppId) -notcontains [string]$f.identity)) { Write-Note ('The capture counts only the identity {0}; the simulator signs in with {1}.' -f $f.identity, $SignIn) }
        $ips = @($f.ips | Where-Object { $_ })
        if ($ips.Count) { Write-Note ("The capture counts only callers {0}: this computer's address, as Azure sees it, must be one of them." -f ($ips -join ', ')) }
    }
    $ticked = @($C.subTests | Where-Object { $_ } | ForEach-Object { [string]$_ })
    $codes = @($Steps | ForEach-Object { $_.Code })
    $notTicked = @($Steps | Where-Object { $ticked.Count -and $ticked -notcontains $_.Code } | ForEach-Object { $_.Title })
    if ($notTicked.Count) { Write-Note ('Not ticked in the capture, so the report gives them no result of their own: ' + ($notTicked -join ', ') + '.') }
    $notRun = @($Catalog | Where-Object { $ticked -contains $_.Code -and $codes -notcontains $_.Code } | ForEach-Object { $_.Title })
    if ($notRun.Count) { Write-Note ('Ticked in the capture but not simulated (the report says why they have no result): ' + ($notRun -join ', ') + '.') }
    $planned = @{}
    if ($azureIn) {
        foreach ($k in 'UPLOAD', 'DOWNLOAD', 'MODIFY', 'RENAME', 'DEL') {
            if ($codes -contains $k -and (-not $ticked.Count -or $ticked -contains $k) -and $Expect[$k] -gt 0) { $planned[$k] = [int]$Expect[$k] }
        }
    }
    $script:Live = $true
    if ($planned.Count) {
        Send-Analyzer '/api/capture/planned' @{ planned = $planned }
        Write-Note ('Planned numbers set in the capture: ' + ((@($Catalog | Where-Object { $planned.ContainsKey($_.Code) }) | ForEach-Object { '{0} {1}' -f $_.Title, $planned[$_.Code] }) -join ', ') + '.') Gray
    }
    return $true
}

# ---------------------------------------------------------------- the sub-tests
function Start-Step($Step, [string]$Plan) {
    $script:Phase = [pscustomobject]@{ Step = $Step; Plan = $Plan; Done = ''; Requests = 0; Failed = 0; Up = 0L; Down = 0L; Errors = @{}; Watch = [Diagnostics.Stopwatch]::StartNew(); OnPrem = $null }
    Write-Host ('  [{0}] {1}: {2}' -f (Get-Date -Format 'HH:mm:ss'), $Step.Title, $Plan) -ForegroundColor White
    Send-Analyzer '/api/capture/marker' @{ label = $Step.Title + ' started'; text = 'Simulator: ' + $Plan }
    # On-premises, the same sub-test runs on worker threads while the Azure requests go out (Both), or alone (OnPrem).
    if ($UseOnPrem) { $script:OpTask = $Fs.Start([AppSimFs.Phase[]]@(Get-OnPremPhases $Step.Code)) }
}
function Stop-Step([string]$Done) {
    $p = $script:Phase
    if ($script:OpTask) {
        $r = $script:OpTask.GetAwaiter().GetResult()
        $script:OpTask = $null
        $p.OnPrem = $r
        $p.Requests += $r.Ops
        $p.Failed += $r.Failed
        foreach ($e in $r.Errors.GetEnumerator()) { $p.Errors['on-premises ' + $e.Key] = $e.Value }
        $txt = Format-OnPremDone $p.Step.Code $r
        if ($Done) { $Done += '; on-premises: ' + $txt } elseif ($UseAzure) { $Done = 'on-premises: ' + $txt } else { $Done = $txt }
    }
    $p.Watch.Stop()
    $p.Done = $Done
    Send-Analyzer '/api/capture/marker' @{ label = $p.Step.Title + ' finished'; text = 'Simulator: ' + $Done }
    $extra = ''
    if ($p.Failed) { $extra = '; FAILED: ' + (($p.Errors.GetEnumerator() | Sort-Object Value -Descending | ForEach-Object { '{0} x{1}' -f $_.Key, $_.Value }) -join ', ') }
    $color = 'DarkGray'
    if ($p.Failed) { $color = 'Yellow' }
    $what = 'requests'
    if (-not $UseAzure) { $what = 'file operations' } elseif ($UseOnPrem) { $what = 'requests and file operations' }
    Write-Host ('             {0} ({1} {2} in {3:N1} s){4}' -f $Done, $p.Requests, $what, $p.Watch.Elapsed.TotalSeconds, $extra) -ForegroundColor $color
    $Report.Add($p)
    $script:Phase = $null
}
# A sub-test on the on-premises folder alone (-Target OnPrem).
function Invoke-OnPremStep($Step) {
    Start-Step $Step (Get-OnPremPlan $Step.Code)
    Stop-Step ''
}
function Format-Size([double]$Bytes) {
    if ($Bytes -ge 1GB) { return '{0:N2} GiB' -f ($Bytes / 1GB) }
    if ($Bytes -ge 1MB) { return '{0:N1} MiB' -f ($Bytes / 1MB) }
    return '{0:N0} KiB' -f ($Bytes / 1KB)
}

function Invoke-UploadStep($Step) {
    Start-Step $Step ('{0} documents, {1} at a time, then 2 drawings of 9 MiB in 4 MiB blocks' -f $Docs.Count, $Parallel)
    $res = Invoke-Requests @($Docs | ForEach-Object { New-Upload $_ $Size[$_] }) $Parallel 700
    $big = 0
    foreach ($n in $Large) { if (Test-Ok (Send-Large $n $Size[$n] 1)) { $big++ } }
    Stop-Step ('{0} of {1} documents and {2} of 2 drawings saved, {3} uploaded' -f (Get-OkCount $res), $Docs.Count, $big, (Format-Size $script:Phase.Up))
}

function Invoke-DownloadStep($Step) {
    Start-Step $Step ('{0} documents downloaded and {1} viewed (their first 64 KiB), {2} at a time, then a 9 MiB drawing' -f $Full.Count, $View.Count, $Parallel)
    $specs = @($Full | ForEach-Object { New-Read $_ 0 }) + @($View | ForEach-Object { New-Read $_ 64KB })
    $res = Invoke-Requests $specs $Parallel 500
    $big = Invoke-Blob (New-Read $Large[0] 0)
    Stop-Step ('{0} of {1} documents read, {2} downloaded' -f ((Get-OkCount $res) + [int](Test-Ok $big)), ($specs.Count + 1), (Format-Size $script:Phase.Down))
}

function Invoke-ListingStep($Step) {
    Start-Step $Step ('the container, {0} folders, 2 searches by name, the properties of {1} documents and the metadata of {2}' -f $ListFolders.Count, $PropsRead.Count, $MetaRead.Count)
    # A container SAS (-Auth Key) cannot authorise Get Container Properties (Azure answers 403), so it is asked for only
    # with Microsoft Entra ID; the listing of the container's root stands for the container either way.
    $specs = @()
    if (-not $script:Sas) { $specs += New-Spec 'GetContainerProperties' 'HEAD' '' 'restype=container' $null }
    $specs += New-List '' '&delimiter=%2F'
    foreach ($f in $ListFolders) { $specs += New-List ($f + '/') '&delimiter=%2F&include=metadata' }
    $specs += New-List 'Invoices/INV-2026' ''
    $specs += New-List 'Projects/Tower B' ''
    $specs += @($PropsRead | ForEach-Object { New-Head $_ })
    $specs += @($MetaRead | ForEach-Object { New-Metadata $_ })
    $res = Invoke-Requests $specs 2 450
    Stop-Step ('{0} of {1} listings, searches and property reads answered' -f (Get-OkCount $res), $specs.Count)
}

function Invoke-ModifyStep($Step) {
    Start-Step $Step ('{0} opened, edited and saved; {1} saved without reading; {2} saved on their ETag; properties of {3} changed; a drawing saved again in blocks; 2 snapshots' -f $OpenEdit.Count, $Overwrite.Count, $IfMatch.Count, $Props.Count)
    $saved = 0; $changed = 0; $snaps = 0
    foreach ($n in $OpenEdit) {
        $null = Invoke-Blob (New-Read $n 0)
        Start-Sleep -Milliseconds $Rand.Next(300, 900)
        if (Test-Ok (Invoke-Blob (New-Upload $n (New-Size)))) { $saved++ }
    }
    $saved += Get-OkCount (Invoke-Requests @($Overwrite | ForEach-Object { New-Upload $_ (New-Size) }) 2 600)
    foreach ($n in $IfMatch) {
        $head = Invoke-Blob (New-Head $n)
        $u = New-Upload $n (New-Size)
        if ($head.ETag) { $u.Headers['If-Match'] = $head.ETag } else { $u.Headers['If-Match'] = '*' }
        if (Test-Ok (Invoke-Blob $u)) { $saved++ }
    }
    foreach ($n in $Props) {
        Start-Sleep -Milliseconds $Rand.Next(200, 600)
        if (Test-Ok (Invoke-Blob (New-Spec 'SetBlobMetadata' 'PUT' $n 'comp=metadata' @{ 'x-ms-meta-reviewed' = 'yes'; 'x-ms-meta-owner' = 'pmo' }))) { $changed++ }
    }
    if (Test-Ok (Send-Large $Large[0] 5MB 2)) { $saved++ }
    foreach ($n in $Snap) {
        $s = Invoke-Blob (New-Spec 'SnapshotBlob' 'PUT' $n 'comp=snapshot' $null)
        if ((Test-Ok $s) -and $s.Snapshot) {
            $sq = 'snapshot=' + [Uri]::EscapeDataString($s.Snapshot)
            $null = Invoke-Blob (New-Spec 'GetBlob' 'GET' $n $sq @{ 'x-ms-range' = 'bytes=0-65535' })
            if (Test-Ok (Invoke-Blob (New-Spec 'DeleteBlob' 'DELETE' $n $sq $null))) { $snaps++ }
        }
    }
    $null = Invoke-Blob (New-List '' '&include=snapshots')
    Stop-Step ('{0} of {1} saves, {2} of {3} property changes, {4} of 2 snapshots created, read and deleted' -f $saved, $Saves, $changed, $Props.Count, $snaps)
}

function Invoke-RenameStep($Step) {
    Start-Step $Step ('{0} documents: Copy Blob to the new name, wait for the copy, Delete Blob of the original' -f $RenameFrom.Count)
    $done = 0
    for ($i = 0; $i -lt $RenameFrom.Count; $i++) {
        Start-Sleep -Milliseconds $Rand.Next(400, 1200)
        if (-not (Test-Ok (Copy-Document $RenameFrom[$i] $RenameTo[$i]))) { continue }
        $copied = $false
        for ($k = 0; $k -lt 10 -and -not $copied; $k++) {
            $p = Invoke-Blob (New-Head $RenameTo[$i])
            if ((Test-Ok $p) -and (-not $p.CopyStatus -or $p.CopyStatus -eq 'success')) { $copied = $true } else { Start-Sleep -Milliseconds 500 }
        }
        if ($copied -and (Test-Ok (Invoke-Blob (New-Delete $RenameFrom[$i])))) { $done++ }
    }
    Stop-Step ('{0} of {1} documents renamed ({2}, then Delete Blob)' -f $done, $RenameFrom.Count, $script:CopyWay)
}

function Invoke-ConcurrentStep($Step) {
    Start-Step $Step 'user A uploads and opens a 16 MiB drawing while users B and C each upload 3 documents and open 3 others, up to 12 requests at once'
    $blk = New-Blocks $UserA $Size[$UserA] 1
    $wave = New-Object System.Collections.Generic.List[object]
    for ($i = 0; $i -lt 4; $i++) {
        if ($i -lt $blk.Specs.Count) { $wave.Add($blk.Specs[$i]) }
        if ($i -lt 3) {
            $wave.Add((New-Upload $Inbox[$i] $Size[$Inbox[$i]]))
            $wave.Add((New-Read $ConcurRead[3 + $i] 0))
            $wave.Add((New-Read $ConcurRead[$i] 0))
            $wave.Add((New-Upload $Inbox[3 + $i] $Size[$Inbox[3 + $i]]))
        }
    }
    $first = Invoke-Requests $wave.ToArray() 12 120
    $commit = Invoke-Blob (New-Commit $blk)
    $second = Invoke-Requests (@(New-Read $UserA 0) + @($Inbox | ForEach-Object { New-Read $_ 0 })) 12 80
    $total = $first.Count + 1 + $second.Count
    Stop-Step ('{0} of {1} requests succeeded, {2} uploaded and {3} downloaded' -f ((Get-OkCount $first) + [int](Test-Ok $commit) + (Get-OkCount $second)), $total, (Format-Size $script:Phase.Up), (Format-Size $script:Phase.Down))
}

function Invoke-IopsStep($Step) {
    Start-Step $Step ('{0} small requests, 16 at a time: properties, previews (first 4 KiB), metadata and folder listings' -f $IopsCount)
    $specs = New-Object System.Collections.Generic.List[object]
    for ($i = 0; $i -lt $IopsCount; $i++) {
        $n = $IopsLive[$i % $IopsLive.Count]
        $k = $i % 10
        if ($k -lt 5) { $specs.Add((New-Head $n)) }
        elseif ($k -lt 8) { $specs.Add((New-Read $Preview[$i % $Preview.Count] 4KB)) }
        elseif ($k -eq 8) { $specs.Add((New-Metadata $n)) }
        else { $specs.Add((New-List ($IopsFolders[$i % $IopsFolders.Count] + '/') '&maxresults=10')) }
    }
    $res = Invoke-Requests $specs.ToArray() 16 0
    $sec = [Math]::Max(0.001, $script:Phase.Watch.Elapsed.TotalSeconds)
    Stop-Step ('{0} of {1} answered, about {2:N0} requests per second' -f (Get-OkCount $res), $specs.Count, ($specs.Count / $sec))
}

function Invoke-LatencyStep($Step) {
    $n = 36
    Start-Step $Step ('{0} requests one at a time: properties, small reads (64 KiB) and listings' -f $n)
    $specs = New-Object System.Collections.Generic.List[object]
    for ($i = 0; $i -lt $n; $i++) {
        switch ($i % 3) {
            0 { $specs.Add((New-Head $IopsLive[$i % $IopsLive.Count])) }
            1 { $specs.Add((New-Read $Preview[$i % $Preview.Count] 64KB)) }
            default { $specs.Add((New-List ($IopsFolders[$i % $IopsFolders.Count] + '/') '&maxresults=5')) }
        }
    }
    $res = Invoke-Requests $specs.ToArray() 1 450
    $ms = @($res | Where-Object { Test-Ok $_ } | ForEach-Object { $_.Ms } | Sort-Object)
    $at = { param($f) if ($ms.Count) { $ms[[Math]::Min($ms.Count - 1, [int][Math]::Floor($f * $ms.Count))] } else { 0 } }
    Stop-Step ('{0} of {1} answered; this computer waited {2:N0} ms typically, p95 {3:N0} ms, network included' -f $ms.Count, $n, (& $at 0.5), (& $at 0.95))
}

function Invoke-DeleteStep($Step) {
    Start-Step $Step ('all {0} documents it created, {1} at a time' -f $ToDelete.Count, $Parallel)
    $ok = Get-OkCount (Invoke-Requests @($ToDelete | ForEach-Object { New-Delete $_ }) $Parallel 450)
    $script:AllDeleted = $ok -eq $ToDelete.Count
    Stop-Step ('{0} of {1} documents deleted' -f $ok, $ToDelete.Count)
}

# The clean-up, as another caller (user agent AppSimulatorHousekeeping, so a capture filtered on the simulator's user
# agent leaves it out): every blob in the test folder with its snapshots, deepest first (so the folders of a
# hierarchical namespace go too), and the earlier versions when versioning is on.
function Remove-TestFolder {
    $script:CleanTried = $true
    $names = New-Object System.Collections.Generic.List[string]
    $versions = New-Object System.Collections.Generic.List[object]
    $marker = ''
    do {
        $q = 'restype=container&comp=list&maxresults=5000&prefix=' + [Uri]::EscapeDataString($Prefix)
        if ($Versioning) { $q += '&include=versions' }
        if ($marker) { $q += '&marker=' + [Uri]::EscapeDataString($marker) }
        $s = New-Spec 'ListBlobs' 'GET' '' $q $null
        $s.House = $true; $s.Want = $true
        $r = Invoke-Blob $s
        if (-not (Test-Ok $r)) { break }
        $x = [xml]$r.Text
        foreach ($b in $x.SelectNodes('/EnumerationResults/Blobs/Blob')) {
            $name = $b.SelectSingleNode('Name').InnerText
            $vid = $b.SelectSingleNode('VersionId')
            $cur = $b.SelectSingleNode('IsCurrentVersion')
            if ($vid -and -not ($cur -and $cur.InnerText -eq 'true')) { $versions.Add(@($name, $vid.InnerText)) }
            elseif (-not $names.Contains($name)) { $names.Add($name) }
        }
        $nm = $x.SelectSingleNode('/EnumerationResults/NextMarker')
        $marker = ''
        if ($nm) { $marker = $nm.InnerText }
    } while ($marker)
    $specs = @($names | Sort-Object { ($_ -split '/').Count }, { $_ } -Descending | ForEach-Object { $d = New-Delete $_; $d.Raw = $true; $d.House = $true; $d })
    $deleted = Get-OkCount (Invoke-Requests $specs 4 0)
    $vSpecs = @($versions | ForEach-Object { $d = New-Spec 'DeleteBlob' 'DELETE' $_[0] ('versionid=' + [Uri]::EscapeDataString($_[1])) $null; $d.Raw = $true; $d.House = $true; $d })
    $vLeft = $vSpecs.Count - (Get-OkCount (Invoke-Requests $vSpecs 4 0))
    if ($Hns) {
        foreach ($dir in $Prefix.TrimEnd('/'), 'appsim') { $d = New-Spec 'DeleteBlob' 'DELETE' $dir '' $null; $d.Raw = $true; $d.House = $true; $null = Invoke-Blob $d }
    }
    return [pscustomobject]@{ Found = $names.Count; Deleted = $deleted; VersionsLeft = $vLeft }
}

# ---------------------------------------------------------------- the documents and what each sub-test does with them
$RunId = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss') + '-' + [guid]::NewGuid().ToString('N').Substring(0, 4)
$Prefix = "appsim/$RunId/"
$BaseNames = @(
    'Contracts/Supplier agreement 2026-014.pdf', 'Contracts/Service contract - Doha office.pdf', 'Contracts/NDA - Fabrikam.pdf', 'Contracts/Lease renewal 2027.pdf',
    'Invoices/INV-2026-04511.pdf', 'Invoices/INV-2026-04512.pdf', 'Invoices/INV-2026-04513.pdf', 'Invoices/INV-2026-04514.pdf',
    'Projects/Tower B - design review.pdf', 'Projects/Tower B - site photos.pdf', 'Projects/Metro link - progress report.pdf', 'Projects/Metro link - risk register.pdf',
    'HR/Onboarding handbook.pdf', 'HR/Leave policy 2027.pdf', 'HR/Training plan Q1.pdf', 'Finance/Budget 2027 - draft.pdf',
    'Finance/Audit findings 2026.pdf', 'Finance/Cash flow forecast.pdf', 'Legal/Board minutes - November.pdf', "Legal/R$([char]0xE9)sum$([char]0xE9) - J. Doe.pdf"
)
$Docs = @(for ($i = 0; $i -lt $Documents; $i++) { if ($i -lt $BaseNames.Count) { $BaseNames[$i] } else { 'Archive/Scanned document {0:d4}.pdf' -f ($i + 1) } })
$Large = @('Drawings/Tower B - structural scan.tif', 'Drawings/Metro link - survey scan.tif')
$UserA = 'Drawings/User A - site model.tif'
$Inbox = @(1..3 | ForEach-Object { 'Inbox/User B - scan {0:d2}.pdf' -f $_ }) + @(1..3 | ForEach-Object { 'Inbox/User C - scan {0:d2}.pdf' -f $_ })
$Size = @{}
foreach ($n in $Docs + $Inbox) { $Size[$n] = New-Size }
$Size[$Large[0]] = 9MB; $Size[$Large[1]] = 9MB; $Size[$UserA] = 16MB

function Get-Slice([object[]]$List, [int]$From, [int]$Count) { return @($List[$From..($From + $Count - 1)]) }
$half = [int][Math]::Ceiling($Documents / 2)
$quarter = [Math]::Max(2, [int][Math]::Floor($Documents / 4))
$fifth = [Math]::Max(2, [int][Math]::Floor($Documents / 5))
$renames = [Math]::Max(2, [int][Math]::Floor($Documents * 3 / 10))
$Full = Get-Slice $Docs 0 $half
$View = Get-Slice $Docs $half $quarter
$OpenEdit = Get-Slice $Docs 0 $fifth
$Overwrite = Get-Slice $Docs $fifth $fifth
$IfMatch = Get-Slice $Docs (2 * $fifth) 2
$Props = Get-Slice $Docs ($half + $quarter) 3
$Snap = Get-Slice $Props 0 2
$RenameFrom = Get-Slice $Docs ($Documents - $renames) $renames
$RenameTo = @($RenameFrom | ForEach-Object { $leaf = $_.Split('/')[-1]; 'Approved/' + [IO.Path]::GetFileNameWithoutExtension($leaf) + ' (final)' + [IO.Path]::GetExtension($leaf) })
for ($i = 0; $i -lt $RenameFrom.Count; $i++) {
    $leaf = $RenameFrom[$i].Split('/')[-1]
    $OpName[$RenameTo[$i]] = $RenameFrom[$i].Substring(0, $RenameFrom[$i].Length - $leaf.Length) + [IO.Path]::GetFileNameWithoutExtension($leaf) + ' (final)' + [IO.Path]::GetExtension($leaf)
}

# What the capture should count over the whole window, the way the analyzer counts it: files saved (new and replacing
# stored ones), documents read, updated, renamed and deleted. The documents in the folder change as the sub-tests run
# (renames, the concurrent users' uploads), so each sub-test works on the documents there at its time.
$Live = New-Object System.Collections.Generic.List[string]
foreach ($n in $Docs + $Large) { $Live.Add($n) }
$Read = New-Object 'System.Collections.Generic.HashSet[string]'
$Updated = New-Object 'System.Collections.Generic.HashSet[string]'
$NewFiles = 0; $Saves = 0
if (Test-Step 'Upload') { $NewFiles += $Docs.Count + $Large.Count }
if (Test-Step 'Download') { foreach ($n in $Full + $View + $Large[0]) { $null = $Read.Add($n) } }
$ListFolders = @($Live | ForEach-Object { $_.Split('/')[0] } | Select-Object -Unique)
$PropsRead = Get-Slice $Live.ToArray() 0 ([int][Math]::Ceiling($Live.Count / 2))
$MetaRead = Get-Slice $Live.ToArray() 0 ([Math]::Max(2, [int][Math]::Floor($Live.Count / 4)))
if (Test-Step 'Modify') {
    foreach ($n in $OpenEdit) { $null = $Read.Add($n) }
    foreach ($n in $OpenEdit + $Overwrite + $IfMatch + $Props + $Large[0]) { $null = $Updated.Add($n) }
    $Saves = $OpenEdit.Count + $Overwrite.Count + $IfMatch.Count + 1
}
if (Test-Step 'Rename') {
    foreach ($n in $RenameFrom) { $null = $Live.Remove($n) }
    foreach ($n in $RenameTo) { $Live.Add($n) }
}
$ConcurRead = Get-Slice $Live.ToArray() 0 6
if (Test-Step 'Concurrent') {
    foreach ($n in $ConcurRead + $Inbox + $UserA) { $null = $Read.Add($n) }
    $NewFiles += $Inbox.Count + 1
    foreach ($n in $Inbox + $UserA) { $Live.Add($n) }
}
$Preview = @($Live | Where-Object { $Read.Contains($_) } | Select-Object -First 12)
if (-not $Preview.Count) { $Preview = @($Live | Select-Object -First 12) }
if ((Test-Step 'Iops') -or (Test-Step 'Latency')) { foreach ($n in $Preview) { $null = $Read.Add($n) } }
$IopsLive = $Live.ToArray()
$IopsFolders = @($IopsLive | ForEach-Object { $_.Split('/')[0] } | Select-Object -Unique)
$OpFolders = @($IopsLive | ForEach-Object { (Get-OpPath $_).Split('/')[0] } | Select-Object -Unique)
$IopsCount = [Math]::Min(2000, [Math]::Max(200, 10 * $Documents))
$ToDelete = $Live.ToArray()
$Expect = @{ UPLOAD = $NewFiles + $Saves; DOWNLOAD = $Read.Count; MODIFY = $Updated.Count; RENAME = 0; DEL = 0 }
if (Test-Step 'Rename') { $Expect.RENAME = $RenameFrom.Count }
if (Test-Step 'Delete') { $Expect.DEL = $ToDelete.Count }

# The data the test moves, roughly (documents saved again get a new random size), the set-up included.
function Get-Bytes([object[]]$Names) { $t = 0L; foreach ($n in $Names) { if ($Size.ContainsKey($n)) { $t += $Size[$n] } else { $t += 1.3MB } }; return $t }
$EstUp = Get-Bytes ($Docs + $Large); $EstDown = 0L
if (Test-Step 'Download') { $EstDown += (Get-Bytes $Full) + $View.Count * 64KB + 9MB }
if (Test-Step 'Modify') { $EstUp += ($Saves - 1) * 1.3MB + 5MB; $EstDown += Get-Bytes $OpenEdit }
if (Test-Step 'Concurrent') { $EstUp += (Get-Bytes $Inbox) + 16MB; $EstDown += (Get-Bytes $ConcurRead) + (Get-Bytes $Inbox) + 16MB }
if (Test-Step 'Iops') { $EstDown += [long]($IopsCount * 0.3 * 4KB) }
if (Test-Step 'Latency') { $EstDown += 12 * 64KB }

# ---------------------------------------------------------------- run
$Report = New-Object System.Collections.Generic.List[object]
$ExitCode = 0
$script:Live = $false
$script:Stopped = $false
$script:Analyzer = $null
$script:AllDeleted = $false
$BlobBase = "https://$StorageAccount.blob.core.windows.net"
$Hns = $false; $Versioning = $false; $SoftDelete = ''
$Identity = [pscustomobject]@{ Name = ''; ObjectId = ''; AppId = '' }
$SignIn = ''
$script:OpTask = $null
$script:OpCreated = $false
$script:OpCleanTried = $false
$OpRoot = $null
$Fs = $null
try {
    if ($UseAzure) {
        # The account, by subscription, resource group and name.
        $script:ArmToken = Get-AzureToken 'https://management.azure.com/'
        if (-not $script:ArmToken) { throw "No Azure sign-in for subscription $SubscriptionId. Sign in with 'az login' (Azure CLI) or 'Connect-AzAccount' (Az PowerShell), then start the simulator again." }
        $Rid = "/subscriptions/$SubscriptionId/resourceGroups/$ResourceGroup/providers/Microsoft.Storage/storageAccounts/$StorageAccount"
        $acct = Invoke-Arm 'GET' ($Rid + '?api-version=2023-05-01')
        $AcctText = $StorageAccount
        if ($acct.Status -eq 200) {
            $pr = $acct.Json.properties
            if ($pr.primaryEndpoints.blob) { $BlobBase = ([string]$pr.primaryEndpoints.blob).TrimEnd('/') }
            $Hns = [bool]$pr.isHnsEnabled
            $AcctText = '{0} ({1}, {2}, {3})' -f $StorageAccount, $acct.Json.sku.name, $acct.Json.kind, $acct.Json.location
            if ($Auth -eq 'Key' -and $pr.PSObject.Properties['allowSharedKeyAccess'] -and $pr.allowSharedKeyAccess -eq $false) { throw 'Shared key access is turned off for this account: run the simulator with -Auth Entra.' }
            $svc = Invoke-Arm 'GET' ($Rid + '/blobServices/default?api-version=2023-05-01')
            if ($svc.Status -eq 200 -and $svc.Json.properties) {
                $Versioning = [bool]$svc.Json.properties.isVersioningEnabled
                $dr = $svc.Json.properties.deleteRetentionPolicy
                if ($dr -and $dr.enabled) { $SoftDelete = [string]$dr.days }
            }
        }
        elseif (($acct.Status -eq 401 -or $acct.Status -eq 403) -and $Auth -eq 'Entra') {
            Write-Note ('Azure Resource Manager does not let this sign-in read the account ({0}), so its subscription and resource group are not checked.' -f $acct.Message)
            $AcctText = $StorageAccount + ' (not checked in Azure Resource Manager)'
        }
        else { throw ('Storage account {0} was not found in resource group {1} of subscription {2}: {3}' -f $StorageAccount, $ResourceGroup, $SubscriptionId, $acct.Message) }

        # The data: Microsoft Entra ID, or a container SAS made from the account key.
        if ($Auth -eq 'Key') {
            $k = Invoke-Arm 'POST' ($Rid + '/listKeys?api-version=2023-05-01')
            if ($k.Status -ne 200) { throw ('Could not read the account key ({0}). -Auth Key needs the listKeys permission (for example Contributor or Storage Account Key Operator Service Role); or use -Auth Entra.' -f $k.Message) }
            $script:Sas = New-ContainerSas ([Convert]::FromBase64String([string]$k.Json.keys[0].value))
            $k = $null
            $SignIn = 'account key (a container SAS for 3 hours, in memory only)'
        }
        else {
            $script:StorageToken = Get-AzureToken 'https://storage.azure.com/'
            if (-not $script:StorageToken) { throw 'No Azure sign-in token for Azure Storage.' }
            $Identity = Get-TokenIdentity $script:StorageToken
            $SignIn = 'Microsoft Entra ID, ' + $Identity.Name
        }
        $probe = New-Spec 'ListBlobs' 'GET' '' ('restype=container&comp=list&maxresults=1&prefix=' + [Uri]::EscapeDataString($Prefix)) $null
        $probe.House = $true
        $first = Invoke-Blob $probe
        if ($first.Status -eq 404) { throw ('Container {0} was not found in {1}. Create it, or name another with -Container.' -f $Container, $StorageAccount) }
        if ($first.Status -eq 401 -or $first.Status -eq 403) { throw (Get-AccessHint $first).Replace('may not write', 'may not read') }
        if (-not (Test-Ok $first)) { throw ('The storage account answered {0} {1}.' -f $first.Status, $first.Code) }
    }
    if ($UseOnPrem) {
        # The simulator's own folder in the on-premises folder; the file operations run in compiled code.
        if (-not ('AppSimFs.Fs' -as [type])) { Add-Type -TypeDefinition $FsCode -Language CSharp }
        $OpRoot = Join-Path $Path ('appsim-' + $RunId)
        if ([IO.Directory]::Exists($OpRoot)) { throw "The folder $OpRoot exists already." }
        $Fs = [AppSimFs.Fs]::new($OpRoot, ($ReadCache -eq 'Bypass'), $Noise)
    }

    $Analyzers = @(Find-Analyzers)
    $script:Analyzer = Select-Capture $Analyzers
    if ($UseAzure) {
        Write-Field 'Storage account' $AcctText
        Write-Field 'Resource group' $ResourceGroup
        Write-Field 'Subscription' $SubscriptionId
        Write-Field 'Container' $Container
        if ($KeepFiles) { Write-Field 'Test folder' ($Prefix + '   (created now and kept: -KeepFiles)') }
        else { Write-Field 'Test folder' ($Prefix + '   (created now, deleted at the end)') }
        Write-Field 'Sign-in' $SignIn
        Write-Field 'User agent' $UserAgent
    }
    if ($UseOnPrem) {
        Write-Field 'On-premises' ($Path + '   (' + $Target + ')')
        if ($KeepFiles) { Write-Field 'Test folder' ($OpRoot + '   (created now and kept: -KeepFiles)') }
        else { Write-Field 'Test folder' ($OpRoot + '   (created now, deleted at the end)') }
        if ($ReadCache -eq 'Bypass') { Write-Field 'Reads' 'unbuffered: from the storage, not from the Windows file cache (-ReadCache Use to read through it)' }
        else { Write-Field 'Reads' 'through the Windows file cache, like an application that re-reads files (-ReadCache Use)' }
        Write-Field 'Windows user' ($env:USERDOMAIN + '\' + $env:USERNAME + ' (needs write access to the folder)')
    }
    Write-Field 'Sub-tests' ((@($Steps | ForEach-Object { $_.Title }) -join ', ') + ' (' + $Steps.Count + ')')
    if ($UseAzure) { Write-Field 'Documents' ('{0} documents and 2 drawings of 9 MiB; about {1} uploaded and {2} downloaded' -f $Documents, (Format-Size $EstUp), (Format-Size $EstDown)) }
    else { Write-Field 'Documents' ('{0} documents and 2 drawings of 9 MiB; about {1} written and {2} read' -f $Documents, (Format-Size $EstUp), (Format-Size $EstDown)) }
    if ($FromSettings.Count) { Write-Field 'From settings' (($FromSettings -join ', ') + ' (' + $SettingsFile + ')') }
    if ($script:Analyzer) {
        $cap = $script:Analyzer.Capture
        $on = [string]$cap.accountName
        if ([string]$cap.storage -eq 'onprem') { $on = [string]$cap.onpremPath } elseif ([string]$cap.storage -eq 'both') { $on = [string]$cap.accountName + ' and ' + [string]$cap.onpremPath }
        Write-Field 'Analyzer' ('{0}/ - capture running on {1}, {2} sub-test(s) ticked' -f $script:Analyzer.Url, $on, @($cap.subTests | Where-Object { $_ }).Count)
    }
    elseif ($Analyzers.Count -and $Force) { Write-Field 'Analyzer' ((@($Analyzers | ForEach-Object { $_.Url + '/' }) -join ', ') + ' - no capture running (with -Force the simulator does not wait for one)') }
    elseif ($Analyzers.Count) { Write-Field 'Analyzer' ((@($Analyzers | ForEach-Object { $_.Url + '/' }) -join ', ') + ' - no capture running yet: the simulator waits for one') }
    else { Write-Field 'Analyzer' 'not running on this computer: start the capture yourself before you continue, or analyse the window afterwards' }
    if ($Hns) { Write-Note 'This account has a hierarchical namespace: the clean-up also removes the test folders.' Gray }
    if ($Versioning) { Write-Note 'Blob versioning is on: every save keeps the previous content as a version; the clean-up deletes them where your role allows.' Gray }
    Write-Host ''
    if (-not $Force) {
        $choice = 1
        try { $choice = $Host.UI.PromptForChoice('', '  Write the test documents and run the simulation?', [System.Management.Automation.Host.ChoiceDescription[]]@('&Yes', '&No'), 1) }
        catch { throw 'This session cannot ask for confirmation: add -Force to start without asking.' }
        if ($choice -ne 0) { Write-Host '  Stopped: nothing was written.'; return }
    }
    if ($UseOnPrem) {
        $null = [IO.Directory]::CreateDirectory($OpRoot)
        $script:OpCreated = $true
    }

    # The documents the selected sub-tests need, written before the capture (as set-up) when Bulk upload is left out.
    if (-not (Test-Step 'Upload')) {
        Write-Host ('  [{0}] Preparing {1} documents and 2 drawings for the test (set-up, before the capture)' -f (Get-Date -Format 'HH:mm:ss'), $Docs.Count)
        if ($UseAzure) {
            $script:Written = $true
            $prep = Invoke-Requests @($Docs | ForEach-Object { $u = New-Upload $_ $Size[$_]; $u.House = $true; $u }) $Parallel 0
            $okPrep = (Get-OkCount $prep) -eq $Docs.Count
            foreach ($n in $Large) { if (-not (Test-Ok (Send-Large $n $Size[$n] 1 $true))) { $okPrep = $false } }
            if (-not $okPrep) { throw 'Could not upload the documents the test needs.' }
        }
        if ($UseOnPrem) {
            $prepOp = $Fs.Run([AppSimFs.Phase[]]@(Get-OnPremPhases 'UPLOAD'))
            if ($prepOp.Failed) { throw ('Could not write the documents the test needs in {0}: {1}' -f $OpRoot, ((@($prepOp.Errors.Keys)) -join ', ')) }
        }
    }

    if (-not $script:Analyzer -and $Analyzers.Count -and -not $Force) { $script:Analyzer = Wait-Capture $Analyzers }
    if ($script:Analyzer) { $null = Use-Capture $script:Analyzer.Capture }
    if (-not $script:Live) { Write-Note 'No capture is followed, so the sub-tests are not marked; the window to analyse is printed at the end.' Gray }
    Write-Host ''

    $TestStart = [DateTime]::UtcNow
    $startText = 'Application activity simulator: ' + $Steps.Count + ' sub-test(s)'
    if ($UseAzure) { $startText += ', user agent ' + $UserAgent }
    if ($UseOnPrem) { $startText += ', on-premises folder ' + $OpRoot }
    Send-Analyzer '/api/capture/marker' @{ label = 'Test started'; text = $startText }
    for ($i = 0; $i -lt $Steps.Count; $i++) {
        if ($i -gt 0 -and $PauseSeconds -gt 0) { Start-Sleep -Seconds $PauseSeconds }
        if ($UseAzure) { & ('Invoke-' + $Steps[$i].Key + 'Step') $Steps[$i] } else { Invoke-OnPremStep $Steps[$i] }
    }
    Send-Analyzer '/api/capture/marker' @{ label = 'Test finished'; text = 'Application activity simulator' }
    $TestEnd = [DateTime]::UtcNow

    # The clean-up: after Bulk delete only for what is left; without it, once the capture has stopped.
    $clean = $null
    $opClean = $null
    if (-not $KeepFiles) {
        if (Test-Step 'Delete') {
            if ($UseAzure) { if (-not $script:AllDeleted -or $Hns -or $Versioning) { $clean = Remove-TestFolder } else { $script:CleanTried = $true } }
            if ($UseOnPrem) { $opClean = Remove-OnPremFolder }
        }
        else {
            if ($script:Live -and -not $Force) {
                Write-Host ''
                Write-Note 'Stop the capture in the analyzer when you are ready: the simulator then deletes its documents.' Cyan
                Write-Note 'Press Enter to delete them now (the capture then counts these deletes, unless it is filtered on the simulator''s user agent).' Cyan
                while ($true) {
                    $c = Get-Capture $script:Analyzer
                    if (-not ($c -and $c.active)) { $script:Stopped = $true; break }
                    $enter = $false
                    try { while ([Console]::KeyAvailable) { if ([Console]::ReadKey($true).Key -eq [ConsoleKey]::Enter) { $enter = $true } } } catch { }
                    if ($enter) { break }
                    Start-Sleep -Milliseconds 1500
                }
            }
            if ($UseAzure) { $clean = Remove-TestFolder }
            if ($UseOnPrem) { $opClean = Remove-OnPremFolder }
        }
    }

    # What was done, and what the capture should report.
    $sent = 0; $failed = 0; $up = 0L; $down = 0L
    foreach ($e in $Ops.Values) { $sent += $e.Requests; $failed += $e.Failed; $up += $e.Up; $down += $e.Down }
    $opOps = 0; $opFailed = 0; $opUp = 0L; $opDown = 0L
    foreach ($p in $Report) { if ($p.OnPrem) { $opOps += $p.OnPrem.Ops; $opFailed += $p.OnPrem.Failed; $opUp += $p.OnPrem.BytesWritten; $opDown += $p.OnPrem.BytesRead } }
    $lookups = 0
    foreach ($op in 'GetBlobProperties', 'GetBlobMetadata', 'ListBlobs', 'GetContainerProperties') { if ($Ops.Contains($op)) { $lookups += $Ops[$op].Requests } }
    $uploadText = '{0} files saved' -f $Expect.UPLOAD
    if ($Saves) { $uploadText = '{0} files saved: {1} new, {2} replacing stored ones' -f $Expect.UPLOAD, $NewFiles, $Saves }
    $expectText = @{
        UPLOAD   = $uploadText
        DOWNLOAD = '{0} documents read (downloaded or viewed)' -f $Expect.DOWNLOAD
        META     = '{0} listing, search and property requests (from every sub-test)' -f $lookups
        MODIFY   = '{0} documents updated: {1} saves, {2} property changes; versions: 2 snapshots' -f $Expect.MODIFY, $Saves, $Props.Count
        RENAME   = '{0} documents renamed (copy, then delete)' -f $Expect.RENAME
        CONCUR   = 'the peak of requests in flight (up to about 12), throughput and response time under load'
        IOPS     = 'the requests per second of the window (peak, p95 and average) and its busiest second'
        LAT      = 'request time p50, p95 and p99 at the storage front end, and the time Azure Storage spent'
        DEL      = '{0} documents deleted (the deletes of renames and snapshots are counted apart)' -f $Expect.DEL
    }
    $readFrom = 'from the storage'
    if ($ReadCache -ne 'Bypass') { $readFrom = 'from the storage, less what the Windows file cache served' }
    $opExpect = @{
        UPLOAD   = { param($r) '{0} new files and {1} written on the storage; the write latency per I/O' -f $r.Written, (Format-Size $r.BytesWritten) }
        DOWNLOAD = { param($r) '{0} read {1}; reads per second and the read latency per I/O' -f (Format-Size $r.BytesRead), $readFrom }
        META     = { param($r) 'listings and property reads, no file data (on a share: SMB metadata requests per second)' }
        MODIFY   = { param($r) '{0} files changed (a save through a temporary file counts once; attribute changes alone are not counted) and {1} written' -f $r.Saved, (Format-Size $r.BytesWritten) }
        RENAME   = { param($r) '{0} files renamed' -f $r.Renamed }
        CONCUR   = { param($r) '{0} new files; the peak of I/Os waiting at once (queue length) and the latency under that load' -f $r.Written }
        IOPS     = { param($r) 'I/Os per second: peak, average and while busy' }
        LAT      = { param($r) 'latency per I/O, reads and writes, typical and peak' }
        DEL      = { param($r) '{0} files deleted' -f $r.Deleted }
    }
    Write-Host ''
    Write-Host '  What the simulator did, and what the capture should report' -ForegroundColor Cyan
    foreach ($p in $Report) {
        $color = 'Gray'
        if ($p.Failed) { $color = 'Yellow' }
        Write-Host ('  {0,-31} {1}' -f $p.Step.Title, $p.Done) -ForegroundColor $color
        if ($UseAzure) { Write-Host ('  {0,-31} capture: {1}' -f '', $expectText[$p.Step.Code]) -ForegroundColor DarkGray }
        if ($UseOnPrem -and $p.OnPrem) { Write-Host ('  {0,-31} capture (on-premises): {1}' -f '', (& $opExpect[$p.Step.Code] $p.OnPrem)) -ForegroundColor DarkGray }
    }
    if ($UseOnPrem) {
        Write-Host ''
        Write-Note 'On-premises file counts come from the folder''s change notifications and match exactly. Bytes and I/Os come from the Windows counters of the whole volume or share, so other programs'' I/O in the same seconds adds to them: test on the volume or share the application uses, not a busy system drive.' DarkGray
    }
    Write-Host ''
    if ($UseAzure) {
        Write-Field 'Requests' ('{0} sent, {1} failed; {2} uploaded, {3} downloaded' -f $sent, $failed, (Format-Size $up), (Format-Size $down))
        Write-Field 'By operation' ((@($Ops.GetEnumerator() | Sort-Object { $_.Value.Requests } -Descending | ForEach-Object { '{0} {1}' -f $_.Key, $_.Value.Requests }) -join ', '))
    }
    if ($UseOnPrem) { Write-Field 'On-premises' ('{0} file operations, {1} failed; {2} written, {3} read' -f $opOps, $opFailed, (Format-Size $opUp), (Format-Size $opDown)) }
    Write-Field 'Window (UTC)' ('{0} to {1}' -f $TestStart.ToString('yyyy-MM-dd HH:mm:ss'), $TestEnd.ToString('HH:mm:ss'))
    if ($clean) {
        $t = 'deleted {0} of {1} blobs left in the test folder' -f $clean.Deleted, $clean.Found
        if ($clean.VersionsLeft) { $t += '; {0} earlier versions remain (your role may not delete versions: a lifecycle rule or the portal can)' -f $clean.VersionsLeft }
        Write-Field 'Clean-up' $t
    }
    if ($opClean) { Write-Field 'Clean-up' ('removed {0} with the {1} file(s) left in it' -f $OpRoot, $opClean.Found) }
    if ($KeepFiles -and $UseAzure) { Write-Field 'Kept' ('{0} in container {1} (-KeepFiles)' -f $Prefix, $Container) }
    if ($KeepFiles -and $UseOnPrem) { Write-Field 'Kept' ('{0} (-KeepFiles)' -f $OpRoot) }
    if ($SoftDelete) { Write-Note ('Blob soft delete keeps deleted blobs for {0} days, as for any delete on this account.' -f $SoftDelete) Gray }
    Write-Host ''
    if (-not $UseAzure) {
        if ($script:Live) { Write-Note 'Stop the capture in the analyzer: the on-premises figures are complete at once, and the report opens straight away.' Cyan }
        else { Write-Note 'On-premises storage is recorded live: start a capture of the folder in the analyzer before the simulator, then run it again.' Cyan }
    }
    elseif ($script:Stopped) { Write-Note 'The capture has stopped. Azure publishes the request logs 2 to 15 minutes after each request; the analyzer analyses the capture about 3, 7, 13 and 21 minutes after the stop.' Cyan }
    elseif ($script:Live) { Write-Note 'Azure publishes the request logs 2 to 15 minutes after each request. Stop the capture in the analyzer; it analyses it about 3, 7, 13 and 21 minutes later.' Cyan }
    else { Write-Note 'To analyse this test, enter the window above on App-driven tests in the analyzer (a past window) once Azure has published the logs, 2 to 15 minutes after the requests.' Cyan }
    if ($UseAzure) { Write-Note ("To count only the simulator, filter the capture on the user agent '{0}' (its set-up and clean-up use '{1}')." -f $UserAgent.Split(' ')[0].Split('/')[0], $HouseAgent.Split(' ')[0].Split('/')[0]) Cyan }
    if ($failed -or $opFailed) { $ExitCode = 1 }
}
catch {
    Write-Host ''
    Write-Note ('Stopped: ' + $_.Exception.Message) Red
    $ExitCode = 2
}
finally {
    # Stopped part way (Ctrl+C or an error) after something was written: remove the test folders all the same.
    if ($script:OpTask) { try { $null = $script:OpTask.GetAwaiter().GetResult() } catch { } }
    if ($script:Written -and -not $script:CleanTried -and -not $KeepFiles) {
        try {
            Write-Note 'Removing the test documents written so far...' Gray
            $c2 = Remove-TestFolder
            Write-Note ('Deleted {0} of {1} blobs in the test folder.' -f $c2.Deleted, $c2.Found) Gray
        }
        catch { Write-Note ('The clean-up failed: delete the folder {0} in container {1} yourself ({2}).' -f $Prefix, $Container, $_.Exception.Message) Red }
    }
    if ($script:OpCreated -and -not $script:OpCleanTried -and -not $KeepFiles) {
        try {
            $c3 = Remove-OnPremFolder
            Write-Note ('Removed {0} ({1} file(s) in it).' -f $OpRoot, $c3.Found) Gray
        }
        catch { Write-Note ('The clean-up failed: delete the folder {0} yourself ({1}).' -f $OpRoot, $_.Exception.Message) Red }
    }
    $script:StorageToken = $null
    $script:Sas = $null
    $Http.Dispose()
}
exit $ExitCode
