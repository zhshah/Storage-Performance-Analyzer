#Requires -Version 5.1

<#
.SYNOPSIS
    Azure Storage Performance Analyzer - read-only analysis of on-premises <-> Azure Blob Storage
    performance with evidence-grade reports, through a local web UI.

.DESCRIPTION
    READ-ONLY: the tool does not make any change to, or modify, any resource or setting on-premises
    or in Azure. It lists and reads existing blobs and files, reads Azure Monitor metrics, diagnostic
    settings and Log Analytics logs, and measures the network path. Downloads are measured in memory
    and never saved. The only files it writes are its own results, reports and settings in its data
    folder.

    Not a Microsoft product: a custom tool, provided as is, that helps Azure customers analyse Azure
    Storage performance to and from Azure during the planning and migration stages.

    On start it shows the banner, the read-only notice and the disclaimer, and asks whether to continue.
    Only after Yes it relaxes the PowerShell execution policy for this PowerShell window only (nothing is
    saved), checks the components it needs (installing a missing Az.Accounts module for the current user
    when Azure CLI is not installed either) and starts a small web server on http://localhost:<Port>/
    (this machine only). The measurement engine (C#, compiled on start-up) talks to the Azure Blob REST
    API directly with GET and HEAD requests only, records every request (timings, x-ms-request-id,
    client request id, HTTP status, retries), samples CPU and NIC counters, and saves each test as an
    immutable run.json with a SHA-256 fingerprint.

    Works with Windows PowerShell 5.1 and PowerShell 7+. Secrets (account keys, SAS tokens) stay
    in memory and are never written to disk. Start-StoragePerformanceAnalyzer.cmd starts it with a double-click.

.PARAMETER Port
    Local TCP port for the web UI (default 8765). The next free port is used if it is taken.

.PARAMETER DataPath
    Folder for the tool's own saved runs, reports and settings (default: .\data).

.PARAMETER NoBrowser
    Do not open the browser automatically.

.PARAMETER AcceptDisclaimer
    Accept the notice without the prompt (for unattended starts).

.PARAMETER SkipPrerequisites
    Do not check or install the components the tool uses.

.PARAMETER RunPlan
    Unattended: run a saved plan (its name, or the path of a plan file) without the web server, save its report and
    exit. The target is connected with this computer's Azure sign-in (az login or Connect-AzAccount), or with a SAS
    token in the environment variable PERFLAB_SAS (read once, never saved). The acceptance targets in Settings at the
    time of the run apply. Exit code 0 = every run completed and met its acceptance targets (or none are set), 1 = a
    target was missed, a transfer or request failed, or a file failed its integrity check, 2 = a run could not start or
    did not complete.

.PARAMETER Repeat
    With -RunPlan: how many times to run the plan (1-96). The runs of a series are tagged together.

.PARAMETER IntervalMinutes
    With -Repeat: minutes from the start of one run to the start of the next (1-1440, default 15).

.PARAMETER ReportFolder
    Unattended: also save a copy of each report in this folder (created when missing). Reports are always saved in
    the run folders too.

.PARAMETER WaitForEvidence
    Unattended Azure runs: wait up to this many minutes after the last run for Azure Monitor metrics and request logs,
    and attach them before the reports are made (0-120, default 0 = do not wait).

.PARAMETER AnalyseCapture
    Unattended: analyse what the application did in a past window, "<start>,<end>" in UTC (for example
    "2026-12-01T13:45:00Z,2026-12-01T14:15:00Z"), with the account, workspace and filter saved in Settings, save the
    report and exit: 0 = analysed, 1 = no request of the application in the window, 2 = error.

.EXAMPLE
    .\Start-StoragePerformanceAnalyzer.cmd

.EXAMPLE
    powershell.exe -ExecutionPolicy Bypass -File .\Start-StoragePerformanceAnalyzer.ps1 -Port 9000 -DataPath D:\StorageAnalyzer

.EXAMPLE
    powershell.exe -ExecutionPolicy Bypass -File .\Start-StoragePerformanceAnalyzer.ps1 -RunPlan "Nightly throughput" -Repeat 4 -IntervalMinutes 15 -ReportFolder D:\Reports -AcceptDisclaimer
#>
[CmdletBinding()]
param(
    [ValidateRange(1024, 65535)]
    [int]$Port = 8765,
    [string]$DataPath,
    [switch]$NoBrowser,
    [switch]$AcceptDisclaimer,
    [switch]$SkipPrerequisites,
    [string]$RunPlan,
    [ValidateRange(1, 96)]
    [int]$Repeat = 1,
    [ValidateRange(1, 1440)]
    [int]$IntervalMinutes = 15,
    [string]$ReportFolder,
    [ValidateRange(0, 120)]
    [int]$WaitForEvidence = 0,
    [string]$AnalyseCapture
)

# Windows PowerShell 5.1 started from PowerShell 7 (for example with Start-Process) inherits PowerShell 7's module
# folders, whose built-in modules do not load in 5.1 (even Set-ExecutionPolicy fails). Keep the Windows PowerShell
# folders only. Operators and [IO.Path] are used here because cmdlets may not load until the path is fixed.
if ($PSVersionTable.PSEdition -eq 'Desktop' -and $env:PSModulePath) {
    $documents = [Environment]::GetFolderPath('MyDocuments')
    $pwshUserModules = [System.IO.Path]::Combine($documents, 'PowerShell\Modules')
    $pwshRoot = [System.IO.Path]::Combine($env:ProgramFiles, 'PowerShell') + '\'
    $modulePaths = @($env:PSModulePath -split ';' | Where-Object { $_ -and $_.TrimEnd('\') -ne $pwshUserModules -and -not $_.StartsWith($pwshRoot, [StringComparison]::OrdinalIgnoreCase) })
    $userModules = [System.IO.Path]::Combine($documents, 'WindowsPowerShell\Modules')
    if ($modulePaths -notcontains $userModules) { $modulePaths = @($userModules) + $modulePaths }
    $env:PSModulePath = $modulePaths -join ';'
}

$ErrorActionPreference = 'Stop'
$AppRoot = $PSScriptRoot
$WebRoot = Join-Path $AppRoot 'web'
$EngineDir = Join-Path $AppRoot 'src\engine'
if (-not $DataPath) { $DataPath = Join-Path $AppRoot 'data' }
$DataPath = [System.IO.Path]::GetFullPath($DataPath)
$HostVersion = '1.7.0'
$ProductName = 'Azure Storage Performance Analyzer'

function Write-Banner([string]$Text, [ConsoleColor]$Color = 'Cyan') { Write-Host $Text -ForegroundColor $Color }

# ---------------------------------------------------------------- banner, notice and prerequisites
# Two-row block letters: '#' full block, '^' upper half, '_' lower half (kept ASCII so the file reads the same in 5.1 and 7).
function Get-BlockText([string]$Text) {
    $glyphs = @{
        A = '_^#', '#^#'; C = '#^^', '#__'; E = '#^^', '##_'; F = '#^^', '#^ '; G = '#^^', '#_#'; L = '#  ', '#__'
        M = '#^_^#', '# ^ #'; N = '#_ #', '# ^#'; O = '#^#', '#_#'; P = '#^#', '#^^'; R = '#^#', '#^_'; S = '#^', '_#'
        T = '^#^', ' # '; U = '# #', '#_#'; Y = '#_#', ' # '; Z = '^#', '#_'
    }
    $top = ''; $bottom = ''
    foreach ($ch in $Text.ToUpperInvariant().ToCharArray()) {
        if ($ch -eq ' ') { $top += '  '; $bottom += '  '; continue }
        $g = $glyphs[[string]$ch]
        $top += $g[0] + ' '; $bottom += $g[1] + ' '
    }
    $full = [string][char]0x2588; $upper = [string][char]0x2580; $lower = [string][char]0x2584
    return @($top, $bottom) | ForEach-Object { $_.TrimEnd().Replace('#', $full).Replace('^', $upper).Replace('_', $lower) }
}

function Show-Banner {
    $inner = 62
    $hz = [string][char]0x2500; $vt = [string][char]0x2502
    $line = {
        param([string]$Text, [ConsoleColor]$Color)
        $pad = [Math]::Max(0, $inner - $Text.Length); $left = [int][Math]::Floor($pad / 2)
        Write-Host ('  ' + $vt) -NoNewline -ForegroundColor DarkCyan
        Write-Host ((' ' * $left) + $Text + (' ' * ($pad - $left))) -NoNewline -ForegroundColor $Color
        Write-Host $vt -ForegroundColor DarkCyan
    }
    Write-Host ''
    Write-Host ('  ' + [char]0x250C + ($hz * $inner) + [char]0x2510) -ForegroundColor DarkCyan
    & $line '' Gray
    foreach ($part in @(@('AZURE STORAGE', 'Cyan'), @('PERFORMANCE', 'White'), @('ANALYZER', 'Cyan'))) {
        foreach ($row in (Get-BlockText $part[0])) { & $line $row $part[1] }
        & $line '' Gray
    }
    & $line 'Measure it.  Prove it.  Move it.' White
    & $line 'On-premises <-> Azure Storage performance, with evidence' DarkGray
    & $line '' Gray
    Write-Host ('  ' + [char]0x2514 + ($hz * $inner) + [char]0x2518) -ForegroundColor DarkCyan
    Write-Host ''
    Write-Host '  Solution Developed by' -ForegroundColor DarkGray
    Write-Host '  Zahir Hussain Shah' -ForegroundColor White
    Write-Host '  Sr. Cloud & AI Solution Engineer' -ForegroundColor Gray
    Write-Host '  Microsoft Qatar' -ForegroundColor Cyan
    Write-Host ''
}

function Show-Disclaimer {
    Write-Host '  ' -NoNewline
    Write-Host '  READ-ONLY: THIS SCRIPT DOES NOT CHANGE ANYTHING  ' -ForegroundColor Black -BackgroundColor Green
    Write-Host ''
    @(
        '  This script doesn''t make any change to, or modify, any resource or setting,'
        '  on-premises or in Azure. It only reads:'
        ''
        '  - Azure Storage: it lists blobs, reads blobs and their properties, and reads'
        '    the logging setting. It never uploads, overwrites or deletes anything.'
        '  - Azure Monitor and Log Analytics: it reads metrics, diagnostic settings and'
        '    logs. It never creates or changes a diagnostic setting or a workspace.'
        '  - On-premises: it reads files, folders and network details. It never creates,'
        '    changes or deletes files on your disks or shares; downloads are measured in'
        '    memory and never saved.'
        '  - The only files it writes are its own results, reports and settings, in its'
        ('    data folder: ' + $DataPath)
    ) | ForEach-Object { Write-Host $_ -ForegroundColor Green }
    Write-Host ''
    Write-Host '  DISCLAIMER' -ForegroundColor Yellow
    @(
        '  This is not a Microsoft product, and it is not owned, published or supported'
        '  by Microsoft. It is a custom script developed to help Azure customers analyse'
        '  Azure Storage performance to and from Azure during the planning and migration'
        '  stages.'
        ''
        '  - It is provided "as is", without warranty or support. Use it at your own risk.'
        '  - Results describe this computer, its network path and the time of the test.'
        '    They are not a guarantee or an official benchmark of Azure performance.'
        '  - Reading blobs counts as normal read transactions and data transfer on your'
        '    Azure bill.'
        '  - Access keys and tokens stay in memory and are never written to disk.'
        ''
        '  When you answer Yes, the script relaxes the PowerShell execution policy for'
        '  this window only (nothing is saved) and, if it is missing, installs the'
        '  PowerShell module it needs for Azure sign-in (Az.Accounts, for your user only).'
    ) | ForEach-Object { Write-Host $_ -ForegroundColor Gray }
    Write-Host ''
}

function Confirm-Disclaimer {
    if ($AcceptDisclaimer) { Write-Host '  Notice accepted with -AcceptDisclaimer.' -ForegroundColor DarkGray; return $true }
    $choices = [System.Management.Automation.Host.ChoiceDescription[]]@(
        (New-Object System.Management.Automation.Host.ChoiceDescription '&Yes', 'Continue: set the execution policy for this window, check the modules and start the tool'),
        (New-Object System.Management.Automation.Host.ChoiceDescription '&No', 'Exit without running or changing anything'))
    # No default answer: Enter alone does not continue.
    try { return ($Host.UI.PromptForChoice('', '  Would you like to continue?', $choices, -1) -eq 0) }
    catch {
        Write-Warning 'This PowerShell session cannot ask for confirmation. Start it again with -AcceptDisclaimer to accept the notice.'
        return $false
    }
}

# After Yes: relax the execution policy for this PowerShell process only (nothing is saved), so the modules the
# tool loads can run. A Group Policy setting still wins; that is reported by the checks.
$script:PolicyNote = $null
function Set-SessionExecutionPolicy {
    try { Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force -ErrorAction Stop }
    catch { $script:PolicyNote = $_.Exception.Message }
}

function Write-Check([string]$State, [string]$Text) {
    $tags = @{ ok = @('[ok]', 'Green'); warn = @('[!!]', 'Yellow'); info = @('[--]', 'DarkGray'); get = @('[..]', 'Cyan') }
    Write-Host ('  ' + $tags[$State][0] + '  ') -NoNewline -ForegroundColor $tags[$State][1]
    Write-Host $Text
}

$script:GalleryReady = $false
function Initialize-Gallery {
    if ($script:GalleryReady) { return }
    # Windows PowerShell 5.1 may default to TLS 1.0/1.1, which the PowerShell Gallery refuses; proxies may need the signed-in user.
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
    try { [System.Net.WebRequest]::DefaultWebProxy.Credentials = [System.Net.CredentialCache]::DefaultNetworkCredentials } catch { }
    if ($PSVersionTable.PSEdition -eq 'Desktop') {
        $nuget = Get-PackageProvider -ListAvailable -Name NuGet -ErrorAction SilentlyContinue | Where-Object { $_.Version -ge [version]'2.8.5.201' }
        if (-not $nuget) {
            Write-Check get 'Installing the NuGet package provider for the current user (Install-Module needs it)...'
            Install-PackageProvider -Name NuGet -MinimumVersion 2.8.5.201 -Scope CurrentUser -Force -ErrorAction Stop | Out-Null
        }
    }
    # Use the repositories this computer is configured with (organisations often point to an internal mirror);
    # register the PowerShell Gallery only when no repository is registered at all.
    if (-not @(Get-PSRepository -ErrorAction SilentlyContinue).Count) {
        Write-Check get 'No PowerShell repository is registered: registering the PowerShell Gallery...'
        Register-PSRepository -Default -ErrorAction Stop
    }
    $script:GalleryReady = $true
}

function Install-ToolModule([string]$Name, [string]$Why) {
    Write-Check get "$Name is missing - installing it for the current user (this can take a minute)..."
    try {
        Initialize-Gallery
        $found = Find-Module -Name $Name -ErrorAction Stop | Select-Object -First 1
        Install-Module -Name $Name -Repository $found.Repository -Scope CurrentUser -Force -AllowClobber -ErrorAction Stop -WarningAction SilentlyContinue
        $m = Get-Module -ListAvailable -Name $Name | Sort-Object Version -Descending | Select-Object -First 1
        Write-Check ok "$Name $($m.Version) installed from $($found.Repository) ($Why)"
    }
    catch {
        Write-Check warn "$Name could not be installed: $($_.Exception.Message)"
        Write-Host "        Install it later with: Install-Module $Name -Scope CurrentUser" -ForegroundColor DarkGray
    }
}

function Test-Prerequisites {
    Write-Host '  Checking what the tool needs on this computer' -ForegroundColor White
    Write-Check ok ('PowerShell {0} {1}' -f $PSVersionTable.PSEdition, $PSVersionTable.PSVersion)
    if ($PSVersionTable.PSEdition -ne 'Desktop' -and -not $IsWindows) { Write-Check warn 'Not Windows: file pickers, network adapter details and the power plan are not available.' }

    $policy = try { Get-ExecutionPolicy } catch { 'unknown' }
    if ($script:PolicyNote) { Write-Check warn "Execution policy is $policy for this window: $($script:PolicyNote)" }
    else { Write-Check ok "Execution policy: $policy for this PowerShell window only (not saved)" }

    try { Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop; Write-Check ok 'Windows file and folder pickers (System.Windows.Forms)' }
    catch { Write-Check warn 'Windows file pickers are not available here: type file and folder paths instead.' }
    $missing = @('Get-NetAdapter', 'Get-NetIPAddress', 'Resolve-DnsName', 'Get-CimInstance' | Where-Object { -not (Get-Command $_ -ErrorAction SilentlyContinue) })
    if ($missing.Count) { Write-Check warn ("Windows cmdlets not found ({0}): network adapter and DNS details are left out of the reports." -f ($missing -join ', ')) }
    else { Write-Check ok 'Windows network and system cmdlets (NetAdapter, NetTCPIP, DnsClient, CIM)' }

    # Microsoft Entra ID sign-in (Azure Monitor metrics, Log Analytics) uses Azure CLI, or Az.Accounts when Azure CLI is not installed.
    $why = 'Microsoft Entra ID sign-in for Azure Monitor metrics and Log Analytics'
    $az = Get-AzCliPath
    if ($az) { Write-Check ok "Azure CLI ($az) - $why" }
    else { Write-Check info 'Azure CLI not installed: Az.Accounts is used for the sign-in instead' }
    $m = Get-Module -ListAvailable -Name Az.Accounts -ErrorAction SilentlyContinue | Sort-Object Version -Descending | Select-Object -First 1
    if ($m) { Write-Check ok "Az.Accounts $($m.Version) - $why" }
    elseif (-not $az) { Install-ToolModule 'Az.Accounts' $why }
    else { Write-Check info 'Az.Accounts not installed (not needed: Azure CLI signs in)' }
    Write-Host ''
}

# ---------------------------------------------------------------- engine
function Import-PerfLabEngine {
    $existing = 'BlobPerfLab.Engine' -as [type]
    if ($existing) {
        if ($existing::Version -ne $HostVersion) {
            throw "An older engine ($($existing::Version)) is already loaded in this PowerShell session. Start a new PowerShell window."
        }
        return
    }
    $files = @(Get-ChildItem -Path $EngineDir -Filter '*.cs' | Sort-Object Name | ForEach-Object { $_.FullName })
    if ($files.Count -eq 0) { throw "Engine source not found in $EngineDir" }
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    if ($PSVersionTable.PSEdition -eq 'Desktop') {
        Add-Type -Path $files -ReferencedAssemblies @('System', 'System.Core', 'System.Net.Http', 'System.Xml', 'System.IO.Compression') -IgnoreWarnings -WarningAction SilentlyContinue
    }
    else {
        Add-Type -Path $files -IgnoreWarnings -WarningAction SilentlyContinue
    }
    Write-Host ("  Measurement engine compiled in {0:N1} s" -f $sw.Elapsed.TotalSeconds)
}

# ---------------------------------------------------------------- Azure identity
$script:TokenCache = @{}
$script:AzStatusCache = $null

function Get-AzCliPath {
    $cmd = Get-Command az -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { return $cmd.Source }
    return $null
}

function Invoke-AzCliJson([string[]]$Arguments, [ref]$ErrorText) {
    $az = Get-AzCliPath
    if (-not $az) { return $null }
    $ErrorActionPreference = 'Continue'
    $all = & $az @Arguments 2>&1
    $code = $LASTEXITCODE
    $out = @($all | Where-Object { $_ -isnot [System.Management.Automation.ErrorRecord] })
    if ($ErrorText) { $ErrorText.Value = (@($all | Where-Object { $_ -is [System.Management.Automation.ErrorRecord] } | ForEach-Object { $_.Exception.Message }) -join ' ').Trim() }
    if ($code -ne 0 -or $out.Count -eq 0) { return $null }
    try { return (($out | Out-String) | ConvertFrom-Json) } catch { return $null }
}

$script:LastTokenError = $null

function Get-PerfLabToken([string]$Resource, [string]$TenantId, [string]$SubscriptionId, [switch]$Force) {
    $key = "$Resource|$TenantId|$SubscriptionId"
    $cached = $script:TokenCache[$key]
    if (-not $Force -and $cached -and $cached.ExpiresUtc -gt [DateTime]::UtcNow.AddMinutes(5)) { return $cached }
    $result = $null
    $cliArgs = @('account', 'get-access-token', '--resource', $Resource, '-o', 'json')
    # --subscription picks the account signed in for that subscription; --tenant alone uses the default account
    if ($SubscriptionId) { $cliArgs += @('--subscription', $SubscriptionId) }
    elseif ($TenantId) { $cliArgs += @('--tenant', $TenantId) }
    $cliErr = ''
    $o = Invoke-AzCliJson $cliArgs ([ref]$cliErr)
    if ($o -and $o.accessToken) {
        $exp = [DateTime]::UtcNow.AddMinutes(30)
        if ($o.PSObject.Properties['expires_on'] -and $o.expires_on) { $exp = [DateTimeOffset]::FromUnixTimeSeconds([long]$o.expires_on).UtcDateTime }
        elseif ($o.PSObject.Properties['expiresOn'] -and $o.expiresOn) { $exp = ([datetime]$o.expiresOn).ToUniversalTime() }
        $result = [pscustomobject]@{ Token = [string]$o.accessToken; ExpiresUtc = $exp; Source = 'Azure CLI' }
    }
    if (-not $result -and (Get-Module -ListAvailable -Name Az.Accounts)) {
        # Az.Accounts prints upgrade notices from its own scope; keep the server console clean
        $savedWarning = $global:WarningPreference
        $global:WarningPreference = 'SilentlyContinue'
        try {
            Import-Module Az.Accounts -ErrorAction Stop -WarningAction SilentlyContinue
            if (Get-AzContext -ErrorAction SilentlyContinue) {
                $azArgs = @{ ResourceUrl = $Resource; ErrorAction = 'Stop'; WarningAction = 'SilentlyContinue' }
                if ($TenantId) { $azArgs.TenantId = $TenantId }
                $t = Get-AzAccessToken @azArgs
                $tok = $t.Token
                if ($tok -is [System.Security.SecureString]) { $tok = [System.Net.NetworkCredential]::new('', $tok).Password }
                $result = [pscustomobject]@{ Token = [string]$tok; ExpiresUtc = $t.ExpiresOn.UtcDateTime; Source = 'Az PowerShell' }
            }
        }
        catch { Write-Verbose "Az PowerShell token failed: $($_.Exception.Message)" }
        finally { $global:WarningPreference = $savedWarning }
    }
    if ($result) {
        $script:TokenCache[$key] = $result
        $script:LastTokenError = $null
    }
    elseif ($cliErr -or (Get-AzCliPath)) {
        $m = [regex]::Match([string]$cliErr, 'AADSTS\d+:[^.]*\.')
        $msg = if ($m.Success) { $m.Value } elseif ($cliErr) { ([string]$cliErr).Substring(0, [Math]::Min(240, ([string]$cliErr).Length)) } else { 'No token from the Azure CLI or Az PowerShell.' }
        $script:LastTokenError = [ordered]@{ utc = [DateTime]::UtcNow.ToString('o'); resource = $Resource; message = $msg }
    }
    return $result
}

function Get-AzureStatus([switch]$Refresh) {
    if (-not $Refresh -and $script:AzStatusCache -and $script:AzStatusCache.at -gt [DateTime]::UtcNow.AddSeconds(-60)) { return $script:AzStatusCache.value }
    $status = [ordered]@{ cliInstalled = [bool](Get-AzCliPath); cliSignedIn = $false; azModule = [bool](Get-Module -ListAvailable -Name Az.Accounts) }
    $sub = Get-SubscriptionSetting
    if ($status.cliInstalled) {
        $acct = $null
        if ($sub) { $acct = Invoke-AzCliJson @('account', 'show', '--subscription', $sub, '-o', 'json'); if ($acct) { $status.subscriptionSource = 'settings' } }
        if (-not $acct) { $acct = Invoke-AzCliJson @('account', 'show', '-o', 'json'); if ($acct) { $status.subscriptionSource = 'Azure CLI default' } }
        if ($acct) {
            $status.cliSignedIn = $true
            $status.user = [string]$acct.user.name
            $status.tenantId = [string]$acct.tenantId
            $status.subscriptionId = [string]$acct.id
            $status.subscriptionName = [string]$acct.name
        }
    }
    # An explicit refresh proves a token can be issued (sign-in frequency policies can expire the CLI session)
    if ($Refresh -and $status.cliSignedIn) { $null = Get-PerfLabToken 'https://management.azure.com/' $status.tenantId $(if ($status.subscriptionSource -eq 'settings') { $sub } else { $null }) }
    $status.azPsSignedIn = @($script:TokenCache.Values | Where-Object { $_.Source -eq 'Az PowerShell' -and $_.ExpiresUtc -gt [DateTime]::UtcNow }).Count -gt 0
    if ($script:LastTokenError) { $status.tokenError = $script:LastTokenError }
    $script:AzStatusCache = @{ at = [DateTime]::UtcNow; value = $status }
    return $status
}

# ---------------------------------------------------------------- environment evidence
$script:StaticEnv = $null

function Get-StaticEnvironment {
    if ($script:StaticEnv) { return $script:StaticEnv }
    $info = [ordered]@{}
    $info.computerName = $env:COMPUTERNAME
    $info.userName = "$env:USERDOMAIN\$env:USERNAME"
    try {
        $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
        $info.os = "$($os.Caption) $($os.Version) (build $($os.BuildNumber))"
        $info.lastBootUtc = $os.LastBootUpTime.ToUniversalTime().ToString('o')
        $info.memoryGiB = [math]::Round($os.TotalVisibleMemorySize / 1MB, 1)
    }
    catch { $info.os = [Environment]::OSVersion.VersionString }
    try {
        $cs = Get-CimInstance Win32_ComputerSystem -ErrorAction Stop
        $info.manufacturer = [string]$cs.Manufacturer
        $info.model = [string]$cs.Model
        $info.domain = [string]$cs.Domain
    }
    catch { }
    try {
        $cpu = @(Get-CimInstance Win32_Processor -ErrorAction Stop)
        $info.cpu = ([string]$cpu[0].Name).Trim()
        $info.cpuSockets = $cpu.Count
        $info.cpuCores = ($cpu | Measure-Object -Property NumberOfCores -Sum).Sum
        $info.cpuLogical = ($cpu | Measure-Object -Property NumberOfLogicalProcessors -Sum).Sum
    }
    catch { $info.cpuLogical = [Environment]::ProcessorCount }
    $info.powershell = "$($PSVersionTable.PSEdition) $($PSVersionTable.PSVersion)"
    $info.dotnet = [BlobPerfLab.Engine]::RuntimeProperty('FrameworkDescription')
    $info.osArchitecture = [BlobPerfLab.Engine]::RuntimeProperty('OSArchitecture')
    try { $tz = [TimeZoneInfo]::Local; $info.timeZone = "$($tz.Id) (UTC$(if ($tz.BaseUtcOffset -ge [TimeSpan]::Zero) { '+' } else { '-' })$($tz.BaseUtcOffset.ToString('hh\:mm')))" } catch { }
    try {
        $plan = (& powercfg.exe /getactivescheme 2>$null | Out-String).Trim()
        if ($plan) { $info.powerPlan = ($plan -replace '^.*?:\s*', '') }
    }
    catch { }
    try {
        $nics = @(Get-NetAdapter -ErrorAction Stop | Where-Object { $_.Status -eq 'Up' } | ForEach-Object {
                [ordered]@{ name = $_.Name; description = $_.InterfaceDescription; linkSpeed = [string]$_.LinkSpeed; mediaType = [string]$_.MediaType }
            })
        $info.networkAdapters = $nics
        $ips = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop | Where-Object { $_.IPAddress -ne '127.0.0.1' -and $_.AddressState -eq 'Preferred' } | ForEach-Object {
                [ordered]@{ interface = $_.InterfaceAlias; address = $_.IPAddress; prefix = $_.PrefixLength }
            })
        $info.ipv4 = $ips
    }
    catch { }
    try {
        $winhttp = (& netsh.exe winhttp show proxy 2>$null | Out-String).Trim() -replace '\s+', ' '
        $ie = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings' -ErrorAction Stop
        $info.proxy = [ordered]@{
            winHttp       = $winhttp
            userProxyOn   = [bool]($ie.PSObject.Properties['ProxyEnable'] -and $ie.ProxyEnable -eq 1)
            userProxy     = $(if ($ie.PSObject.Properties['ProxyServer']) { [string]$ie.ProxyServer } else { '' })
            autoConfigUrl = $(if ($ie.PSObject.Properties['AutoConfigURL']) { [string]$ie.AutoConfigURL } else { '' })
            envHttpsProxy = [string]$env:HTTPS_PROXY
        }
    }
    catch { }
    $info.azureVm = Get-AzureVmMetadata
    $script:StaticEnv = $info
    return $info
}

function Get-AzureVmMetadata {
    try {
        $req = [System.Net.WebRequest]::Create('http://169.254.169.254/metadata/instance/compute?api-version=2021-02-01')
        $req.Headers.Add('Metadata', 'true')
        $req.Proxy = $null
        $req.Timeout = 800
        $resp = $req.GetResponse()
        $reader = New-Object System.IO.StreamReader($resp.GetResponseStream())
        $o = $reader.ReadToEnd() | ConvertFrom-Json
        $resp.Close()
        return [ordered]@{ isAzureVm = $true; location = [string]$o.location; vmSize = [string]$o.vmSize; zone = [string]$o.zone; name = [string]$o.name }
    }
    catch { return [ordered]@{ isAzureVm = $false } }
}

function Get-RunEnvironmentJson([string]$BlobHost) {
    $info = [ordered]@{}
    foreach ($k in (Get-StaticEnvironment).Keys) { $info[$k] = $script:StaticEnv[$k] }
    $info.collectedUtc = [DateTime]::UtcNow.ToString('o')
    try {
        $w32 = @(& w32tm.exe /query /status 2>$null | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ })
        if ($w32.Count -gt 0) { $info.timeSync = ($w32 | Select-Object -First 12) -join ' | ' }
    }
    catch { }
    if ($BlobHost) {
        try {
            $records = @(Resolve-DnsName -Name $BlobHost -ErrorAction Stop | ForEach-Object {
                    $data = ''
                    if ($_.PSObject.Properties['NameHost'] -and $_.NameHost) { $data = [string]$_.NameHost }
                    elseif ($_.PSObject.Properties['IPAddress'] -and $_.IPAddress) { $data = [string]$_.IPAddress }
                    [ordered]@{ name = [string]$_.Name; type = [string]$_.Type; ttl = [int]$_.TTL; data = $data }
                })
            $info.dnsChain = $records
        }
        catch { $info.dnsError = $_.Exception.Message }
    }
    return ($info | ConvertTo-Json -Depth 6 -Compress)
}

# ---------------------------------------------------------------- on-premises storage evidence
# What only the storage and SMB cmdlets tell about a folder: the disk behind a local volume (model, bus, media, sectors,
# Storage Spaces layout), the volume (file system, cluster size), and for a share the SMB client settings and, in an
# elevated session, the connection itself (dialect, signing, encryption, multichannel). Read-only; cached per path.
$script:OnPremDetailCache = @{}

function Get-OnPremDetail([string]$Path) {
    if (-not $Path -or -not $Path.Trim()) { return $null }
    $full = $Path.Trim()
    try { $full = [System.IO.Path]::GetFullPath($full) } catch { return $null }
    $key = $full.ToLowerInvariant()
    $hit = $script:OnPremDetailCache[$key]
    if ($hit -and ([DateTime]::UtcNow - $hit.at).TotalMinutes -lt 10) { return $hit.json }
    $d = [ordered]@{}
    $d.collectedUtc = [DateTime]::UtcNow.ToString('o')
    $isUnc = $full.StartsWith('\\')
    $drive = $null
    if (-not $isUnc -and $full.Length -ge 2 -and $full[1] -eq ':') { $drive = $full.Substring(0, 1).ToUpperInvariant() }
    $mapped = $null
    if ($drive) {
        try { $ld = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='$($drive):'" -ErrorAction Stop; if ($ld.DriveType -eq 4) { $mapped = [string]$ld.ProviderName } } catch { }
    }
    $isAdmin = $false
    try { $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) } catch { }
    $d.elevated = $isAdmin
    if ($drive -and -not $mapped) {
        try {
            $vol = Get-Volume -DriveLetter $drive -ErrorAction Stop
            $d.volume = [ordered]@{ fileSystem = [string]$vol.FileSystemType; label = [string]$vol.FileSystemLabel; allocationUnitBytes = [long]$vol.AllocationUnitSize; sizeBytes = [long]$vol.Size; freeBytes = [long]$vol.SizeRemaining; health = [string]$vol.HealthStatus; driveType = [string]$vol.DriveType; dedupMode = [string]$vol.DedupMode }
        }
        catch { $d.volumeError = $_.Exception.Message }
        try {
            $part = Get-Partition -DriveLetter $drive -ErrorAction Stop
            $disk = Get-Disk -Number $part.DiskNumber -ErrorAction Stop
            $d.disk = [ordered]@{ number = [int]$disk.Number; model = ([string]$disk.FriendlyName).Trim(); bus = [string]$disk.BusType; sizeBytes = [long]$disk.Size; partitionStyle = [string]$disk.PartitionStyle; health = [string]$disk.HealthStatus; logicalSectorBytes = [int]$disk.LogicalSectorSize; physicalSectorBytes = [int]$disk.PhysicalSectorSize; clustered = [bool]$disk.IsClustered; boot = [bool]$disk.IsBoot }
            try {
                $pd = Get-PhysicalDisk -ErrorAction Stop | Where-Object { [string]$_.DeviceId -eq [string]$disk.Number } | Select-Object -First 1
                if ($pd) { $d.disk.mediaType = [string]$pd.MediaType; $d.disk.spindleSpeed = [string]$pd.SpindleSpeed; $d.disk.firmware = [string]$pd.FirmwareVersion }
            }
            catch { }
            if ([string]$disk.BusType -eq 'Spaces') {
                try {
                    $vd = Get-VirtualDisk -ErrorAction Stop | Where-Object { $_.UniqueId -eq $disk.UniqueId } | Select-Object -First 1
                    if ($vd) { $d.virtualDisk = [ordered]@{ name = [string]$vd.FriendlyName; resiliency = [string]$vd.ResiliencySettingName; columns = [int]$vd.NumberOfColumns; interleaveBytes = [long]$vd.Interleave; provisioning = [string]$vd.ProvisioningType } }
                }
                catch { }
            }
        }
        catch { $d.diskError = $_.Exception.Message }
    }
    $unc = if ($isUnc) { $full } elseif ($mapped) { $mapped } else { $null }
    if ($unc) {
        $parts = $unc.TrimStart('\').Split('\')
        $server = $parts[0]
        $share = if ($parts.Count -gt 1) { $parts[1] } else { '' }
        $d.share = [ordered]@{ server = $server; share = $share; mappedAs = $(if ($mapped) { "$($drive):" } else { $null }) }
        $sameServer = { param($n) $n = [string]$n; $n -eq $server -or $n.Split('.')[0] -eq $server.Split('.')[0] }
        try {
            $cfg = Get-SmbClientConfiguration -ErrorAction Stop
            $d.smbClient = [ordered]@{ requireSigning = [bool]$cfg.RequireSecuritySignature; enableSigning = [bool]$cfg.EnableSecuritySignature; multichannel = [bool]$cfg.EnableMultiChannel; bandwidthThrottling = -not [bool]$cfg.DisableBandwidthThrottling; largeMtu = [bool]$cfg.EnableLargeMtu; directoryCacheLifetimeSec = [int]$cfg.DirectoryCacheLifetime; fileInfoCacheLifetimeSec = [int]$cfg.FileInfoCacheLifetime; sessionTimeoutSec = [int]$cfg.SessionTimeout }
        }
        catch { }
        try {
            $conn = @(Get-SmbConnection -ErrorAction Stop | Where-Object { $_.ShareName -eq $share -and (& $sameServer $_.ServerName) })
            if ($conn.Count) { $c = $conn[0]; $d.smbConnection = [ordered]@{ dialect = [string]$c.Dialect; signed = [bool]$c.Signed; encrypted = [bool]$c.Encrypted; continuouslyAvailable = [bool]$c.ContinuouslyAvailable; redirected = [bool]$c.Redirected; opens = [int]$c.NumOpens } }
            else { $d.smbConnectionNote = 'No SMB connection to this share yet: Windows opens one at first use.' }
        }
        catch { $d.smbConnectionNote = $(if ($isAdmin) { $_.Exception.Message } else { 'The dialect, signing and encryption of the connection need an elevated PowerShell (Get-SmbConnection).' }) }
        try {
            $mc = @(Get-SmbMultichannelConnection -ErrorAction Stop | Where-Object { & $sameServer $_.ServerName })
            if ($mc.Count) { $d.smbMultichannel = @($mc | ForEach-Object { [ordered]@{ clientIp = [string]$_.ClientIpAddress; serverIp = [string]$_.ServerIpAddress; rss = [bool]$_.ClientRSSCapable; rdma = [bool]$_.ClientRdmaCapable; linkSpeedBps = [long]$_.ClientLinkSpeed } }) }
        }
        catch { }
        if (Get-Command Get-NfsClientConfiguration -ErrorAction SilentlyContinue) {
            try {
                $nfs = Get-NfsClientConfiguration -ErrorAction Stop
                $d.nfsClient = [ordered]@{ transport = [string]$nfs.TransportProtocol; mountType = [string]$nfs.MountType; readBufferBytes = [long]$nfs.ReadBufferSize; writeBufferBytes = [long]$nfs.WriteBufferSize; caseSensitive = [bool]$nfs.CaseSensitiveLookup }
            }
            catch { }
        }
        $mountExe = Join-Path $env:SystemRoot 'System32\mount.exe'
        if (Test-Path $mountExe) {
            try {
                $lines = @(& $mountExe 2>$null | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ })
                $at = -1
                for ($i = 0; $i -lt $lines.Count; $i++) { if ($lines[$i] -like "*\\$server\$share*") { $at = $i; break } }
                if ($at -ge 0) { $d.nfsMount = ($lines[$at..([Math]::Min($lines.Count - 1, $at + 12))] -join ' | ') }
            }
            catch { }
        }
    }
    $json = $d | ConvertTo-Json -Depth 5 -Compress
    $script:OnPremDetailCache[$key] = @{ at = [DateTime]::UtcNow; json = $json }
    return $json
}

# ---------------------------------------------------------------- HTTP plumbing
$MimeTypes = @{
    '.html' = 'text/html; charset=utf-8'; '.js' = 'application/javascript; charset=utf-8'; '.css' = 'text/css; charset=utf-8'
    '.svg' = 'image/svg+xml'; '.png' = 'image/png'; '.ico' = 'image/x-icon'; '.json' = 'application/json; charset=utf-8'; '.woff2' = 'font/woff2'
}
$Utf8 = New-Object System.Text.UTF8Encoding($false)

function Send-Bytes($Context, [int]$Status, [string]$ContentType, [byte[]]$Bytes, [hashtable]$Headers) {
    $res = $Context.Response
    try {
        $res.StatusCode = $Status
        $res.ContentType = $ContentType
        $res.Headers['Cache-Control'] = 'no-store'
        $res.Headers['X-Content-Type-Options'] = 'nosniff'
        $res.Headers['Referrer-Policy'] = 'no-referrer'
        $res.Headers['X-Frame-Options'] = 'DENY'
        if ($ContentType -like 'text/html*' -and -not ($Headers -and $Headers.ContainsKey('Content-Security-Policy'))) {
            $res.Headers['Content-Security-Policy'] = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
        }
        if ($Headers) { foreach ($k in $Headers.Keys) { $res.Headers[$k] = [string]$Headers[$k] } }
        $res.ContentLength64 = $Bytes.Length
        $res.OutputStream.Write($Bytes, 0, $Bytes.Length)
    }
    catch { Write-Verbose "Response write failed: $($_.Exception.Message)" }
    finally { try { $res.OutputStream.Close() } catch { } }
}

function Send-Json($Context, [int]$Status, [string]$Json) {
    Send-Bytes $Context $Status 'application/json; charset=utf-8' ($Utf8.GetBytes($Json)) $null
}

function Send-ApiError($Context, [int]$Status, [string]$Message) {
    $sb = New-Object System.Text.StringBuilder
    [BlobPerfLab.Json]::WriteString($sb, $Message)
    Send-Json $Context $Status ('{"error":' + $sb.ToString() + '}')
}

function Read-Body($Request) {
    if (-not $Request.HasEntityBody) { return '' }
    if ($Request.ContentLength64 -gt 256MB) { throw 'Request body too large.' }
    $reader = New-Object System.IO.StreamReader($Request.InputStream, $Utf8)
    try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
}

function Get-JsonField([string]$Json, [string]$Name) {
    if (-not $Json) { return $null }
    $o = [BlobPerfLab.Json]::Obj([BlobPerfLab.Json]::Parse($Json))
    if ($null -eq $o) { return $null }
    return [BlobPerfLab.Json]::Str($o, $Name, $null)
}

function Get-Settings {
    $p = Join-Path $DataPath 'settings.json'
    if (Test-Path $p) {
        try { return (Get-Content $p -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { }
    }
    return $null
}

function Get-TenantSetting {
    $s = Get-Settings
    if ($s -and $s.PSObject.Properties['tenantId'] -and $s.tenantId) {
        $t = ([string]$s.tenantId).Trim()
        # GUID or verified domain only: the value is passed to az.cmd, which cmd.exe re-parses
        if ($t -match '^[A-Za-z0-9][A-Za-z0-9.-]{1,252}$') { return $t }
    }
    return $null
}

function Get-SubscriptionSetting {
    $s = Get-Settings
    if ($s -and $s.PSObject.Properties['subscriptionId'] -and $s.subscriptionId) {
        $v = ([string]$s.subscriptionId).Trim()
        if ($v -match '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') { return $v }
    }
    return $null
}

function Get-AzToken([string]$Resource, [switch]$Force) {
    return Get-PerfLabToken $Resource (Get-TenantSetting) (Get-SubscriptionSetting) -Force:$Force
}

function Resolve-StaticFile([string]$UrlPath) {
    $rel = [Uri]::UnescapeDataString($UrlPath.TrimStart('/'))
    if ($rel -eq '') { $rel = 'index.html' }
    if ($rel -match '\.\.|:|^[\\/]') { return $null }
    $full = [System.IO.Path]::GetFullPath((Join-Path $WebRoot $rel))
    if (-not $full.StartsWith($WebRoot, [StringComparison]::OrdinalIgnoreCase)) { return $null }
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { return $null }
    return $full
}

# ---------------------------------------------------------------- native file dialogs
# A web page cannot learn the real paths of files the user picks, so the host shows the Windows dialogs
# itself. WinForms needs an STA thread: the dialog runs in its own STA runspace, owned by a hidden
# top-most form so it opens in front of the browser. It runs asynchronously: the HTTP loop keeps serving
# and the page polls /api/dialog/result until the dialog is closed.
$DialogScript = {
    param([string]$Mode, [string]$Title, [string]$Initial)
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    [System.Windows.Forms.Application]::EnableVisualStyles()
    $owner = New-Object System.Windows.Forms.Form
    $owner.TopMost = $true
    $owner.ShowInTaskbar = $false
    $owner.FormBorderStyle = 'None'
    $owner.Opacity = 0
    $owner.StartPosition = 'CenterScreen'
    $owner.Size = New-Object System.Drawing.Size(1, 1)
    $owner.Show()
    $owner.Activate()
    try {
        if ($Mode -eq 'files') {
            $d = New-Object System.Windows.Forms.OpenFileDialog
            $d.Multiselect = $true
            $d.Title = $Title
            $d.CheckFileExists = $true
            $d.Filter = 'All files (*.*)|*.*'
            if ($Initial -and [System.IO.Directory]::Exists($Initial)) { $d.InitialDirectory = $Initial }
            if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { $d.FileNames }
        }
        else {
            $d = New-Object System.Windows.Forms.FolderBrowserDialog
            $d.Description = $Title
            $d.ShowNewFolderButton = $true
            if ($d.PSObject.Properties['UseDescriptionForTitle']) { $d.UseDescriptionForTitle = $true }
            if ($Initial -and [System.IO.Directory]::Exists($Initial)) { $d.SelectedPath = $Initial }
            if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { $d.SelectedPath }
        }
    }
    finally { $owner.Close(); $owner.Dispose() }
}

# One dialog at a time, run asynchronously so the HTTP loop keeps serving while the user picks files.
$script:Dialog = $null

function Close-NativeDialog {
    $d = $script:Dialog
    $script:Dialog = $null
    if ($d) { try { $d.PS.Dispose(); $d.RS.Dispose() } catch { } }
}

function Start-NativeDialog([string]$Mode, [string]$Title, [string]$Initial) {
    if ($script:Dialog) {
        if (-not $script:Dialog.Async.IsCompleted) { return $null }
        Close-NativeDialog
    }
    $rs = [runspacefactory]::CreateRunspace()
    $rs.ApartmentState = [System.Threading.ApartmentState]::STA
    $rs.ThreadOptions = [System.Management.Automation.Runspaces.PSThreadOptions]::ReuseThread
    $rs.Open()
    $ps = [powershell]::Create()
    $ps.Runspace = $rs
    [void]$ps.AddScript($DialogScript.ToString()).AddArgument($Mode).AddArgument($Title).AddArgument($Initial)
    $script:Dialog = @{ Id = [guid]::NewGuid().ToString('N'); Mode = $Mode; PS = $ps; RS = $rs; Async = $ps.BeginInvoke() }
    return $script:Dialog.Id
}

# JSON for the UI: pending, the picked files / folder, or an error.
function Get-NativeDialogResult([string]$Id) {
    $d = $script:Dialog
    if (-not $d -or $d.Id -ne $Id) { return $null }
    if (-not $d.Async.IsCompleted) { return '{"pending":true}' }
    try {
        $out = $d.PS.EndInvoke($d.Async)
        if ($d.PS.Streams.Error.Count -gt 0) { throw $d.PS.Streams.Error[0].Exception }
        $picked = @($out | ForEach-Object { [string]$_ } | Where-Object { $_ })
        if ($d.Mode -eq 'files') { return (Get-PickedFilesJson $picked) }
        $folder = if ($picked.Count -gt 0) { $picked[0] } else { '' }
        return (@{ path = $folder; cancelled = (-not $folder) } | ConvertTo-Json -Compress)
    }
    finally { Close-NativeDialog }
}

function Get-PickedFilesJson([string[]]$Paths) {
    $files = @(foreach ($p in $Paths) {
            $fi = New-Object System.IO.FileInfo($p)
            if ($fi.Exists) { [ordered]@{ name = $fi.Name; path = $fi.FullName; size = $fi.Length; modified = $fi.LastWriteTimeUtc.ToString('o') } }
        })
    return (@{ files = $files; cancelled = ($Paths.Count -eq 0) } | ConvertTo-Json -Depth 4 -Compress)
}

function Invoke-Route($Context) {
    $req = $Context.Request
    $path = $req.Url.AbsolutePath
    $method = $req.HttpMethod.ToUpperInvariant()

    $hostHeader = [string]$req.Headers['Host']
    if ($AllowedHosts -notcontains $hostHeader.ToLowerInvariant()) { Send-ApiError $Context 421 'Unexpected Host header.'; return }

    if ($path -match '^/report/([A-Za-z0-9_-]{6,80})$' -and $method -eq 'GET') {
        if (-not [string]::Equals([string]$req.QueryString['t'], $SessionToken, [StringComparison]::Ordinal)) { Send-ApiError $Context 401 'Missing or invalid session token.'; return }
        $r = $engine.Dispatch('GET', "/api/runs/$($Matches[1])/report", '', '', $null)
        $csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
        Send-Bytes $Context $r.Status $r.ContentType ($Utf8.GetBytes($r.Body)) @{ 'Content-Security-Policy' = $csp }
        return
    }

    if (-not $path.StartsWith('/api/')) {
        if ($method -ne 'GET' -and $method -ne 'HEAD') { Send-ApiError $Context 405 'Method not allowed.'; return }
        $file = Resolve-StaticFile $path
        if (-not $file) { Send-ApiError $Context 404 'Not found.'; return }
        $ext = [System.IO.Path]::GetExtension($file).ToLowerInvariant()
        $type = $MimeTypes[$ext]
        if (-not $type) { $type = 'application/octet-stream' }
        if ($ext -eq '.html' -and [System.IO.Path]::GetFileName($file) -eq 'index.html') {
            $html = [System.IO.File]::ReadAllText($file, $Utf8).Replace('__PERFLAB_TOKEN__', $SessionToken)
            Send-Bytes $Context 200 $type ($Utf8.GetBytes($html)) $null
        }
        else { Send-Bytes $Context 200 $type ([System.IO.File]::ReadAllBytes($file)) $null }
        return
    }

    $presented = [string]$req.Headers['X-PerfLab-Token']
    if (-not $presented -or -not [string]::Equals($presented, $SessionToken, [StringComparison]::Ordinal)) { Send-ApiError $Context 401 'Missing or invalid session token. Reload the page.'; return }
    if ($method -ne 'GET' -and $method -ne 'POST') { Send-ApiError $Context 405 'Method not allowed.'; return }
    $body = Read-Body $req
    $extras = @{}

    switch -Regex ($path) {
        '^/api/host$' {
            $info = [ordered]@{
                hostVersion = $HostVersion; powershell = "$($PSVersionTable.PSEdition) $($PSVersionTable.PSVersion)"
                dataPath = $DataPath; appRoot = $AppRoot; port = $script:BoundPort; computerName = $env:COMPUTERNAME
                startedUtc = $StartedUtc; downloadsPath = $(if ($env:USERPROFILE) { Join-Path $env:USERPROFILE 'Downloads' } else { '' })
            }
            Send-Json $Context 200 ($info | ConvertTo-Json -Compress); return
        }
        '^/api/azure/status$' {
            $st = Get-AzureStatus -Refresh:($req.Url.Query -match 'refresh=1')
            Send-Json $Context 200 ($st | ConvertTo-Json -Compress); return
        }
        '^/api/azure/login$' {
            $az = Get-AzCliPath
            if (-not $az) { Send-ApiError $Context 400 'Azure CLI is not installed on this machine. Install it, or use the generated commands on a machine that has it and import the JSON results.'; return }
            $tenant = Get-TenantSetting
            $sub = Get-SubscriptionSetting
            if (-not $tenant -and $sub) { $known = Invoke-AzCliJson @('account', 'show', '--subscription', $sub, '-o', 'json'); if ($known -and ([string]$known.tenantId) -match '^[0-9a-fA-F-]{36}$') { $tenant = [string]$known.tenantId } }
            if (-not $tenant -and $script:AzStatusCache -and ([string]$script:AzStatusCache.value.tenantId) -match '^[0-9a-fA-F-]{36}$') { $tenant = [string]$script:AzStatusCache.value.tenantId }
            $loginArgs = '/c az login' + $(if ($tenant) { " --tenant $tenant" } else { '' }) + ' & pause'
            Start-Process -FilePath 'cmd.exe' -ArgumentList $loginArgs | Out-Null
            $engine.Audit('azure.signin', '', 'Azure CLI sign-in window opened' + $(if ($tenant) { " for tenant $tenant" } else { '' }))
            $script:AzStatusCache = $null
            $script:TokenCache = @{}
            Send-Json $Context 200 '{"started":true}'; return
        }
        '^/api/env$' {
            Send-Json $Context 200 (Get-RunEnvironmentJson -BlobHost ($engine.AzureHost())); return
        }
        '^/api/shutdown$' {
            Send-Json $Context 200 '{"stopping":true}'
            $script:StopRequested = $true
            return
        }
        '^/api/dialog/(files|folder)$' {
            $mode = $Matches[1]
            if ($method -ne 'POST') { Send-ApiError $Context 405 'Use POST.'; return }
            if (-not [Environment]::UserInteractive) { Send-ApiError $Context 409 'This PowerShell session has no desktop to show a dialog on. Type the path instead.'; return }
            $initial = [string](Get-JsonField $body 'initial')
            $title = [string](Get-JsonField $body 'title')
            if (-not $title) { $title = $(if ($mode -eq 'files') { 'Select the files to read' } else { 'Select a folder' }) }
            try { $id = Start-NativeDialog $mode $title $initial }
            catch { Send-ApiError $Context 500 ('The Windows dialog could not be shown (' + $_.Exception.Message + '). Type the path instead.'); return }
            if (-not $id) { Send-ApiError $Context 409 'A Windows file dialog is already open (it may be behind other windows or on the taskbar). Finish or cancel it first.'; return }
            Send-Json $Context 200 ('{"dialogId":"' + $id + '"}'); return
        }
        '^/api/dialog/result$' {
            try { $res = Get-NativeDialogResult ([string]$req.QueryString['id']) }
            catch { Send-ApiError $Context 500 ('The Windows dialog failed: ' + $_.Exception.Message + '. Type the path instead.'); return }
            if (-not $res) { Send-ApiError $Context 404 'No such dialog (it was already answered or the server restarted).'; return }
            Send-Json $Context 200 $res; return
        }
        '^/api/open-folder$' {
            $p = [string](Get-JsonField $body 'path')
            if (-not $p -or -not [System.IO.Directory]::Exists($p)) { Send-ApiError $Context 404 'Folder not found.'; return }
            Start-Process -FilePath 'explorer.exe' -ArgumentList ('"' + [System.IO.Path]::GetFullPath($p) + '"') | Out-Null
            Send-Json $Context 200 '{"opened":true}'; return
        }
        '^/api/targets/azure$' {
            if ((Get-JsonField $body 'authMode') -eq 'bearer') {
                $tok = Get-AzToken 'https://storage.azure.com/'
                if (-not $tok) { Send-ApiError $Context 401 'No Microsoft Entra ID sign-in found. Run "az login" (button on the Azure setup page) or Connect-AzAccount, then try again.'; return }
                $extras.storageToken = $tok.Token
                $extras.storageTokenExpiresUtc = $tok.ExpiresUtc.ToString('o')
            }
        }
        '^/api/((run|recorder|capture)/start|capture/create)$' {
            $extras.envJson = Get-RunEnvironmentJson -BlobHost ($engine.AzureHost())
        }
        '^/api/targets/fs$' {
            try { $extras.onpremJson = Get-OnPremDetail ([string](Get-JsonField $body 'fsPath')) } catch { }
        }
        '^/api/capture/start$' {
            if ((Get-JsonField $body 'storage') -in @('onprem', 'both')) {
                try { $extras.onpremJson = Get-OnPremDetail ([string](Get-JsonField $body 'onpremPath')) } catch { }
            }
        }
        '^/api/(runs/[^/]+/azure-metrics|azure/inspect|azure/locate|azure/readiness|azure/monitoring|azure/metrics-peek|capture/live)$' {
            $tok = Get-AzToken 'https://management.azure.com/'
            if ($tok) { $extras.armToken = $tok.Token }
        }
        '^/api/(runs/[^/]+/azure-(logs|activity)|azure/readiness|azure/monitoring|azure/activity-scan|capture/live)$' {
            $tok = Get-AzToken 'https://api.loganalytics.io'
            if ($tok) { $extras.laToken = $tok.Token }
        }
    }

    $r = $engine.Dispatch($method, $path, $req.Url.Query, $body, $extras)
    $headers = $null
    if ($null -ne $r.Bytes) {
        $headers = @{ 'Content-Disposition' = "attachment; filename=`"$($r.FileName)`"" }
        Send-Bytes $Context $r.Status $r.ContentType $r.Bytes $headers
        return
    }
    if ($r.FileName) { $headers = @{ 'Content-Disposition' = "inline; filename=`"$($r.FileName)`"" } }
    Send-Bytes $Context $r.Status $r.ContentType ($Utf8.GetBytes($r.Body)) $headers
}

# ---------------------------------------------------------------- unattended runs (-RunPlan, -AnalyseCapture)
# The same engine without the web server, called in-process. Progress goes to the console; the exit code tells a
# scheduler or a pipeline the result.
$script:HeadlessAccount = $null
function Write-Step([string]$Text, [ConsoleColor]$Color = 'Gray') {
    Write-Host ('  ' + [DateTime]::Now.ToString('HH:mm:ss') + '  ' + $Text) -ForegroundColor $Color
}

function Invoke-Engine([string]$Method, [string]$Path, [string]$Body, [hashtable]$Extras, [string]$Query = '') {
    $r = $engine.Dispatch($Method, $Path, $Query, $Body, $Extras)
    $obj = $null
    if ($r.Body) { try { $obj = $r.Body | ConvertFrom-Json } catch { $obj = $null } }
    if ($r.Status -ge 400) {
        $msg = if ($obj -and $obj.PSObject.Properties['error']) { [string]$obj.error } else { [string]$r.Body }
        throw $msg
    }
    return $obj
}

function Wait-EngineJob([string]$JobId, [int]$TimeoutSec = 900) {
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSec)
    while ([DateTime]::UtcNow -lt $deadline) {
        $j = Invoke-Engine 'GET' "/api/jobs/$JobId" '' $null
        if ($j.status -eq 'done') { return $j.result }
        if ($j.status -eq 'failed') { throw [string]$j.error }
        Start-Sleep -Milliseconds 500
    }
    throw "The job $JobId did not finish within $TimeoutSec seconds."
}

function ConvertTo-EngineJson($Value) {
    # Built with the engine's own serializer: no depth limit, the same JSON the browser would send.
    $o = [BlobPerfLab.Json]::Parse(($Value | ConvertTo-Json -Depth 12 -Compress))
    return [BlobPerfLab.Json]::Serialize($o)
}

# A saved plan's name, or the path of a plan file (as saved in data\plans, or a bare plan).
function Get-HeadlessPlan([string]$Ref) {
    if ($Ref -match '[\\/]' -or $Ref -match '\.json$') {
        if (-not (Test-Path -LiteralPath $Ref -PathType Leaf)) { throw "Plan file not found: $Ref" }
        $text = [System.IO.File]::ReadAllText((Resolve-Path -LiteralPath $Ref).ProviderPath, $Utf8)
    }
    else {
        $slug = [BlobPerfLab.Engine]::PlanSlug($Ref)
        $r = $engine.Dispatch('GET', "/api/plans/$slug", '', '', $null)
        if ($r.Status -ge 400) { throw ("No saved plan named '$Ref' in $DataPath\plans. Save it on the Run page first, or give the path of a plan file.") }
        $text = $r.Body
    }
    $doc = $null
    try { $doc = [BlobPerfLab.Json]::Obj([BlobPerfLab.Json]::Parse($text)) } catch { }
    if ($null -eq $doc) { throw "The plan is not valid JSON: $Ref" }
    $plan = [BlobPerfLab.Json]::Obj([BlobPerfLab.Json]::Get($doc, 'plan'))
    if ($null -eq $plan) { $plan = $doc }
    $name = [BlobPerfLab.Json]::Str($doc, 'name', [BlobPerfLab.Json]::Str($plan, 'name', 'Saved plan'))
    return @{ Plan = $plan; Name = $name; Source = [BlobPerfLab.Json]::Obj([BlobPerfLab.Json]::Get($doc, 'source')) }
}

function Get-SettingValue($Settings, [string]$Name) {
    if ($Settings -and $Settings.PSObject.Properties[$Name] -and $null -ne $Settings.$Name) { return $Settings.$Name }
    return $null
}

# Acceptance targets and planning figures from Settings, as every test started from the page carries them: positive
# numbers only, and a part left out when it has none.
function Get-PlanExtras {
    $s = Get-Settings
    $num = { param($n) $v = 0.0; if ([double]::TryParse([string](Get-SettingValue $s $n), [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$v) -and $v -gt 0 -and $v -lt 1e12) { $v } else { 0 } }
    $x = @{}
    $t = @{}
    foreach ($p in @(@('uploadMiBps', 'targetUploadMiBps'), @('downloadMiBps', 'targetDownloadMiBps'), @('latencyP95Ms', 'targetLatencyP95Ms'), @('iopsMin', 'targetIops'))) { $v = & $num $p[1]; if ($v -gt 0) { $t[$p[0]] = $v } }
    if ($t.Count) { $x.targets = $t }
    $pl = @{}
    foreach ($k in @('linkMbps', 'migrateTB', 'loadMultiplier')) { $v = & $num $k; if ($v -gt 0) { $pl[$k] = $v } }
    if ($pl.Count) { $x.planning = $pl }
    return $x
}

# The target the plan reads: the one it was saved with, else the one in Settings. Azure: this user's sign-in, or a SAS
# token from PERFLAB_SAS.
function Connect-HeadlessTarget($Info) {
    $s = Get-Settings
    $kind = [BlobPerfLab.Json]::Str($Info.Plan, 'target', 'azure')
    $src = $Info.Source
    if ($kind -eq 'fs') {
        $path = if ($src) { [BlobPerfLab.Json]::Str($src, 'fsPath', $null) } else { $null }
        if (-not $path) { $path = [string](Get-SettingValue $s 'fsPath') }
        if (-not $path) { throw 'The plan reads on-premises files, but no folder is known: save the plan again on the Run page while that folder is connected.' }
        $label = [string](Get-SettingValue $s 'fsLabel')
        $null = Invoke-Engine 'POST' '/api/targets/fs' (ConvertTo-EngineJson @{ fsPath = $path; label = $(if ($label) { $label } else { 'On-premises storage' }) }) @{ onpremJson = (Get-OnPremDetail $path) }
        return "on-premises folder $path"
    }
    $acct = if ($src) { [BlobPerfLab.Json]::Str($src, 'accountName', $null) } else { $null }
    $cont = if ($src) { [BlobPerfLab.Json]::Str($src, 'container', $null) } else { $null }
    if (-not $acct) { $acct = [string](Get-SettingValue $s 'account') }
    if (-not $cont) { $cont = [string](Get-SettingValue $s 'container') }
    if (-not $acct -or -not $cont) { throw 'The plan does not say which storage account and container it reads: save it again on the Run page while that target is connected.' }
    $label = [string](Get-SettingValue $s 'targetLabel')
    $body = @{ accountName = $acct; container = $cont; label = $(if ($label) { $label } else { 'Azure Blob Storage' }) }
    $extras = @{}
    if ($env:PERFLAB_SAS) { $body.authMode = 'sas'; $body.sasToken = [string]$env:PERFLAB_SAS }
    else {
        $tok = Get-AzToken 'https://storage.azure.com/'
        if (-not $tok) {
            $why = if ($script:LastTokenError) { ' (' + $script:LastTokenError.message + ')' } else { '' }
            throw "No Microsoft Entra ID sign-in for Azure Storage$why. Sign in as this user with 'az login' (or Connect-AzAccount), or set the environment variable PERFLAB_SAS to a SAS token."
        }
        $body.authMode = 'bearer'
        $extras.storageToken = $tok.Token
        $extras.storageTokenExpiresUtc = $tok.ExpiresUtc.ToString('o')
    }
    $null = Invoke-Engine 'POST' '/api/targets/azure' (ConvertTo-EngineJson $body) $extras
    $script:HeadlessAccount = $acct
    return "$acct/$cont ($($body.authMode))"
}

function Read-RunSummary([string]$RunId) {
    $p = Join-Path (Join-Path $DataPath 'runs') (Join-Path $RunId 'summary.json')
    if (-not (Test-Path -LiteralPath $p)) { return $null }
    return ([System.IO.File]::ReadAllText($p, $Utf8) | ConvertFrom-Json)
}

function Invoke-HeadlessRun($Info, [int]$Index, [int]$Count) {
    $plan = [BlobPerfLab.Json]::Obj([BlobPerfLab.Json]::Parse([BlobPerfLab.Json]::Serialize($Info.Plan)))
    if ($Count -gt 1) { $plan['name'] = [BlobPerfLab.Json]::Str($plan, 'name', $Info.Name) + " - run $Index of $Count" }
    # The targets in Settings now, as for a test started on the page.
    $px = Get-PlanExtras
    foreach ($k in @('targets', 'planning')) {
        if ($px.ContainsKey($k)) { $plan[$k] = [BlobPerfLab.Json]::Parse(($px[$k] | ConvertTo-Json -Compress)) }
        elseif ($plan.ContainsKey($k)) { [void]$plan.Remove($k) }
    }
    # The storage account's resource ID and the workspace from Settings, so the run records where its Azure evidence is.
    if ($script:HeadlessAccount -and [BlobPerfLab.Json]::Str($plan, 'target', 'azure') -eq 'azure') {
        $s = Get-Settings
        $sub = Get-SubscriptionSetting
        $rg = ([string](Get-SettingValue $s 'resourceGroup')).Trim()
        $plan['azureResourceId'] = $(if ($sub -and $rg) { "/subscriptions/$sub/resourceGroups/$rg/providers/Microsoft.Storage/storageAccounts/$($script:HeadlessAccount)" } else { '' })
        $plan['workspaceId'] = ([string](Get-SettingValue $s 'workspaceCustomerId')).Trim()
    }
    $extras = @{ envJson = (Get-RunEnvironmentJson -BlobHost ($engine.AzureHost())) }
    $start = Invoke-Engine 'POST' '/api/run/start' ([BlobPerfLab.Json]::Serialize($plan)) $extras
    $runId = [string]$start.runId
    Write-Step "Run $Index of $Count started: $runId" Cyan
    $next = 0
    $lastToken = [DateTime]::UtcNow
    while ($true) {
        Start-Sleep -Milliseconds 1000
        $st = Invoke-Engine 'GET' '/api/run/status' '' $null "files=999999999&samples=999999999&log=$next"
        foreach ($l in @($st.log)) { if ($l -and $l.msg) { Write-Step ('  ' + [string]$l.msg) $(if ($l.level -eq 'error') { 'Red' } elseif ($l.level -eq 'warn') { 'Yellow' } else { 'DarkGray' }) } }
        if ($null -ne $st.nextLog) { $next = [int]$st.nextLog }
        if ($st.finished) { break }
        if (([DateTime]::UtcNow - $lastToken).TotalSeconds -ge 60) {
            $lastToken = [DateTime]::UtcNow
            if ($engine.NeedsStorageToken()) { $tok = Get-AzToken 'https://storage.azure.com/' -Force; if ($tok) { $engine.UpdateStorageToken($tok.Token, $tok.ExpiresUtc) } }
        }
    }
    return $runId
}

# Azure Monitor metrics (published a few minutes after each minute) and the run's request logs (2 to 15 minutes), attached
# to every run before its report is made. Waits at most -WaitForEvidence minutes after the last run.
function Add-HeadlessEvidence([string[]]$RunIds, [int]$Minutes) {
    $s = Get-Settings
    $ws = [string](Get-SettingValue $s 'workspaceCustomerId')
    $state = @{}
    foreach ($id in $RunIds) {
        $sum = Read-RunSummary $id
        if (-not $sum -or -not $sum.target -or $sum.target.kind -ne 'azure') { continue }
        $rid = if ($sum.azure -and $sum.azure.PSObject.Properties['resourceId']) { [string]$sum.azure.resourceId } else { '' }
        $w = if ($sum.azure -and $sum.azure.PSObject.Properties['workspaceId'] -and $sum.azure.workspaceId) { [string]$sum.azure.workspaceId } else { $ws }
        $state[$id] = @{ Rid = $rid; Ws = $w; Account = [string]$sum.target.accountName; Requests = [long]$sum.requests; Metrics = -not $rid; Logs = -not $w }
        if (-not $rid) { Write-Step "  $($id): no storage account resource ID (subscription and resource group in Settings), so no Azure Monitor metrics." Yellow }
        if (-not $w) { Write-Step "  $($id): no Log Analytics workspace in Settings, so no request logs." Yellow }
    }
    if (-not $state.Count) { return }
    $end = [DateTime]::UtcNow
    $deadline = $end.AddMinutes($Minutes)
    Write-Step "Waiting up to $Minutes minute(s) for the Azure evidence of $($state.Count) run(s)..." Cyan
    while ($true) {
        $now = [DateTime]::UtcNow
        $last = $now -ge $deadline
        foreach ($id in @($state.Keys)) {
            $x = $state[$id]
            if (-not $x.Logs -and (($now - $end).TotalMinutes -ge 2 -or $last)) {
                try {
                    $tok = Get-AzToken 'https://api.loganalytics.io'
                    if ($tok) {
                        $j = Invoke-Engine 'POST' "/api/runs/$id/azure-logs" (ConvertTo-EngineJson @{ workspaceId = $x.Ws; accountName = $x.Account }) @{ laToken = $tok.Token }
                        $res = Wait-EngineJob ([string]$j.jobId)
                        $rows = [long]$res.rows
                        if ($rows -ge $x.Requests -or $last) { $x.Logs = $true; Write-Step "  $($id): request logs attached ($rows rows)." Green }
                    }
                }
                catch { Write-Step "  $($id): request logs not read yet: $($_.Exception.Message)" Yellow }
            }
            if (-not $x.Metrics -and (($now - $end).TotalMinutes -ge 5 -or $last)) {
                try {
                    $tok = Get-AzToken 'https://management.azure.com/'
                    if ($tok) {
                        $j = Invoke-Engine 'POST' "/api/runs/$id/azure-metrics" (ConvertTo-EngineJson @{ resourceId = $x.Rid }) @{ armToken = $tok.Token }
                        $res = Wait-EngineJob ([string]$j.jobId)
                        $x.Metrics = $true
                        Write-Step "  $($id): Azure Monitor metrics attached ($($res.ok) of $($res.queries) queries)." Green
                    }
                }
                catch { Write-Step "  $($id): metrics not read yet: $($_.Exception.Message)" Yellow }
            }
        }
        if ($last -or -not @($state.Values | Where-Object { -not ($_.Logs -and $_.Metrics) }).Count) { break }
        Start-Sleep -Seconds 60
    }
}

function Save-HeadlessReport([string]$RunId) {
    $r = $engine.Dispatch('GET', "/api/runs/$RunId/report", '', '', $null)
    if ($r.Status -ge 400) { Write-Step "  $($RunId): the report could not be made." Yellow; return }
    $where = Join-Path (Join-Path (Join-Path $DataPath 'runs') $RunId) 'report.html'
    if ($ReportFolder) {
        New-Item -ItemType Directory -Force -Path $ReportFolder | Out-Null
        $where = Join-Path $ReportFolder ("Azure-Storage-Performance-Report-$RunId.html")
        [System.IO.File]::WriteAllText($where, $r.Body, $Utf8)
    }
    Write-Step "  Report: $where" Green
}

function Invoke-HeadlessPlan {
    $info = Get-HeadlessPlan $RunPlan
    Write-Step "Plan: $($info.Name)" White
    Write-Step ("Target: " + (Connect-HeadlessTarget $info)) White
    $ids = New-Object System.Collections.Generic.List[string]
    $code = 0
    for ($i = 1; $i -le $Repeat; $i++) {
        $began = [DateTime]::UtcNow
        try { $ids.Add((Invoke-HeadlessRun $info $i $Repeat)) }
        catch { Write-Step "Run $i of $Repeat could not start: $($_.Exception.Message)" Red; $code = 2; break }
        if ($i -lt $Repeat) {
            $nextAt = $began.AddMinutes($IntervalMinutes)
            if ($nextAt -gt [DateTime]::UtcNow) {
                Write-Step ('Next run at ' + $nextAt.ToLocalTime().ToString('HH:mm:ss')) DarkGray
                while ([DateTime]::UtcNow -lt $nextAt) { Start-Sleep -Seconds ([Math]::Max(1, [Math]::Min(30, [int][Math]::Ceiling(($nextAt - [DateTime]::UtcNow).TotalSeconds)))) }
            }
        }
    }
    if ($ids.Count -gt 1) {
        $tag = 'series-' + [DateTime]::Now.ToString('yyyyMMdd-HHmm')
        try { $null = Invoke-Engine 'POST' '/api/tags' (ConvertTo-EngineJson @{ ids = @($ids); add = $tag }) $null; Write-Step "Runs tagged $tag." DarkGray } catch { Write-Step "The runs could not be tagged: $($_.Exception.Message)" Yellow }
    }
    if ($WaitForEvidence -gt 0 -and $ids.Count) { Add-HeadlessEvidence @($ids) $WaitForEvidence }
    Write-Host ''
    foreach ($id in $ids) {
        $sum = Read-RunSummary $id
        $v = if ($sum) { $sum.verdict } else { $null }
        $rc = if ($v) { [int]$v.exitCode } else { 2 }
        $text = if (-not $sum) { 'no result saved' } elseif ($v) {
            switch ([string]$v.result) {
                'targets-met' { 'completed, every target met' }
                'completed' { 'completed (no acceptance targets set)' }
                'below-target' { 'completed, below a target' }
                'integrity' { "completed, but $($v.integrityMismatch) file(s) failed the integrity check" }
                'failures' { if ([long]$v.filesFailed -gt 0) { "completed with $($v.filesFailed) failed transfer(s)" } else { "completed with $($v.requestsFailed) failed request(s)" } }
                default { "did not complete ($($sum.status))" }
            }
        } else { [string]$sum.status }
        Write-Step ("{0}: {1}" -f $id, $text) $(if ($rc -eq 0) { 'Green' } elseif ($rc -eq 1) { 'Yellow' } else { 'Red' })
        if ($v) { foreach ($c in @($v.checks)) { if ($c) { Write-Step ("    {0}: {1} against {2} {3}" -f $c.name, [Math]::Round([double]$c.actual, 2), $(if ($c.atLeast) { 'at least' } else { 'at most' }), [Math]::Round([double]$c.target, 2)) $(if ($c.met) { 'DarkGray' } else { 'Yellow' }) } } }
        if ($v -and $v.PSObject.Properties['topError'] -and $v.topError) { Write-Step ('    Most frequent error: ' + $v.topError) Yellow }
        if ($sum -and $sum.PSObject.Properties['error'] -and $sum.error) { Write-Step ('    ' + $sum.error) Red }
        Save-HeadlessReport $id
        if ($rc -gt $code) { $code = $rc }
    }
    return $code
}

function Invoke-HeadlessCapture {
    $parts = @($AnalyseCapture -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    if ($parts.Count -ne 2) { throw '-AnalyseCapture takes "<start>,<end>" in UTC, for example "2026-12-01T13:45:00Z,2026-12-01T14:15:00Z".' }
    $styles = [System.Globalization.DateTimeStyles]::AdjustToUniversal -bor [System.Globalization.DateTimeStyles]::AssumeUniversal
    $from = [DateTime]::Parse($parts[0], [System.Globalization.CultureInfo]::InvariantCulture, $styles)
    $to = [DateTime]::Parse($parts[1], [System.Globalization.CultureInfo]::InvariantCulture, $styles)
    $s = Get-Settings
    $acct = [string](Get-SettingValue $s 'account')
    $ws = [string](Get-SettingValue $s 'workspaceCustomerId')
    if (-not $acct -or -not $ws) { throw 'Settings has no storage account or Log Analytics workspace: run the Azure monitoring set-up in the browser once.' }
    $sub = Get-SubscriptionSetting
    $rg = [string](Get-SettingValue $s 'resourceGroup')
    $rid = if ($sub -and $rg) { "/subscriptions/$sub/resourceGroups/$rg/providers/Microsoft.Storage/storageAccounts/$acct" } else { '' }
    $planX = Get-PlanExtras
    $filter = Get-SettingValue $s 'capFilter'
    $app = [string](Get-SettingValue $s 'appName')
    $body = @{
        name = ('Unattended analysis ' + $from.ToString('yyyy-MM-dd HH:mm') + ' to ' + $to.ToString('HH:mm') + ' UTC'); testCase = 'MIX'
        subTests = @('UPLOAD', 'DOWNLOAD', 'CONCUR', 'IOPS', 'LAT', 'META', 'DEL'); accountName = $acct; resourceId = $rid; workspaceId = $ws
        filter = $(if ($filter) { $filter } else { @{} }); customer = [string](Get-SettingValue $s 'customer'); application = $app; plan = $planX
        fromUtc = $from.ToString('o'); toUtc = $to.ToString('o'); operator = [string](Get-SettingValue $s 'operator'); notes = 'Created unattended with -AnalyseCapture.'
    }
    $cap = Invoke-Engine 'POST' '/api/capture/create' (ConvertTo-EngineJson $body) @{ envJson = (Get-RunEnvironmentJson -BlobHost $null) }
    $id = [string]$cap.runId
    Write-Step "Capture of $acct saved: $id ($($from.ToString('u')) to $($to.ToString('u')))" Cyan
    $la = Get-AzToken 'https://api.loganalytics.io'
    if (-not $la) { throw "No Microsoft Entra ID sign-in for Log Analytics: sign in with 'az login' (or Connect-AzAccount) as this user." }
    $j = Invoke-Engine 'POST' "/api/runs/$id/azure-activity" (ConvertTo-EngineJson @{ workspaceId = $ws }) @{ laToken = $la.Token }
    $res = Wait-EngineJob ([string]$j.jobId) 1200
    Write-Step ("Request logs analysed: {0} request(s) of the application{1}" -f $res.requests, $(if ($res.settled) { '' } else { ' (logs may still be arriving: the window ended less than 20 minutes ago)' })) $(if ($res.requests) { 'Green' } else { 'Yellow' })
    try { $j2 = Invoke-Engine 'POST' "/api/runs/$id/azure-logs" (ConvertTo-EngineJson @{ workspaceId = $ws }) @{ laToken = $la.Token }; $null = Wait-EngineJob ([string]$j2.jobId) 1200 } catch { Write-Step "  The request rows were not attached: $($_.Exception.Message)" Yellow }
    if ($rid) {
        $arm = Get-AzToken 'https://management.azure.com/'
        if ($arm) { try { $j3 = Invoke-Engine 'POST' "/api/runs/$id/azure-metrics" (ConvertTo-EngineJson @{ resourceId = $rid }) @{ armToken = $arm.Token }; $null = Wait-EngineJob ([string]$j3.jobId) } catch { Write-Step "  Azure Monitor metrics were not attached: $($_.Exception.Message)" Yellow } }
    }
    Save-HeadlessReport $id
    if ($res.tableMissing) { Write-Step 'The workspace has no StorageBlobLogs table: no request logs have arrived there.' Red; return 2 }
    return $(if ([long]$res.requests -gt 0) { 0 } else { 1 })
}

function Invoke-Headless {
    $what = if ($RunPlan) { "RunPlan '$RunPlan', $Repeat run(s) every $IntervalMinutes min, evidence wait $WaitForEvidence min" + $(if ($ReportFolder) { ', report folder set' } else { '' }) } else { "AnalyseCapture $AnalyseCapture" }
    $engine.Audit('headless.start', '', "Unattended: $what" + $(if ($env:PERFLAB_SAS) { ' (SAS token from PERFLAB_SAS)' } else { '' }))
    try {
        if ($RunPlan -and $AnalyseCapture) { throw 'Use -RunPlan or -AnalyseCapture, not both.' }
        if ($RunPlan) { $code = Invoke-HeadlessPlan } else { $code = Invoke-HeadlessCapture }
    }
    catch {
        Write-Step ('ERROR: ' + $_.Exception.Message) Red
        $code = 2
    }
    finally {
        try { $null = $engine.Dispatch('POST', '/api/run/cancel', '', '', $null) } catch { }
    }
    Write-Host ''
    $why = if ($RunPlan) { @('every run completed and met its targets', 'a target was missed, or a transfer or request failed', 'a run could not start or did not complete') }
    else { @('the window was analysed', 'no request of the application in the window', 'the analysis could not run') }
    Write-Step ("Finished with exit code $code (" + $why[[Math]::Min(2, $code)] + ').') $(if ($code -eq 0) { 'Green' } elseif ($code -eq 1) { 'Yellow' } else { 'Red' })
    $engine.Audit('headless.end', '', "Unattended run finished with exit code $code (" + $why[[Math]::Min(2, $code)] + ')')
    return $code
}

# ---------------------------------------------------------------- main
$Headless = [bool]($RunPlan -or $AnalyseCapture)
Show-Banner
Show-Disclaimer
# A scheduled task cannot answer the prompt, and would wait for it forever.
if ($Headless -and -not $AcceptDisclaimer) {
    Write-Host '  Unattended runs (-RunPlan, -AnalyseCapture) need -AcceptDisclaimer: read the notice above, then add it to the command.' -ForegroundColor Yellow
    exit 2
}
if (-not (Confirm-Disclaimer)) {
    Write-Host ''
    Write-Host '  You answered No: nothing was run and nothing was changed.' -ForegroundColor Yellow
    exit $(if ($Headless) { 2 } else { 0 })
}
Write-Host ''
Set-SessionExecutionPolicy
if (-not $SkipPrerequisites) { Test-Prerequisites }
Write-Host "  PowerShell $($PSVersionTable.PSEdition) $($PSVersionTable.PSVersion)   data: $DataPath"
New-Item -ItemType Directory -Force -Path $DataPath | Out-Null
Import-PerfLabEngine
$engine = New-Object BlobPerfLab.Engine($DataPath, $WebRoot)
$null = Get-StaticEnvironment
if ($Headless) {
    Write-Host ''
    Write-Banner '  Unattended run: no web server, no browser.' Green
    exit (Invoke-Headless)
}

$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$tokenBytes = New-Object byte[] 32
$rng.GetBytes($tokenBytes)
$SessionToken = ([BitConverter]::ToString($tokenBytes) -replace '-', '').ToLowerInvariant()
$StartedUtc = [DateTime]::UtcNow.ToString('o')
$script:StopRequested = $false

$listener = $null
$script:BoundPort = 0
for ($p = $Port; $p -lt $Port + 20; $p++) {
    $candidate = New-Object System.Net.HttpListener
    $candidate.Prefixes.Add("http://localhost:$p/")
    try { $candidate.Start(); $listener = $candidate; $script:BoundPort = $p; break }
    catch { try { $candidate.Close() } catch { } }
}
if (-not $listener) { throw "Could not listen on any port between $Port and $($Port + 19)." }
$AllowedHosts = @("localhost:$($script:BoundPort)", "127.0.0.1:$($script:BoundPort)")
$url = "http://localhost:$($script:BoundPort)/"

Write-Host ''
Write-Banner "  Ready: $url" Green
$engine.Audit('tool.start', '', "Web server on port $($script:BoundPort), PowerShell $($PSVersionTable.PSEdition) $($PSVersionTable.PSVersion)")
Write-Host '  Only this machine can reach the UI. Press Ctrl+C here (or use Settings > Stop server) to stop.'
Write-Host ''
if (-not $NoBrowser) { try { Start-Process $url | Out-Null } catch { Write-Warning "Open $url in a browser." } }

$lastTokenCheck = [DateTime]::UtcNow
try {
    while ($listener.IsListening -and -not $script:StopRequested) {
        $pending = $listener.GetContextAsync()
        while (-not $pending.AsyncWaitHandle.WaitOne(250)) {
            if ($script:StopRequested) { break }
            if (([DateTime]::UtcNow - $lastTokenCheck).TotalSeconds -ge 60) {
                $lastTokenCheck = [DateTime]::UtcNow
                if ($engine.NeedsStorageToken()) {
                    $tok = Get-AzToken 'https://storage.azure.com/' -Force
                    if ($tok) { $engine.UpdateStorageToken($tok.Token, $tok.ExpiresUtc) }
                }
            }
        }
        if ($script:StopRequested -and -not $pending.IsCompleted) { break }
        $context = $pending.GetAwaiter().GetResult()
        try { Invoke-Route $context }
        catch {
            $msg = $_.Exception.Message
            Write-Warning "Request $($context.Request.HttpMethod) $($context.Request.Url.AbsolutePath) failed: $msg"
            try { Send-ApiError $context 500 $msg } catch { }
        }
    }
}
finally {
    Write-Host ''
    Write-Host "  Stopping $ProductName..."
    try { $null = $engine.Dispatch('POST', '/api/run/cancel', '', '', $null) } catch { }
    try { $listener.Stop(); $listener.Close() } catch { }
    $engine.Audit('tool.stop', '', 'Web server stopped')
    Write-Host '  Stopped.'
}
