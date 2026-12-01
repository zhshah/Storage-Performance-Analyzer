/* Azure Storage Performance Analyzer - generator for Azure CLI / Az PowerShell / KQL commands.
   Shared by the Azure set-up page and by reports (per-run evidence collection). */
(function (global) {
  'use strict';
  const BT = String.fromCharCode(96); // PowerShell escape character (backtick)

  function v(x, ph) { return x && String(x).trim() ? String(x).trim() : ph; }

  function params(p) {
    p = p || {};
    return {
      tenant: v(p.tenantId, '<tenant-id>'),
      sub: v(p.subscriptionId, '<subscription-id>'),
      rg: v(p.resourceGroup, '<resource-group>'),
      sa: v(p.account, '<storage-account>'),
      loc: v(p.location, '<region>'),
      container: v(p.container, '<container>'),
      law: v(p.workspace, 'law-blob-perf'),
      lawRg: v(p.workspaceResourceGroup || p.resourceGroup, '<resource-group>'),
      diag: v(p.diagName, 'blob-perf-diagnostics'),
      wsId: v(p.workspaceCustomerId, '<workspace-guid>'),
      principal: v(p.principal, '<user-or-group-object-id>'),
      runId: p.runId || '',
      from: p.from || '<start-utc e.g. 2026-12-01T10:29:00Z>',
      to: p.to || '<end-utc e.g. 2026-12-01T10:41:00Z>',
      hasTenant: !!(p.tenantId && String(p.tenantId).trim())
    };
  }

  const kqlCols = 'TimeGenerated, OperationName, StatusCode, StatusText, DurationMs, ServerLatencyMs, RequestHeaderSize, RequestBodySize, ResponseHeaderSize, ResponseBodySize, ClientRequestId, CorrelationId, CallerIpAddress, AuthenticationType, TlsVersion, Protocol, UserAgentHeader, ObjectKey, MetricResponseType';

  function kqlRun(P, oneLine) {
    const lines = [
      'StorageBlobLogs',
      "| where TimeGenerated between (datetime(" + P.from + ") .. datetime(" + P.to + "))",
      "| where AccountName =~ '" + P.sa + "'",
      P.runId ? "| where ClientRequestId startswith 'plab-" + P.runId + "'" : null,
      '| project ' + kqlCols,
      '| order by TimeGenerated asc',
      '| take 30000'
    ].filter(Boolean);
    return oneLine ? lines.join(' ') : lines.join('\n');
  }

  const PLCMD = {};

  PLCMD.shells = [
    { id: 'cli-ps', label: 'Azure CLI (PowerShell)' },
    { id: 'cli-bash', label: 'Azure CLI (Bash / Cloud Shell)' },
    { id: 'azps', label: 'Az PowerShell' }
  ];

  PLCMD.setup = function (input) {
    const P = params(input);
    const tenantArg = P.hasTenant ? ' --tenant ' + P.tenant : '';
    const sections = [];

    sections.push({
      id: 'signin', title: 'Sign in and select the subscription',
      why: 'Run the blocks in order in one session; later blocks reuse these variables.',
      code: {
        'cli-ps': [
          'az login' + tenantArg,
          'az account set --subscription "' + P.sub + '"',
          '',
          '$rg     = "' + P.rg + '"',
          '$sa     = "' + P.sa + '"',
          '$loc    = "' + P.loc + '"',
          '$law    = "' + P.law + '"',
          '$lawRg  = "' + P.lawRg + '"',
          '$saId   = az storage account show -g $rg -n $sa --query id -o tsv',
          '$blobId = "$saId/blobServices/default"'
        ].join('\n'),
        'cli-bash': [
          'az login' + tenantArg,
          'az account set --subscription "' + P.sub + '"',
          '',
          'RG="' + P.rg + '"; SA="' + P.sa + '"; LOC="' + P.loc + '"; LAW="' + P.law + '"; LAW_RG="' + P.lawRg + '"',
          'SA_ID=$(az storage account show -g "$RG" -n "$SA" --query id -o tsv)',
          'BLOB_ID="$SA_ID/blobServices/default"'
        ].join('\n'),
        'azps': [
          'Connect-AzAccount' + (P.hasTenant ? ' -Tenant "' + P.tenant + '"' : ''),
          'Set-AzContext -Subscription "' + P.sub + '"',
          '',
          '$rg = "' + P.rg + '"; $sa = "' + P.sa + '"; $loc = "' + P.loc + '"; $law = "' + P.law + '"; $lawRg = "' + P.lawRg + '"',
          '$acct   = Get-AzStorageAccount -ResourceGroupName $rg -Name $sa',
          '$blobId = "$($acct.Id)/blobServices/default"'
        ].join('\n')
      }
    });

    sections.push({
      id: 'confirm', title: 'Confirm the account is Premium block blob and note its network settings',
      why: 'Expect kind BlockBlobStorage and SKU Premium_LRS or Premium_ZRS. The region and public/private access explain the latency a client will see.',
      code: {
        'cli-ps': 'az storage account show -g $rg -n $sa --query "{name:name, kind:kind, sku:sku.name, location:location, minTls:minimumTlsVersion, publicNetwork:publicNetworkAccess, defaultAction:networkRuleSet.defaultAction, sharedKey:allowSharedKeyAccess, blobEndpoint:primaryEndpoints.blob}" -o json\naz network private-endpoint-connection list --id $saId --query "[].{name:name, status:properties.privateLinkServiceConnectionState.status}" -o table',
        'cli-bash': 'az storage account show -g "$RG" -n "$SA" --query "{name:name, kind:kind, sku:sku.name, location:location, minTls:minimumTlsVersion, publicNetwork:publicNetworkAccess, defaultAction:networkRuleSet.defaultAction, sharedKey:allowSharedKeyAccess, blobEndpoint:primaryEndpoints.blob}" -o json\naz network private-endpoint-connection list --id "$SA_ID" --query "[].{name:name, status:properties.privateLinkServiceConnectionState.status}" -o table',
        'azps': '$acct | Select-Object StorageAccountName, Kind, @{n="Sku";e={$_.Sku.Name}}, PrimaryLocation, MinimumTlsVersion, PublicNetworkAccess, AllowSharedKeyAccess, @{n="DefaultAction";e={$_.NetworkRuleSet.DefaultAction}}, @{n="BlobEndpoint";e={$_.PrimaryEndpoints.Blob}}\n$acct.PrivateEndpointConnections | Select-Object Name, @{n="Status";e={$_.PrivateLinkServiceConnectionState.Status}}'
      }
    });

    sections.push({
      id: 'workspace', title: 'Create (or reuse) a Log Analytics workspace',
      why: 'Resource logs (one record per request with server latency) are sent here. Keep it in the same region as the account. Skip if a workspace already exists and set $law / $lawRg to it.',
      code: {
        'cli-ps': 'az monitor log-analytics workspace create -g $lawRg -n $law -l $loc --retention-time 30\n$lawId         = az monitor log-analytics workspace show -g $lawRg -n $law --query id -o tsv\n$lawCustomerId = az monitor log-analytics workspace show -g $lawRg -n $law --query customerId -o tsv\n"Workspace ID (paste into the tool): $lawCustomerId"',
        'cli-bash': 'az monitor log-analytics workspace create -g "$LAW_RG" -n "$LAW" -l "$LOC" --retention-time 30\nLAW_ID=$(az monitor log-analytics workspace show -g "$LAW_RG" -n "$LAW" --query id -o tsv)\nLAW_CUSTOMER_ID=$(az monitor log-analytics workspace show -g "$LAW_RG" -n "$LAW" --query customerId -o tsv)\necho "Workspace ID (paste into the tool): $LAW_CUSTOMER_ID"',
        'azps': '$ws = Get-AzOperationalInsightsWorkspace -ResourceGroupName $lawRg -Name $law -ErrorAction SilentlyContinue\nif (-not $ws) { $ws = New-AzOperationalInsightsWorkspace -ResourceGroupName $lawRg -Name $law -Location $loc -Sku PerGB2018 -RetentionInDays 30 }\n"Workspace ID (paste into the tool): $($ws.CustomerId)"'
      }
    });

    sections.push({
      id: 'diag', title: 'Enable diagnostic logging on the blob service',
      why: 'Sends StorageRead, StorageWrite and StorageDelete logs plus Transaction metrics to the workspace. Platform metrics (Ingress, Egress, Transactions, latency) are collected by Azure Monitor automatically at 1-minute grain without this step; the diagnostic setting adds per-request evidence.',
      code: {
        'cli-ps': '$lawId = az monitor log-analytics workspace show -g $lawRg -n $law --query id -o tsv\naz monitor diagnostic-settings create --name "' + P.diag + '" --resource $blobId --workspace $lawId --logs "[{category:StorageRead,enabled:true},{category:StorageWrite,enabled:true},{category:StorageDelete,enabled:true}]" --metrics "[{category:Transaction,enabled:true}]"',
        'cli-bash': 'LAW_ID=$(az monitor log-analytics workspace show -g "$LAW_RG" -n "$LAW" --query id -o tsv)\naz monitor diagnostic-settings create --name "' + P.diag + '" --resource "$BLOB_ID" --workspace "$LAW_ID" --logs "[{category:StorageRead,enabled:true},{category:StorageWrite,enabled:true},{category:StorageDelete,enabled:true}]" --metrics "[{category:Transaction,enabled:true}]"',
        'azps': '$ws     = Get-AzOperationalInsightsWorkspace -ResourceGroupName $lawRg -Name $law\n$logs   = "StorageRead", "StorageWrite", "StorageDelete" | ForEach-Object { New-AzDiagnosticSettingLogSettingsObject -Category $_ -Enabled $true }\n$metric = New-AzDiagnosticSettingMetricSettingsObject -Category Transaction -Enabled $true\nNew-AzDiagnosticSetting -Name "' + P.diag + '" -ResourceId $blobId -WorkspaceId $ws.ResourceId -Log $logs -Metric $metric'
      }
    });

    sections.push({
      id: 'verify', title: 'Verify logging and metrics',
      why: 'The setting should list the three log categories and Transaction. Resource logs start to arrive in the workspace within a few minutes of the first request.',
      code: {
        'cli-ps': 'az monitor diagnostic-settings list --resource $blobId --query "[].{name:name, workspace:workspaceId, logs:logs[?enabled].category, metrics:metrics[?enabled].category}" -o json\naz monitor metrics list-definitions --resource $blobId --query "[].name.value" -o tsv',
        'cli-bash': 'az monitor diagnostic-settings list --resource "$BLOB_ID" --query "[].{name:name, workspace:workspaceId, logs:logs[?enabled].category, metrics:metrics[?enabled].category}" -o json\naz monitor metrics list-definitions --resource "$BLOB_ID" --query "[].name.value" -o tsv',
        'azps': 'Get-AzDiagnosticSetting -ResourceId $blobId | Select-Object Name, WorkspaceId, @{n="Logs";e={($_.Log | Where-Object Enabled).Category -join ", "}}, @{n="Metrics";e={($_.Metric | Where-Object Enabled).Category -join ", "}}\nGet-AzMetricDefinition -ResourceId $blobId | Select-Object @{n="Metric";e={$_.Name.Value}}, Unit'
      }
    });

    sections.push({
      id: 'access', title: 'Give the people who run the tool read-only access',
      why: 'App-driven tests only need option D (read the metrics and the request logs). The tool-driven tests also need read access to the container, with one of options A to C: Microsoft Entra ID with Storage Blob Data Reader (no secrets) or a short-lived read-only user-delegation SAS is preferred; the account key works everywhere but gives full access to the account (the tool still only reads with it). Never send keys by e-mail or chat.',
      code: {
        'cli-ps': '# Option A - Microsoft Entra ID: read-only data role scoped to the test container only\naz role assignment create --assignee "' + P.principal + '" --role "Storage Blob Data Reader" --scope "$saId/blobServices/default/containers/' + P.container + '"\n\n# Option B - read-only user-delegation SAS (read and list, signed with Entra ID, max 7 days, HTTPS only)\n$expiry = (Get-Date).ToUniversalTime().AddDays(2).ToString("yyyy-MM-ddTHH:mmZ")\naz storage container generate-sas --account-name $sa --name "' + P.container + '" --permissions rl --expiry $expiry --https-only --as-user --auth-mode login -o tsv\n\n# Option C - account key (Shared Key); paste into the tool, it is kept in memory only\naz storage account keys list -g $rg -n $sa --query "[0].value" -o tsv\n\n# Option D - app-driven tests and Azure evidence: read the metrics and the request logs (no data access)\n$lawId = az monitor log-analytics workspace show -g $lawRg -n $law --query id -o tsv\naz role assignment create --assignee "' + P.principal + '" --role "Monitoring Reader" --scope $saId\naz role assignment create --assignee "' + P.principal + '" --role "Log Analytics Reader" --scope $lawId',
        'cli-bash': '# Option A - Microsoft Entra ID: read-only data role scoped to the test container only\naz role assignment create --assignee "' + P.principal + '" --role "Storage Blob Data Reader" --scope "$SA_ID/blobServices/default/containers/' + P.container + '"\n\n# Option B - read-only user-delegation SAS (read and list, signed with Entra ID, max 7 days, HTTPS only)\nEXPIRY=$(date -u -d "+2 days" +%Y-%m-%dT%H:%MZ)\naz storage container generate-sas --account-name "$SA" --name "' + P.container + '" --permissions rl --expiry "$EXPIRY" --https-only --as-user --auth-mode login -o tsv\n\n# Option C - account key (Shared Key); paste into the tool, it is kept in memory only\naz storage account keys list -g "$RG" -n "$SA" --query "[0].value" -o tsv\n\n# Option D - app-driven tests and Azure evidence: read the metrics and the request logs (no data access)\nLAW_ID=$(az monitor log-analytics workspace show -g "$LAW_RG" -n "$LAW" --query id -o tsv)\naz role assignment create --assignee "' + P.principal + '" --role "Monitoring Reader" --scope "$SA_ID"\naz role assignment create --assignee "' + P.principal + '" --role "Log Analytics Reader" --scope "$LAW_ID"',
        'azps': '# Option A - Microsoft Entra ID: read-only data role scoped to the test container only\nNew-AzRoleAssignment -ObjectId "' + P.principal + '" -RoleDefinitionName "Storage Blob Data Reader" -Scope "$($acct.Id)/blobServices/default/containers/' + P.container + '"\n\n# Option B - read-only user-delegation SAS (read and list, signed with Entra ID, max 7 days, HTTPS only)\n$ctx = New-AzStorageContext -StorageAccountName $sa -UseConnectedAccount\nNew-AzStorageContainerSASToken -Name "' + P.container + '" -Permission rl -ExpiryTime (Get-Date).AddDays(2) -Protocol HttpsOnly -Context $ctx\n\n# Option C - account key (Shared Key); paste into the tool, it is kept in memory only\n(Get-AzStorageAccountKey -ResourceGroupName $rg -Name $sa)[0].Value\n\n# Option D - app-driven tests and Azure evidence: read the metrics and the request logs (no data access)\n$ws = Get-AzOperationalInsightsWorkspace -ResourceGroupName $lawRg -Name $law\nNew-AzRoleAssignment -ObjectId "' + P.principal + '" -RoleDefinitionName "Monitoring Reader" -Scope $acct.Id\nNew-AzRoleAssignment -ObjectId "' + P.principal + '" -RoleDefinitionName "Log Analytics Reader" -Scope $ws.ResourceId'
      }
    });

    sections.push({
      id: 'network', title: 'Check the network path from the on-premises servers',
      why: 'Run on the on-premises server. A private IP means a private endpoint over ExpressRoute or VPN; a public IP means the public endpoint. The tool records the same evidence automatically before every run.',
      code: {
        'cli-ps': 'Resolve-DnsName ' + P.sa + '.blob.core.windows.net\nTest-NetConnection ' + P.sa + '.blob.core.windows.net -Port 443\nnetsh winhttp show proxy',
        'cli-bash': 'nslookup ' + P.sa + '.blob.core.windows.net\ncurl -o /dev/null -s -w "connect %{time_connect}s  tls %{time_appconnect}s  total %{time_total}s\\n" https://' + P.sa + '.blob.core.windows.net/',
        'azps': 'Resolve-DnsName ' + P.sa + '.blob.core.windows.net\nTest-NetConnection ' + P.sa + '.blob.core.windows.net -Port 443\nnetsh winhttp show proxy'
      }
    });

    sections.push({
      id: 'export', title: 'Export Azure Monitor metrics for a test window (1-minute grain)',
      why: 'Each run report pre-fills these with its exact UTC window and file names. Metrics usually appear 1-3 minutes after the traffic; import the JSON files into the run (Results > run > Import Azure JSON).',
      code: PLCMD.metricsExport(input)
    });

    sections.push({
      id: 'kql', title: 'Log Analytics queries (Logs blade or CLI)',
      why: 'StorageBlobLogs.ServerLatencyMs is the time Azure Storage spent; DurationMs is end-to-end at the storage front end. Their difference, and the gap to the client-measured time, separates storage from network.',
      code: { kql: PLCMD.kqlLibrary(input) }
    });

    sections.push({
      id: 'cleanup', title: 'After the evaluation: remove the diagnostic setting',
      why: 'If the diagnostic setting was created only for the evaluation, remove it to stop log ingestion charges. The tool wrote nothing to the storage account, so there is no test data to delete.',
      code: {
        'cli-ps': 'az monitor diagnostic-settings delete --name "' + P.diag + '" --resource $blobId\n# optional: az monitor log-analytics workspace delete -g $lawRg -n $law --yes',
        'cli-bash': 'az monitor diagnostic-settings delete --name "' + P.diag + '" --resource "$BLOB_ID"\n# optional: az monitor log-analytics workspace delete -g "$LAW_RG" -n "$LAW" --yes',
        'azps': 'Remove-AzDiagnosticSetting -Name "' + P.diag + '" -ResourceId $blobId\n# optional: Remove-AzOperationalInsightsWorkspace -ResourceGroupName $lawRg -Name $law -Force'
      }
    });
    return sections;
  };

  PLCMD.metricsExport = function (input) {
    const P = params(input);
    const blobId = input && input.blobId ? String(input.blobId).trim() : '';
    const tag = P.runId ? P.runId : 'test';
    const files = {
      io: tag + '-ingress-egress.json', tx: tag + '-transactions.json', lat: tag + '-latency.json',
      tot: tag + '-totals.json', lt: tag + '-latency-totals.json'
    };
    const cli = function (ps) {
      const res = ps ? '$blobId' : '"$BLOB_ID"';
      const f = ps ? '$from' : '"$FROM"', t = ps ? '$to' : '"$TO"';
      const out = function (name) { return ps ? ' | Out-File -Encoding utf8 "' + name + '"' : ' > "' + name + '"'; };
      return [
        blobId ? (ps ? '$blobId = "' + blobId + '"' : 'BLOB_ID="' + blobId + '"') : null,
        ps ? '$from = "' + P.from + '"; $to = "' + P.to + '"' : 'FROM="' + P.from + '"; TO="' + P.to + '"',
        'az monitor metrics list --resource ' + res + ' --metrics Ingress Egress --aggregation Total --interval PT1M --start-time ' + f + ' --end-time ' + t + ' --dimension ApiName --top 100 -o json' + out(files.io),
        'az monitor metrics list --resource ' + res + ' --metrics Transactions --aggregation Total --interval PT1M --start-time ' + f + ' --end-time ' + t + ' --dimension ApiName ResponseType --top 200 -o json' + out(files.tx),
        'az monitor metrics list --resource ' + res + ' --metrics SuccessServerLatency SuccessE2ELatency --aggregation Average Maximum Minimum --interval PT1M --start-time ' + f + ' --end-time ' + t + ' --dimension ApiName --top 100 -o json' + out(files.lat),
        'az monitor metrics list --resource ' + res + ' --metrics Ingress Egress Transactions --aggregation Total --interval PT1M --start-time ' + f + ' --end-time ' + t + ' -o json' + out(files.tot),
        'az monitor metrics list --resource ' + res + ' --metrics SuccessServerLatency SuccessE2ELatency Availability --aggregation Average Maximum Minimum --interval PT1M --start-time ' + f + ' --end-time ' + t + ' -o json' + out(files.lt)
      ].filter(function (x) { return x !== null; }).join('\n');
    };
    const q = function (metrics, aggs, filter, top) {
      return '"$blobId/providers/Microsoft.Insights/metrics?api-version=2023-10-01&timespan=$from/$to&interval=PT1M&metricnames=' + metrics + '&aggregation=' + aggs +
        (filter ? '&' + BT + '$filter=$(' + '[uri]::EscapeDataString("' + filter + '"))' : '') + '&top=' + top + '"';
    };
    const azps = [
      blobId ? '$blobId = "' + blobId + '"' : null,
      '$from = "' + P.from + '"; $to = "' + P.to + '"',
      '(Invoke-AzRestMethod -Method GET -Path ' + q('Ingress,Egress', 'Total', "ApiName eq '*'", 100) + ').Content | Out-File -Encoding utf8 "' + files.io + '"',
      '(Invoke-AzRestMethod -Method GET -Path ' + q('Transactions', 'Total', "ApiName eq '*' and ResponseType eq '*'", 200) + ').Content | Out-File -Encoding utf8 "' + files.tx + '"',
      '(Invoke-AzRestMethod -Method GET -Path ' + q('SuccessServerLatency,SuccessE2ELatency', 'Average,Maximum,Minimum', "ApiName eq '*'", 100) + ').Content | Out-File -Encoding utf8 "' + files.lat + '"',
      '(Invoke-AzRestMethod -Method GET -Path ' + q('Ingress,Egress,Transactions', 'Total', null, 10) + ').Content | Out-File -Encoding utf8 "' + files.tot + '"',
      '(Invoke-AzRestMethod -Method GET -Path ' + q('SuccessServerLatency,SuccessE2ELatency,Availability', 'Average,Maximum,Minimum', null, 10) + ').Content | Out-File -Encoding utf8 "' + files.lt + '"'
    ].filter(function (x) { return x !== null; }).join('\n');
    return { 'cli-ps': cli(true), 'cli-bash': cli(false), 'azps': azps };
  };

  PLCMD.logsExport = function (input) {
    const P = params(input);
    const tag = P.runId ? P.runId : 'test';
    const file = tag + '-storagebloblogs.json';
    const one = kqlRun(P, true);
    return {
      'cli-ps': '# needs the log-analytics extension: az extension add --name log-analytics\n$kql = "' + one + '"\naz monitor log-analytics query -w "' + P.wsId + '" --analytics-query $kql -o json | Out-File -Encoding utf8 "' + file + '"',
      'cli-bash': "# needs the log-analytics extension: az extension add --name log-analytics\nKQL=\"" + one + "\"\naz monitor log-analytics query -w \"" + P.wsId + "\" --analytics-query \"$KQL\" -o json > \"" + file + "\"",
      'azps': '$kql = "' + one + '"\n$body = @{ query = $kql } | ConvertTo-Json\n(Invoke-AzRestMethod -Method POST -Uri "https://api.loganalytics.azure.com/v1/workspaces/' + P.wsId + '/query" -ResourceId "https://api.loganalytics.io" -Payload $body).Content | Out-File -Encoding utf8 "' + file + '"',
      'kql': kqlRun(P, false)
    };
  };

  PLCMD.kqlLibrary = function (input) {
    const P = params(input);
    const range = '| where TimeGenerated between (datetime(' + P.from + ') .. datetime(' + P.to + '))\n| where AccountName =~ \'' + P.sa + '\'';
    return [
      '// 1. Requests issued by one run of this tool (join to the run ledger on ClientRequestId)',
      kqlRun(P, false),
      '',
      '// 2. Per-minute throughput and latency by operation (all callers, e.g. application servers)',
      'StorageBlobLogs',
      range,
      '| summarize Requests = count(), Failed = countif(toint(StatusCode) >= 400),',
      '    IngressMiB = sum(RequestBodySize) / 1048576.0, EgressMiB = sum(ResponseBodySize) / 1048576.0,',
      '    ServerP50 = percentile(ServerLatencyMs, 50), ServerP95 = percentile(ServerLatencyMs, 95),',
      '    E2EP50 = percentile(DurationMs, 50), E2EP95 = percentile(DurationMs, 95)',
      '    by bin(TimeGenerated, 1m), OperationName',
      '| extend IngressMiBps = round(IngressMiB / 60, 3), EgressMiBps = round(EgressMiB / 60, 3)',
      '| order by TimeGenerated asc',
      '',
      '// 3. Failed or throttled requests (ResponseType as used by Azure Monitor metrics)',
      'StorageBlobLogs',
      range,
      '| where MetricResponseType != "Success"',
      '| summarize Requests = count() by OperationName, StatusCode, StatusText, MetricResponseType',
      '| order by Requests desc',
      '',
      '// 4. Who is calling: application servers vs this tool (source IP, user agent, authentication)',
      'StorageBlobLogs',
      range,
      '| extend ClientIp = tostring(split(CallerIpAddress, ":")[0])',
      '| summarize Requests = count(), MiB = round((sum(RequestBodySize) + sum(ResponseBodySize)) / 1048576.0, 2) by ClientIp, UserAgentHeader, AuthenticationType',
      '| order by Requests desc'
    ].join('\n');
  };

  // UTC hour folders of $logs that can hold entries for a window: blob/YYYY/MM/DD/hh
  function logHours(from, to) {
    const a = Date.parse(from), b = Date.parse(to);
    if (isNaN(a) || isNaN(b)) return ['blob/<yyyy>/<mm>/<dd>/<hh>'];
    const out = [];
    for (let t = Math.floor(a / 3600000) * 3600000; t <= b && out.length < 6; t += 3600000) {
      const d = new Date(t);
      out.push('blob/' + d.getUTCFullYear() + '/' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '/' + ('0' + d.getUTCDate()).slice(-2) + '/' + ('0' + d.getUTCHours()).slice(-2));
    }
    return out;
  }

  // Storage Analytics (classic) logging with the account key: show, turn on, download $logs, find a run's requests.
  PLCMD.classicLogs = function (input) {
    const P = params(input);
    const hours = logHours(input && input.from, input && input.to);
    const find = P.runId ? 'plab-' + P.runId : 'plab-';
    const keyPh = '<key1 or key2 of ' + P.sa + '>';
    return {
      'cli-ps': [
        '$sa = "' + P.sa + '"; $key = "' + keyPh + '"',
        '# current setting',
        'az storage logging show --services b --account-name $sa --account-key $key',
        '# turn on (your Azure team, before the test; this tool never runs it): read, write and delete requests, format 2.0, kept for 7 days',
        'az storage logging update --services b --log rwd --retention 7 --version 2.0 --account-name $sa --account-key $key',
        '# download the log blobs for the hour(s) of the transfer (UTC) and find its requests'
      ].concat(hours.map(function (hh) { return "az storage blob download-batch --source '$logs' --pattern '" + hh + "*' --destination .\\classic-logs --account-name $sa --account-key $key"; }))
        .concat(['Get-ChildItem .\\classic-logs -Recurse -Filter *.log | Select-String "' + find + '"']).join('\n'),
      'cli-bash': [
        'SA="' + P.sa + '"; KEY="' + keyPh + '"',
        '# current setting',
        'az storage logging show --services b --account-name "$SA" --account-key "$KEY"',
        '# turn on (your Azure team, before the test; this tool never runs it): read, write and delete requests, format 2.0, kept for 7 days',
        'az storage logging update --services b --log rwd --retention 7 --version 2.0 --account-name "$SA" --account-key "$KEY"',
        '# download the log blobs for the hour(s) of the transfer (UTC) and find its requests'
      ].concat(hours.map(function (hh) { return "az storage blob download-batch --source '$logs' --pattern '" + hh + "*' --destination ./classic-logs --account-name \"$SA\" --account-key \"$KEY\""; }))
        .concat(['grep -r "' + find + '" ./classic-logs']).join('\n'),
      'azps': [
        '$ctx = New-AzStorageContext -StorageAccountName "' + P.sa + '" -StorageAccountKey "' + keyPh + '"',
        '# current setting',
        'Get-AzStorageServiceLoggingProperty -ServiceType Blob -Context $ctx',
        '# turn on (your Azure team, before the test; this tool never runs it): read, write and delete requests, format 2.0, kept for 7 days',
        'Set-AzStorageServiceLoggingProperty -ServiceType Blob -LoggingOperations Read,Write,Delete -RetentionDays 7 -Version 2.0 -Context $ctx',
        '# download the log blobs for the hour(s) of the transfer (UTC) and find its requests'
      ].concat(hours.map(function (hh) { return "Get-AzStorageBlob -Container '$logs' -Prefix '" + hh + "' -Context $ctx | Get-AzStorageBlobContent -Destination .\\classic-logs -Context $ctx -Force"; }))
        .concat(['Get-ChildItem .\\classic-logs -Recurse -Filter *.log | Select-String "' + find + '"']).join('\n')
    };
  };

  // Where to look in the Azure portal. Steps are text only, so they can be shown in the app and in reports.
  PLCMD.portalGuide = function (input) {
    const P = params(input);
    const win = input && input.from ? P.from.replace('T', ' ').replace(/\.\d+Z$|Z$/, '') + ' to ' + P.to.replace('T', ' ').replace(/\.\d+Z$|Z$/, '') + ' UTC' : 'the UTC time of the transfer';
    return [
      { title: 'Metrics (no set-up needed, about 1-3 minutes delay)', steps: [
        'Azure portal > Storage accounts > ' + P.sa + ' > Monitoring > Metrics.',
        'Metric namespace: Blob. Add the metrics Transactions (Sum), Ingress (Sum), Egress (Sum), Success E2E Latency (Avg), Success Server Latency (Avg) and Availability (Avg).',
        'Time range: Custom, ' + win + ', time granularity 1 minute (set the time zone to UTC in the picker).',
        'Apply splitting by API name to see GetBlob (the reads of this tool) separately from other traffic on the account. Success E2E Latency minus Success Server Latency is the time spent on the network.'
      ] },
      { title: 'Insights (ready-made workbook)', steps: [
        'Storage account > Monitoring > Insights: the Overview, Failures and Performance tabs show transactions, latency by API and errors for the selected time range.'
      ] },
      { title: 'Resource logs in Log Analytics (one-time set-up, then 2-15 minutes delay)', steps: [
        'Storage account > Monitoring > Diagnostic settings > blob > Add diagnostic setting.',
        'Tick StorageRead, StorageWrite and StorageDelete (and Transaction under metrics), choose Send to Log Analytics workspace, select the workspace and save. Only requests made after this are logged.',
        'Storage account > Monitoring > Logs (or the workspace > Logs), paste the KQL query below and run it. ClientRequestId starts with plab-' + (P.runId || '<run id>') + ' for every request of this transfer.'
      ] },
      { title: 'Storage Analytics logs (classic, readable with the account key)', steps: [
        'Turn on with the button in this tool or the commands below (portal: Storage account > Monitoring (classic) > Diagnostic settings (classic), where the portal offers it for the account type).',
        'Azure writes one line per request to the $logs container of the same account, in folders blob/YYYY/MM/DD/hh00/ (UTC). Open it in Storage browser or Azure Storage Explorer. Entries can take up to an hour to appear.',
        'Each line has the request start time, operation, HTTP status, end-to-end and server latency, caller IP, user agent and the client request ID (plab-...).'
      ] }
    ];
  };

  global.PLCMD = PLCMD;
})(window);
