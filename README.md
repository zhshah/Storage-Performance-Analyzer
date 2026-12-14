<div align="center">

<img src="web/img/icons/logo.svg" width="96" alt="Azure Storage Performance Analyzer logo">

# Azure Storage Performance Analyzer

**Measure it. Prove it. Move it.**

Real performance tests between your site and Azure Blob Storage, of the on-premises storage you use today, and of your
own application's activity, proved with Azure's own records and Windows' own counters.<br>
Read-only. Nothing to install. Nothing deployed.

![Azure access: read-only](https://img.shields.io/badge/Azure%20access-read--only-2ea44f)
![Deploys: nothing](https://img.shields.io/badge/deploys-nothing-2ea44f)
![PowerShell 5.1 and 7+](https://img.shields.io/badge/PowerShell-5.1%20%7C%207%2B-5391FE)
![Platform: Windows](https://img.shields.io/badge/platform-Windows-0078D4)
![Version 1.7.1](https://img.shields.io/badge/version-1.7.1-6f42c1)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

</div>

> [!IMPORTANT]
> **Read-only by design.** This tool never uploads, changes or deletes anything, in Azure or on-premises, and it deploys
> nothing: no Azure resources, agents, extensions or services. It only **reads** the blobs and files you choose (into
> memory, then discards them) and Azure's monitoring data. Read-only roles are enough everywhere.
> The optional [application simulator](#try-an-app-driven-test-without-your-application) in `tools\` is separate: it
> stands in for your application, so it writes, only when you run it and only in a test folder of its own, which it
> deletes at the end.

> [!NOTE]
> **Not a Microsoft product.** This is a custom tool, not owned, published or supported by Microsoft. It is provided
> "as is", without warranty or support. See the [disclaimer](#disclaimer).

## Contents

- [Why this tool](#why-this-tool)
- [What it does](#what-it-does)
- [Tests it performs](#tests-it-performs)
- [On-premises storage](#on-premises-storage)
- [How it proves the numbers](#how-it-proves-the-numbers)
- [Read-only and nothing deployed](#read-only-and-nothing-deployed)
- [Quick start](#quick-start)
- [Benefits](#benefits)
- [Security and privacy](#security-and-privacy)
- [Limitations](#limitations)
- [Repository layout](#repository-layout)
- [Troubleshooting and FAQ](#troubleshooting-and-faq)
- [Author](#author)
- [Disclaimer](#disclaimer)
- [License and attributions](#license-and-attributions)

## Why this tool

Moving file shares and document stores to Azure Blob Storage raises the same questions in every project:

- **How fast will it really be** from our offices, data centres and application servers: not on paper, but on our
  own network?
- **Where does the time go?** Is a slow download caused by Azure Storage, or by the link, proxy, firewall, VPN or
  internet breakout in between?
- **How long will the migration take** for our data volume, and is our link good enough?
- **Is Azure as fast as what we have today?** Users will compare it with the file server they know.
- **How do we prove it** to management, auditors and the network team?

The usual answers leave gaps. A link speed on paper ignores latency, proxies and TLS inspection. A stopwatch on the
client can't show whether the delay was in Azure or on the way there. And most benchmark tools write test data, which
needs write permissions and change approval on production accounts.

The **Azure Storage Performance Analyzer** closes these gaps. It reads **your real documents**, from **the place your
users and servers actually are**, measures every request, and **matches each one with Azure's own metrics and request
logs**, with read-only access only.

Use it at every stage:

| When | What it answers |
| --- | --- |
| **Before a migration** | The real download rate from each site, the limiting factor, acceptance targets, and the time to move your data |
| **During a migration** | Whether a network change (ExpressRoute, VPN, proxy bypass, private endpoint) helped, with a before and after comparison |
| **After a migration** | Whether users get the agreed performance, and how Azure compares with the file share they used before |

### Example finding

From a real test: 5 documents (25.6 MiB) were read 6 times, with 4 parallel downloads, from an office in Doha to a
storage account in Qatar Central.

- **11.0 MiB/s (91.9 Mbit/s)**, 30 of 30 downloads successful, no errors and no retries.
- Azure's request logs matched **all 43 requests one to one**. **98% of the time was outside Azure Storage**: the
  office's 100 Mbit/s link set the pace, at 92% use.
- **Moving 20 TB at that rate would take about 20 days**, so the report suggested a faster link, ExpressRoute or
  Azure Data Box.

That is the kind of answer the tool is built for: a number, the reason behind it, the evidence, and the next step.

## What it does

**Measure**

- **Download test:** browse a container folder by folder, tick blobs, and watch the speed per file and in total.
- **Eight test types**, from bulk retrieval to latency, IOPS and parallelism sweeps (see [Tests it performs](#tests-it-performs)).
- **On-premises storage, measured like Azure:** a local disk, an SMB share or NAS (`\\server\share`) or an NFS mount
  runs the same read tests, reading from the storage rather than the Windows file cache, while the tool records the
  storage's Windows performance counters every second: latency per I/O, queue length, IOPS, throughput and busy time,
  as Performance Monitor shows them. Test it on its own, Azure on its own, or both: **Both: compare** runs the same test
  on each and compares them (see [On-premises storage](#on-premises-storage)).
- **App-driven tests (activity capture):** testers use your own application as usual, and the tool records what the
  storage saw in that window: on Azure from Azure's own records, on on-premises storage from the Windows counters and
  the file events of the folder, or both on one clock. Tick the sub-tests the testers do (bulk upload, bulk download,
  bulk modify, bulk rename, bulk delete, concurrent operations, many small operations, response time, listing and
  search): the report gives one result per sub-test, plus uploads and downloads, time per file, requests per second,
  requests in flight, response times and errors, filtered to the application's servers. It sends nothing to the
  storage, so an Azure capture runs on any computer with an Azure sign-in.
- **Document operations:** every upload, download or view, update (edit or modify), version, rename and delete the
  application performs is recognised in Azure's request logs and counted per document, with its time and result (see
  [Document operations](#document-operations-what-a-capture-records)).
- **Live view of an app-driven test:** while a capture runs, the page shows what Azure has recorded so far, about one
  to two minutes behind: a lane per sub-test with Start and Finish buttons, a timer and the requests Azure logged for
  it, optional planned numbers with a progress bar (for example 37 of 50 files saved), the latest requests with their
  blob, size, time and result, the failed ones, who made them, Azure Monitor for the whole account, and every call
  the tool itself made (0 to the storage account).
- **Application activity simulator:** no application yet, or want to see a capture end to end first?
  `tools\Start-AppActivitySimulator.ps1` stands in for a document application on the account or the on-premises folder
  the tool captures, runs all nine sub-tests, marks each one in the live capture and prints what the capture should
  report (see [Try an app-driven test without your application](#try-an-app-driven-test-without-your-application)).
- **Application recorder:** time the real application while testers press a key at each moment, and see when each
  file appears in Azure.
- **Live dashboard:** throughput, requests in flight, CPU and network adapter counters, sampled every 250 ms.
- **Saved plans, presets and series:** save a test with the blobs it reads as a plan and repeat it exactly; start from
  four presets (quick health check, migration throughput, small files and IOPS, latency SLA); or run the same test up
  to 96 times, minutes apart, tagged together as one series.
- **Unattended runs:** the same plans from the command line, for Task Scheduler or a pipeline, with the Azure evidence
  attached, the reports saved and an exit code that says pass or fail (see [Unattended runs](#unattended-runs-command-line)).

**Prove**

- **Every request recorded:** start, first byte, last byte, status, retries and Azure's request ID, with a unique
  client request ID that Azure records too.
- **Azure's own view:** Azure Monitor metrics and the `StorageBlobLogs` request logs for the same minutes, matched
  request by request, show the time spent in Azure Storage and the time spent on the network.
- **Slowest requests explained:** each report picks out the slowest 5% of requests for their kind (the same operation
  and file size class), splits their extra time into Azure Storage's processing, moving the data at the storage front
  end and the time outside Azure Storage (network, proxy, client), and says whether they came together, for example in
  one batch or a short burst of other traffic.
- **Network path:** DNS (public or private endpoint), proxy, TCP connect time, TLS version and certificate issuer
  (TLS inspection is flagged), HTTP round trip, and the computer's clock offset to UTC.
- **Azure Monitor configuration check:** after sign-in, every diagnostic setting of the storage account and of its
  blob, file, queue and table services: which logs and metrics go to which Log Analytics workspace, how many request
  records arrived in the last 24 hours, and whether your sign-in can read them.
- **Integrity:** every download is hashed with SHA-256 and checked against the blob's `sha256` metadata when it has one.
- **Tamper-evident results:** each run is saved once with a SHA-256 fingerprint, which the report re-checks every time
  it is opened.
- **Activity log:** every action of the tool (tests, captures, Azure evidence read, reports, packs, plans, notes, tags,
  deletions, settings changed) is recorded with the time and the Windows user, without secrets, in `audit.log`.

**Decide**

- **Executive summary:** a verdict, a scorecard (Excellent, Good, Fair or Poor), what limited the result, and the time
  needed to move your data volume.
- **Acceptance targets:** Pass or Fail against your targets for throughput, p95 latency and operations per second.
- **Recommendations:** numbered next steps, including the matching AzCopy setting (`AZCOPY_CONCURRENCY_VALUE`).
- **Account readiness and headroom:** the account's configuration (kind, redundancy, minimum TLS, network access,
  shared key access, soft delete and versioning) and the measured peak load (requests per second, ingress, egress and
  the busiest single blob) against Azure's published scalability targets for the account's type and region, projected
  by an expected production load factor: comfortable, watch or at risk.
- **Stability over time:** how steady the throughput or request rate stayed during a test: the variation from slice to
  slice, the slowest slice, the drift from the first to the last third, and the time at or above the target.
- **PoC plan and sign-off scorecard:** list the acceptance test cases of a proof of concept with their criteria, link
  the runs and captures that prove them, and get passed, failed or open per case and a scorecard with the evidence
  inside, the record of who ran it, and room for the sign-off.
- **Results management:** search, filter, tag, compare and delete runs in bulk, export the list as CSV and chart a trend.
- **Comparisons:** Azure against today's storage, or before against after a change, with the first run as the baseline.
  Each comparison tests whether the difference is real: the throughput of the repeats (Welch's t-test on their
  logarithms) and the time per file (Mann-Whitney U test with the Hodges-Lehmann ratio), each with a 95% confidence
  interval, a p-value and a plain verdict such as *faster, confirmed* or *not confirmed*. A chart shows the time of
  every file in each run, and the summary gives the time each run's rate needs to move your data volume.
- **Exports:** a self-contained HTML report, PDF, and an **AI analysis pack** (one zip with the full context and a
  ready-made prompt) for GitHub Copilot or Microsoft 365 Copilot.

**Present**

- **Presentation mode:** show a report, comparison or PoC scorecard full screen in a meeting, one section per slide:
  arrow keys to move, **G** for all slides, **F** for full screen, **Esc** to go back. Charts are redrawn at slide size.
  Exported HTML reports have the same **Present** button, so they present without the tool.
- **Command palette:** press **Ctrl+K** (or **Search** in the header) and type a few letters to open any page, run,
  tag, saved plan or setting, or to start a test.

## Tests it performs

Every test only **reads**. Parallelism, iterations, ranged downloads, retries and integrity checks are configurable,
and iterations can start on a UTC minute boundary, so they are easy to find in 1-minute Azure metrics.

| Test | The question it answers | What you get |
| --- | --- | --- |
| **Download test** | How long does it take to read these blobs from Azure, and where does the time go? | Speed per file and in total, with Azure's own view of the same requests |
| **Bulk retrieval** | How fast can a batch of documents be downloaded? | Throughput, time to first byte and time per file |
| **Concurrent users** | Does performance hold when 2-3 users download at the same time, including a large document? | Results per user and the effect of the extra load |
| **Single file, repeated** | How consistent is one read? | The spread of the same download (p50, p95, p99) and its variation |
| **Throughput** | What sustained read rate does the path deliver? | MiB/s and Mbit/s against the link speed and the targets |
| **Latency** | How long does one small read take? | p50, p95 and p99 latency, split into Azure Storage time and network time |
| **IOPS** | How many small reads per second are possible? | Read operations per second and latency under load |
| **Parallelism sweep** | How many parallel downloads read data fastest? | The recommended setting and the matching AzCopy `AZCOPY_CONCURRENCY_VALUE` |
| **IOPS scaling** | How far do read operations per second scale with more workers? | Operations per second and latency at each level |
| **Application recorder** | How long do users wait in the real application, and when does its background write reach Azure? | Time to acknowledgement, to completed download and to the blob appearing in Azure (the tool only lists the container) |
| **Comparison** | Is Azure faster or slower than the storage used today? | A side-by-side report with like-for-like checks, the first run as the baseline |

Every test also runs on on-premises storage (a local disk, an SMB share or NAS, an NFS mount), with the storage's
Windows counters recorded alongside: see [On-premises storage](#on-premises-storage).

**App-driven tests.** Your application makes the requests and the tool captures the window. Tick one or more
sub-tests per capture; the report gives each its own result, next to the overall picture:

| Sub-test | The question it answers | What you get |
| --- | --- | --- |
| **Bulk upload** | How fast does the application upload a batch of documents? | Upload throughput, files and sizes (new documents and replacements apart), time per file from first byte to commit, uploads in parallel, Put Blob and Put Block times, failed uploads |
| **Bulk download** | How fast does the application download or open (view) documents? | Download throughput, documents and sizes, time per read, small reads, failed reads |
| **Bulk modify** | How fast does the application save changes to existing documents? | Documents updated, time per save from first byte to commit, data written, property changes, versions, failed saves |
| **Bulk rename** | How fast does the application rename (or move) documents? | Documents renamed, time per rename from copy to delete, how each rename was done, examples, failed renames |
| **Bulk delete** | How quickly does the application delete documents? | Documents deleted, time per delete, deletes counted elsewhere (renames, earlier versions), failed deletes |
| **Concurrent operations** | Does the application hold up when several users work at the same time? | Requests in flight, throughput and response time under load, throttling |
| **Many small operations (IOPS)** | How many requests per second does the application make? | Requests per second (peak, p95, average), the busiest second, share of small requests |
| **Response time (latency)** | How long does each request of the application take? | Request time p50, p95 and p99, Azure Storage processing time, network and transfer share |
| **Listing, search and properties** | How quickly do listings, searches and property reads answer? | Requests by operation, time per request, Azure Storage processing time |

Every capture also reports activity over time, reliability (errors and throttling), the callers that were counted,
whether the logs are complete, and Azure Monitor evidence (ingress, egress, transactions by API, latency per minute).

### Document operations: what a capture records

An application team describes its tests as operations on documents. Each one reaches Azure Storage as one or more
requests, which Azure records in its request logs; the capture turns them back into document operations, counts each
document once per operation, and reports the time each operation took and whether it succeeded.

| Application operation | How Azure Storage records it | Where the report shows it |
| --- | --- | --- |
| **Upload a document** | Put Blob, or Put Block for each part and Put Block List to save it (Copy Blob for a copy) on a document that was not stored before | Bulk upload (every file saved, the new documents and the replacements counted apart) |
| **Download or view (fetch) a document** | Get Blob: a download and a view are the same request to Azure Storage (the application decides whether the user saves the content or sees it); Get Blob Properties when only the properties are read | Bulk download |
| **Update a document (edit or modify)** | Put Blob or Put Block List on a document that was there before (Azure's logs show it existed: the latest successful request on it, in the window or the 7 days before, was not a delete, or the save was conditioned on its ETag), or Set Blob Metadata or Properties for a change of its properties | Bulk modify |
| **A different version** | With blob versioning on, each update keeps the previous content as a version. A request on an earlier version or snapshot names it; Snapshot Blob creates a snapshot; Copy Blob from a version restores it | Bulk modify (versions) |
| **Rename a document** | Blob storage has no rename: Copy Blob to the new name, then Delete Blob of the old one within 15 minutes (one Rename request with a hierarchical namespace). Azure's own record of the copy names the original | Bulk rename (the copy is not counted as an uploaded document, nor the delete as a deleted one) |
| **Delete a document** | Delete Blob, other than the delete that completes a rename or deletes an earlier version | Bulk delete |

The tests an application team runs, and the sub-test to tick for each:

| Application test | Sub-test to tick | The report gives |
| --- | --- | --- |
| Bulk upload | Bulk upload | Upload throughput, files saved and time per file |
| Multiple documents uploaded at once | Bulk upload | How many uploads ran in parallel, time per file |
| Downloading documents | Bulk download | Time per document |
| Bulk download | Bulk download | Download throughput, documents read |
| Bulk modify | Bulk modify | Documents updated, time per save, versions |
| Bulk rename | Bulk rename | Documents renamed, time per rename |
| Bulk delete | Bulk delete | Documents deleted, time per delete |

The capture page shows both tables before a test starts, the live view has a lane per sub-test with the documents
uploaded, read, updated, renamed or deleted so far, and the report adds a **Document operations** section: every
operation and its details (for example a new document, a copy, content replaced, properties only, a snapshot), the
documents, requests, data, time per operation (typical, p95, slowest) and failures, the renames with the old and the
new name, and how Azure Storage records each operation. If the application keeps document names in its own database,
a rename changes nothing in Azure Storage, and the report says so when it finds no rename.

<details>
<summary><b>How an application activity capture works</b></summary>

1. **Check the logging.** The *Azure monitoring set-up* page shows whether a diagnostic setting sends the blob
   service's `StorageRead`, `StorageWrite` and `StorageDelete` logs to a Log Analytics workspace, and which one.
2. **Tick the sub-tests and run them in the application.** Tick what the testers will do (one sub-test per capture,
   or several), with the planned number of files or documents if you know it, then start a capture in the tool while
   they work, or enter the time window afterwards. *Find activity* shows when the account was busy and who called it.
3. **Follow it live.** Each sub-test has a lane that says what to do in the application and what Azure records for it.
   Press Start and Finish as the testers begin and end it: the lane shows the time it took and the requests Azure
   logged, with files saved, documents read, updated, renamed and deleted, requests per second and response time, and
   the planned against the logged number. The latest requests, the failed ones, the callers and the tool's own calls are listed below.
   Requests appear about one to two minutes after they happen, because Azure publishes its logs with a short delay.
4. **Filter to the application.** Count every caller, or only the application's servers by caller IP address (prefix
   or range), identity, authentication type, user agent, container or blob path. The tool's own requests and Azure's
   own requests (its storage resource provider reading the account settings, Microsoft Defender for Cloud checking the
   account) are left out.
5. **Read the result.** After Stop the tool saves the window and sends nothing to the storage account; Azure publishes
   the last logs a few minutes later, and while the tool is open it analyses the window about 3, 7, 13 and 21 minutes
   after its end (the results page counts down to each pass). The report opens with one result per ticked sub-test,
   with its marked time and the planned against the logged number, then the detail, and checks the logs against Azure
   Monitor's transaction counts, so missing log categories are flagged.

Throughput is the bytes moved divided by the time requests of that kind were running; time per file runs from the first
byte Azure received to the commit of the blob. A capture shows the storage side: the time users wait inside the
application is not in Azure's logs (the recorder covers that).

</details>

<details>
<summary><b>How the sweeps read their results</b></summary>

Each sweep runs the same read workload once per setting (2 to 12 settings, for example `1, 2, 4, 8, 16`), and the
report recognises the shape of the curve:

- **Levels off:** the smallest setting that reaches 90% of the best is recommended.
- **Flat:** more parallel transfers don't help; the report names a bandwidth cap on the network path (proxy, firewall,
  VPN, internet breakout) as the limit.
- **Still rising:** the limit wasn't reached; the report recommends higher settings.
- **Peak:** too much parallelism lowers the rate; the report says where it starts to fall.

</details>

## On-premises storage

The storage the application uses today is tested the same way as Azure: on its own, next to Azure to compare, or both
in one go. It works with a **local disk** or volume (mount points too), a **mapped drive**, an **SMB share or NAS**
(`\\server\share`) and an **NFS mount** (Windows Client for NFS). Run the tool **on the application server**: the
counters then show the storage as the application's own server experiences it, as Performance Monitor would.

| Storage | Tool-driven tests (step 4) | App-driven tests (step 5) |
| --- | --- | --- |
| **Azure Blob** | The tool reads blobs; Azure Monitor and the request logs prove each request | The application works; the tool captures Azure's metrics and request logs for the window |
| **On-premises** | The tool reads the files, from the storage rather than the Windows file cache, and records the storage's Windows counters | The application works; the tool records the storage's counters every second and the files created, changed, renamed and deleted |
| **Both** | **Both: compare** runs the test on-premises first, then on Azure, tags the two runs together and offers the comparison | One capture on one clock: Azure and on-premises side by side, for a hybrid application or the same sub-tests on each |

**What Windows measures**, through the API behind Performance Monitor (PDH), every second of a test or capture:

| For | Counters |
| --- | --- |
| A local disk or volume | **LogicalDisk**: reads and writes per second, read and write bytes per second, `Avg. Disk sec/Read` and `Avg. Disk sec/Write` (latency per I/O), current and average queue length, `% Idle Time` (busy time), split I/O, free space. **PhysicalDisk** behind the volume: transfers, bytes, latency, queue length, idle time |
| An SMB share, NAS or mapped drive | **SMB Client Shares** for that share: read and write requests and bytes per second, `Avg. sec/Read`, `Avg. sec/Write` and `Avg. sec/Data Request`, current and average data queue length, metadata requests per second (opens, listings, properties), credit stalls |
| Network storage (SMB, NFS) | **Network Interface** on the route to the server (bytes received and sent, output queue, link speed) and **TCP** segments sent and retransmitted |
| Every target | **Cache** (copy reads and hit rate), **Processor** time and available **Memory** of this computer |

The **Storage targets** page shows the counters available for the folder and what the storage is: the volume, file
system, disk, bus and media type (SSD or HDD) and any Storage Spaces layout; or the server, share, SMB client settings,
multichannel, and the dialect, signing and encryption of the connection (these three need an elevated PowerShell); the
NFS client settings; the network adapter and the TCP round trip to the server.

**How the report reads them.** Latency per I/O is averaged over the I/Os, so idle seconds don't dilute it, and rated
with Microsoft's guidance for Windows storage: up to 5 ms Excellent, 10 ms Good, 20 ms Fair, above that Poor. The
average queue length is rated at 1, 2 and 4 I/Os and the busy time at 50%, 75% and 90%. The report then names what set
the pace, checked in this order: the Windows file cache (reads that never reached the storage), this computer's CPU,
the network adapter (80% of the link or more), TCP retransmissions (1% or more), SMB credit stalls, the storage itself
(latency rising with the queue), slow single I/Os, a saturated volume, or headroom left.

**Reads come from the storage.** On-premises reads bypass the Windows file cache (unbuffered I/O), so a repeated test
still measures the storage. A cache in the file server or array can still answer, and the report compares the bytes
the tool read with the bytes the counters saw. Set **Windows file cache** to **Use** on the Run page to measure warm
reads, as an application reading the same files again would.

**App-driven tests on-premises.** On the App-driven tests page, choose **On-premises storage** (or **Both**), enter the
folder the application works in, tick the sub-tests and start the capture. The live view shows the counters second by
second, the latest file events and a lane per sub-test; after **Stop and save** the report opens straight away, because
Windows counters need no waiting. Each sub-test gets the figures of its Start-Finish period:

| Sub-test | Its result on on-premises storage |
| --- | --- |
| Bulk upload | New files in the folder and the bytes written, with the latency of each write |
| Bulk download | Bytes read from the storage, reads per second and the latency of each read |
| Bulk modify | Files changed (new content: a save through a temporary file, as Office does, counts once; attribute changes alone don't count) and the bytes written |
| Bulk rename | Files renamed; on a share, the SMB metadata requests |
| Bulk delete | Files deleted |
| Concurrent operations | The peak queue length (I/Os waiting at once) and the latency under that load |
| Many small operations (IOPS) | I/Os per second: peak, average and while busy |
| Response time (latency) | Latency per I/O, reads and writes, typical and peak |
| Listing, search and properties | On a share, the SMB metadata requests per second |

File events come from Windows change notifications of the folder and its sub-folders: the tool opens no file for them.
Folders, temporary files (`~$x`, `x.tmp`, `.~lock.x`, `x.swp`) and a file's own repeated notifications for one save are
left out, so the counts match what the application did. Windows keeps no history of its counters, so an on-premises
capture is always live (no time-window mode).

**Take the counters with you.** Every on-premises report downloads `perfmon-counters.csv`, a Performance Monitor log
(PDH-CSV 4.0, UTC) that opens in Performance Monitor (*View log data*), `relog` and Excel, and `file-events.csv`. The AI
analysis pack includes both, and its context document has the on-premises analysis.

**Compare the application on-premises and on Azure.** Capture the same sub-tests twice: once on the application server
while the application works on today's storage (an on-premises capture), and once while it works on the storage account
(an Azure capture). Then tick both in **Results and reports** (the first one ticked is the baseline) and press **Compare
selected**. The comparison lines them up sub-test by sub-test, each scoped to its own Start and Finish on each side: the
time the sub-test took, the files or documents, the data moved and its rate over that time, and the storage's own
response time (on-premises per disk or share I/O, on Azure per request, the network included). It checks that the
sides are like for like (same sub-tests, same number of files, similar data), charts the times, and recommends what to
do for a hybrid application or a full move to Azure. Bulk modify counts the files saved with new content on both sides
(a property or metadata change alone is no new content on either), so the same work shows the same count. Use **Both**
in one capture only when the application really uses both storages in the same window; for one application on one
storage, two separate captures compare best.

## How it proves the numbers

```mermaid
flowchart LR
    subgraph SITE["Your site: office, data centre or Azure VM"]
        direction TB
        APP["Storage Performance Analyzer<br/>PowerShell + local web app<br/>localhost only"]
        SHARE[("Today's file share<br/>baseline")]
    end
    subgraph AZ["Azure"]
        direction TB
        BLOB[("Blob Storage<br/>your container")]
        MON["Azure Monitor<br/>metrics"]
        LAW["Log Analytics<br/>StorageBlobLogs"]
    end
    APP -- "1. read blobs: GET and HEAD only" --> BLOB
    APP -- "read files" --> SHARE
    BLOB -. "every request is recorded" .-> MON
    BLOB -. "request logs, if your diagnostic setting sends them" .-> LAW
    APP -- "2. read the same minutes" --> MON
    APP -- "3. match every request" --> LAW
    APP ==> REP["Report: verdict, evidence, time to migrate<br/>HTML, PDF, AI analysis pack"]
```

1. **The tool measures.** Each request carries a unique client request ID (`plab-<run>-<sequence>`). The tool records
   every attempt, including retries, throttling and timeouts. Failed transfers never count as throughput.
2. **Azure records.** Azure Storage writes the same client request ID into its request logs, and counts every request in
   its per-minute metrics.
3. **The tool matches.** After the test it reads Azure Monitor metrics (about 3 minutes later) and the request logs
   (usually 2-15 minutes later) and matches them to its own records, request by request. Azure's end-to-end time minus
   its server time is the time spent on the network.

<details>
<summary><b>Where the Azure-side evidence comes from</b></summary>

| Source | Set-up needed | Sign-in | Delay |
| --- | --- | --- | --- |
| **Azure Monitor metrics** (Transactions, Ingress, Egress, Success E2E and Server latency, Availability; 1-minute grain) | None: Azure collects them for every account | Microsoft Entra ID (Azure CLI or Az.Accounts) | 1-3 minutes |
| **Resource logs** (`StorageBlobLogs` in Log Analytics) | A diagnostic setting that sends blob logs to a workspace, created by your Azure team | Microsoft Entra ID | 2-15 minutes (documented: up to 90 minutes for a new setting) |
| **Storage Analytics logs** (classic, `$logs` container) | Classic logging turned on by your Azure team | Access key | Minutes, up to an hour |

The *Azure monitoring set-up* page checks all of this, read-only: every diagnostic setting of the account and its
services, the workspaces they send to, and whether request records arrive there. It shows the Azure CLI and Az
PowerShell commands for anything missing, for your Azure team to run. While the tool is open, it attaches the metrics
and logs to each run automatically; the report's fetch buttons do the same at any time.

Example KQL, matched on the client request ID of one run:

```kusto
StorageBlobLogs
| where TimeGenerated > ago(1d)
| where ClientRequestId startswith 'plab-<run id>'
| project TimeGenerated, OperationName, StatusCode, DurationMs, ServerLatencyMs,
          RequestBodySize, ResponseBodySize, CallerIpAddress, ClientRequestId
| order by TimeGenerated asc
```

</details>

## Read-only and nothing deployed

The engine itself refuses anything that could change data, not only the user interface:

| Where | Allowed | Refused (HTTP 403 "read-only") |
| --- | --- | --- |
| **Azure Storage** | `GET` and `HEAD`: Get Blob (ranged too), Get Blob Properties, List Blobs, Get Blob Service Properties | Every other method: Put Blob, Put Block, Delete Blob, Set Blob Service Properties and so on |
| **Azure Resource Manager, Azure Monitor, Log Analytics** | `GET`, plus the read-only Resource Graph query and Log Analytics query (`POST` by design of those APIs) | Every other call: creating, changing or deleting diagnostic settings, workspaces, roles and so on |
| **On-premises storage** | Reading files and folder listings; the Windows performance counters and change notifications of the folder | Any write, rename or delete |
| **This computer** | Its own runs, reports and settings, in its data folder | Downloads stay in memory and are never saved |

**Nothing is deployed.** The tool creates no Azure resources, agents, extensions, services, role assignments,
diagnostic settings or logging changes. Commands that would change Azure, such as the diagnostic setting for request
logs, are only **shown as text** for your Azure team.

**The application simulator is separate from the tool.** `tools\Start-AppActivitySimulator.ps1` plays the part of
your application during an app-driven test, so it uploads, changes, renames and deletes test documents: only in a
folder of its own (`appsim/<date>-<time>-<id>/`) in the container you name, and it deletes that folder at the end. The
tool never runs it; you start it yourself, it asks before it writes, and it needs a write role that the tool never
needs (see [Try an app-driven test without your application](#try-an-app-driven-test-without-your-application)).

**Nothing is installed**, with one optional exception: if neither Azure CLI nor the Az.Accounts PowerShell module is
present, the tool installs Az.Accounts for **your user only** (no administrator rights), after you accept the start-up
notice that says so. If PowerShell needs them for that, the NuGet provider is added for your user and the PowerShell
Gallery is registered. Use `-SkipPrerequisites` to skip this check. The PowerShell execution policy is relaxed for the
tool's own window only, and nothing is saved.

### Permissions (least privilege)

| To | Role or access | Scope |
| --- | --- | --- |
| Read the test blobs | **Storage Blob Data Reader** with Microsoft Entra ID (recommended), or a SAS with read and list (`sp=rl`), or an access key | The test container |
| Read Azure Monitor metrics | **Monitoring Reader** (or Reader) | The storage account |
| Read the request logs (`StorageBlobLogs`) | **Log Analytics Reader** | The Log Analytics workspace |
| Test on-premises storage | Read access to the folder or share; the performance counters need no extra rights (a standard user reads them), and only the SMB connection's dialect, signing and encryption need an elevated PowerShell | The folder |
| Run the optional application simulator | **Storage Blob Data Contributor** (or, with `-Auth Key`, the listKeys permission) and **Reader**; on-premises, write access to the folder | The test container and the storage account, or the folder |

The tool needs no Contributor, Owner or write role anywhere; only the optional simulator writes. An access key works,
but by Azure's design a key grants full access to the account, so prefer Microsoft Entra ID or a short-lived,
read-only SAS. Keys and SAS tokens stay in memory and are never written to disk.

## Quick start

### Requirements

- Windows 10 or 11, or Windows Server 2016 or later, with **Windows PowerShell 5.1** (built in) or **PowerShell 7+**.
- Microsoft Edge or Google Chrome.
- HTTPS access to the storage account (`https://<account>.blob.core.windows.net`).
- Optional, for Azure-side evidence: **Azure CLI** (`az login`) or the **Az.Accounts** module (`Connect-AzAccount`).
  Tests with an access key or SAS work without them.

### Get it

Download the code (**Code > Download ZIP**) and extract it, or clone it:

```powershell
git clone https://github.com/zhshah/Storage-Performance-Analyzer.git
```

Windows marks files from a downloaded ZIP as coming from the internet. To clear that mark, run this once in the
extracted folder (it only removes the mark):

```powershell
Get-ChildItem -Recurse | Unblock-File
```

### Run

Double-click **`Start-StoragePerformanceAnalyzer.cmd`**, or run:

```powershell
powershell.exe -ExecutionPolicy Bypass -File .\Start-StoragePerformanceAnalyzer.ps1
```

1. The console shows the banner, the read-only notice and the disclaimer, then asks **Would you like to continue?**
   **No** stops without running or changing anything.
2. After **Yes**, it checks what it needs, compiles its measurement engine from source, and opens
   `http://localhost:8765/`. Only this computer can reach that page.
3. Follow the seven steps in the app:

| Step | Page | What you do |
| --- | --- | --- |
| 1 | **Azure monitoring set-up** | Optional: check, read-only, that Azure metrics and request logs can be read |
| 2 | **Storage targets** | Connect the Azure container (Microsoft Entra ID, SAS or key) and/or the on-premises folder or share; the tool tests DNS, TLS, the clock and read access, and for on-premises storage what it is and which Windows counters it has |
| 3 | **Test files** | Pick blobs already in the container, and/or files on the on-premises storage |
| 4 | **Run a test** | Choose a test or a saved plan, on Azure, on-premises or both, run it once or as a series, watch it live |
| 5 | **App-driven tests** | Optional: your application makes the requests; capture what it does on the storage account, on the on-premises storage or both, or time it with the recorder |
| 6 | **Results and reports** | Read the verdict, attach Azure evidence, tag and filter runs, export HTML, PDF, CSV or the AI analysis pack, compare runs and test whether a difference is real, present a report full screen |
| 7 | **PoC scorecard** | Optional: list the acceptance test cases, link the runs that prove them, export the scorecard for the sign-off |

For a quick check, the **Download test** page connects, picks blobs and measures in one place. Press **Ctrl+K**
anywhere to jump to a page, run, tag, saved plan or setting, and **P** on an open report to present it. Stop the tool
with **Ctrl+C** in the console or **Settings > Stop server**.

Which steps you need depends on who makes the requests:

- **App-driven tests** (your application uploads and reads, the tool captures the window): steps 1, 5 and 6 for Azure
  (no storage key, no test files); for on-premises storage, steps 5 and 6 on the application server.
- **Tool-driven tests** (the tool reads blobs or files that are already there): steps 1 to 4, then 6.
- **On-premises storage on its own**: steps 2 to 4 and 6 with only the on-premises target, or step 5 for an app-driven
  test; no Azure sign-in is needed.
- **Comparison with today's storage**: on the Run page choose **Both: compare** (or run the same test type with the
  same files on the on-premises target and on Azure, then tick both runs in step 6, the on-premises run first, as the
  baseline, and press **Compare selected**). The report checks that the runs are like for like (same computer, same
  settings, and the same files: it compares the SHA-256 of the bytes each side read), puts the results side by side,
  tests whether the difference is larger than normal variation, and concludes which storage is faster.
- **The application on-premises against Azure**: capture the same sub-tests on each storage (step 5), tick both
  captures in step 6 and press **Compare selected**: one comparison, sub-test by sub-test (see
  [On-premises storage](#on-premises-storage)).

Each step gets a green check mark in the menu when it is done.

| Parameter | Default | Purpose |
| --- | --- | --- |
| `-Port` | `8765` | Local port (the next free port is used if it's taken) |
| `-DataPath` | `.\data` | Runs, reports and settings: the only place the tool writes |
| `-NoBrowser` | off | Don't open the browser |
| `-AcceptDisclaimer` | off | Accept the start-up notice without the prompt, for unattended starts |
| `-SkipPrerequisites` | off | Don't check or install modules |

Parameters work with the launcher too, for example `Start-StoragePerformanceAnalyzer.cmd -Port 9000`. Use a separate
`-DataPath` per customer or project, so runs and settings stay apart.

### Unattended runs (command line)

Save a test as a plan on the **Run a test** page (**Save this test as a plan**): the plan holds the test, its settings
and the blobs or files it reads, never credentials. Run it without the browser, for example every night from Task
Scheduler or from a pipeline:

```powershell
powershell.exe -ExecutionPolicy Bypass -File .\Start-StoragePerformanceAnalyzer.ps1 -RunPlan "Nightly latency" `
    -Repeat 4 -IntervalMinutes 15 -WaitForEvidence 15 -ReportFolder D:\Reports -AcceptDisclaimer
```

| Parameter | Purpose |
| --- | --- |
| `-RunPlan <name or file>` | The saved plan (its name, or the path of a plan file) to run, then exit |
| `-Repeat <1-96>` | Run it several times; the runs of a series are tagged together (`series-<date>-<time>`) |
| `-IntervalMinutes <1-1440>` | Minutes from the start of one run to the start of the next (default 15) |
| `-WaitForEvidence <0-120>` | Wait up to this many minutes for the Azure Monitor metrics and request logs, and attach them before the reports are made |
| `-ReportFolder <folder>` | Also save a copy of each report there (each run folder always keeps its own) |
| `-AnalyseCapture "<start>,<end>"` | Instead of a plan: analyse what the application did in a past UTC window (account, workspace and filter from Settings) |

- **Sign-in:** the target is connected with the Azure sign-in of the user the task runs as (`az login` or
  `Connect-AzAccount`), or with a SAS token in the environment variable `PERFLAB_SAS`, read once and never saved.
- **Targets:** the acceptance targets in Settings at the time of the run apply, as for a test started on the page.
- **Exit codes:** `0` = every run completed and met its acceptance targets (or none are set); `1` = a target was
  missed, a transfer or request failed, or a file failed its integrity check; `2` = a run could not start or did not
  complete (sign-in, target, plan or network problem). With `-AnalyseCapture`: `0` = analysed, `1` = no request of the
  application in the window, `2` = error.
- **Scheduling:** the **Run unattended** button next to a saved plan shows the exact command and a
  `Register-ScheduledTask` line for a daily task. The tool never creates scheduled tasks itself.
- Every unattended start and end is recorded in the activity log, like the actions of the web app.

### Proof of concept: plan, evidence and sign-off

1. Open **PoC scorecard** (step 7) and start a plan with the 9 app-driven sub-tests, the 5 tool-driven read tests,
   both, or an empty plan. Each test case has acceptance criteria (for example upload at least 8 MiB/s, p95 at most
   200 ms, error rate at most 1%, time at target at least 90%), an owner and notes.
2. Run the tests and captures, then link each run to its case (the quick links suggest runs by tag and sub-test). The
   most recent run with a measurement decides; a decision of the PoC team (passed, failed, waived, not applicable) is
   shown as such. Runs and captures of on-premises storage are comparisons, so they are not offered as evidence for a case.
3. **Export scorecard** makes one HTML file with every linked run inside: the results per case, the evidence with the
   SHA-256 of each run, the account readiness, the record of who ran each piece of evidence, findings, and the sign-off
   table for the customer and Microsoft or the partner.

### Try an app-driven test without your application

`tools\Start-AppActivitySimulator.ps1` stands in for a document management application, so you can run an app-driven
test before the real application is ready, rehearse a PoC, or learn how to read a capture. It works on the storage
account the tool captures: the subscription, resource group, account and container saved in the tool's settings, or
those you give with `-SubscriptionId`, `-ResourceGroup`, `-StorageAccount` and `-Container`. It looks the account up
in Azure Resource Manager first, so a wrong subscription, resource group or name stops it before anything is written.
With `-Target OnPrem` it works on an on-premises folder instead (`-Path`: a local folder, a mapped drive, an SMB share
or NAS, or an NFS mount; by default the folder of the tool's last on-premises capture), and with `-Target Both` on the
account and the folder at the same time, like a hybrid application.

> [!WARNING]
> **The simulator writes to the storage**, because it plays the part of your application. It works only in a folder
> of its own (`appsim/<date>-<time>-<id>/` in the container, `appsim-<date>-<time>-<id>` in the on-premises folder),
> never touches anything else, asks before it starts, and deletes everything it created at the end, also when you stop
> it with Ctrl+C.

1. Start the tool, open **App-driven tests**, tick the sub-tests (all nine, or the ones you want to practise) and
   press **Start capture**. To count only the simulator on Azure, filter the capture on the user agent
   `DocAppSimulator`. On-premises, choose **On-premises storage** and the folder the simulator will work in (or a
   folder above it).
2. In another PowerShell window, in the tool's folder, run:

   ```powershell
   .\tools\Start-AppActivitySimulator.ps1                                          # the storage account
   .\tools\Start-AppActivitySimulator.ps1 -Target OnPrem -Path \\fileserver\docs\perftest   # an on-premises folder
   ```

   It shows the account or folder, the test folder and the data it will move, and asks before it writes. It finds the
   tool on this computer, sets the planned number of each document sub-test in the capture and marks the start and
   finish of every sub-test, as the **Start** and **Finish** buttons of the live view do. If the capture isn't running
   yet, it waits for it.
3. Watch the lanes of the live view fill in: on Azure about one to two minutes behind, on-premises second by second.
   At the end the simulator prints what it did and what the capture should report, sub-test by sub-test.
4. Press **Stop and analyse** (Azure: the report fills in about 3, 7, 13 and 21 minutes later, as Azure publishes the
   logs) or **Stop and save** (on-premises: the report is complete at once).

| Sub-test | What the simulator does |
| --- | --- |
| Bulk upload | Uploads the documents (Put Blob, 4 at a time) and two 9 MiB drawings in 4 MiB blocks (Put Block, Put Block List) |
| Bulk download | Downloads half the documents, views a quarter of them (their first 64 KiB) and downloads a drawing |
| Listing, search and properties | Browses the folders, searches by name and reads properties and metadata |
| Bulk modify | Opens, edits and saves; saves without reading; saves on the ETag (`If-Match`); changes properties; saves a drawing again in blocks; creates, reads and deletes two snapshots |
| Bulk rename | Copy Blob to the new name, waits for the copy, then Delete Blob of the original |
| Concurrent operations | Three users at once: one uploads and opens a 16 MiB drawing, two upload and open documents, up to 12 requests in flight |
| Many small operations (IOPS) | A burst of at least 200 small requests, 16 at a time: properties, previews (4 KiB), metadata and listings |
| Response time (latency) | 36 requests one at a time: properties, small reads and listings |
| Bulk delete | Deletes every document it created |

On-premises the same sub-tests are file operations: files written and flushed (4 at a time), read (the first 64 KiB for
a view) from the storage rather than the Windows file cache, listed and searched, opened and saved through a temporary
file as Office does, overwritten, their attributes changed, renamed in their folder and deleted.

| Parameter | Default | Purpose |
| --- | --- | --- |
| `-Target` | `Azure` | `Azure`, `OnPrem` or `Both`. Without it: `OnPrem` when only `-Path` is given, else what the tool's last capture recorded, else `Azure` |
| `-Path` | the tool's last on-premises capture | The on-premises folder; the simulator works in `appsim-<id>` inside it |
| `-ReadCache` | `Bypass` | On-premises reads: `Bypass` reads unbuffered, so the storage counters see every read; `Use` reads through the Windows file cache |
| `-SubscriptionId`, `-ResourceGroup`, `-StorageAccount`, `-Container` | the tool's settings | The account (and an existing container) to work on |
| `-SubTests` | `All` | Some of `Upload`, `Download`, `Listing`, `Modify`, `Rename`, `Concurrent`, `Iops`, `Latency`, `Delete`; the documents the others need are then uploaded before the capture |
| `-Documents` | `20` | Test documents (10 to 500); the other figures follow from it |
| `-Parallel` | `4` | Documents transferred at the same time in the bulk sub-tests |
| `-Auth` | `Entra` | `Entra`: your Azure sign-in, with **Storage Blob Data Contributor**. `Key`: the account key, read with your sign-in and used as a 3-hour container SAS in memory (a container SAS cannot read the container's own properties, so that one request of the listing sub-test is skipped) |
| `-PauseSeconds` | `8` | The pause between two sub-tests, so each one is a separate block in the capture |
| `-UserAgent` | `DocAppSimulator/1.0 (...)` | How Azure's logs name the simulated application |
| `-KeepFiles` | off | Keep the test documents (no Bulk delete, no clean-up) |
| `-Force` | off | Start without asking and without waiting for a capture |

It signs in with Azure CLI (`az login`) or Az PowerShell (`Connect-AzAccount`) and needs **Reader** on the account
for the lookup; on-premises it needs no Azure sign-in, only write access to the folder. Its set-up and clean-up use the
user agent `AppSimulatorHousekeeping`, so a capture filtered on the simulator leaves them out. Tested end to end: with
20 documents it sent 407 requests, and the capture of the same window counted 407 requests, 40 files saved (29 new, 11
replacing stored ones), 23 documents read, 14 updated, 6 renamed and 29 deleted, every planned number at 100%.
On-premises, with 12 documents, the capture counted 21 files created, 7 changed, 3 renamed and 21 deleted, and each
sub-test's figures matched what the simulator printed for it.

### Where to run it

- **On-premises:** a user PC, file server or application server at each site that will use Azure Storage.
- **On-premises storage:** on the application server that uses the storage (or a server like it), so the counters show
  the storage, the share and the network path as the application sees them. For an SMB share the counters are the SMB
  client's view from that server; nothing is installed on the file server or NAS.
- **In Azure:** an Azure VM, to separate the network from Azure Storage itself, or to test after a migration. On an
  Azure VM, the report also records the VM's region and size from Azure's instance metadata.
- **Activity captures: anywhere.** A capture only reads Azure Resource Manager, Azure Monitor and Log Analytics over
  HTTPS and never connects to the storage account, so it doesn't need to run on the application server and the
  results don't depend on where it runs. It needs **Monitoring Reader** on the account and **Log Analytics Reader** on
  the workspace. The tool's own tests (step 4) do send requests: run them where the network path matters.

## Benefits

| For | Benefit |
| --- | --- |
| **IT and project leads** | A clear verdict and time-to-migrate in plain language, backed by evidence that holds up in a steering meeting |
| **Network teams** | Exactly where the time goes, and proof of whether a link, proxy or routing change helped |
| **Migration engineers** | The real throughput per site, the best parallel setting for AzCopy, and acceptance tests before the cut-over |
| **Storage and infrastructure teams** | Performance Monitor-grade evidence of today's storage (latency per I/O, queue length, IOPS, busy time) for a local disk, SMB share, NAS or NFS mount, side by side with Azure |
| **Security and compliance** | Read-only, least-privilege roles, no secrets on disk, a localhost-only app, readable source and no telemetry |
| **Consultants and partners** | A repeatable, documented way to run and report performance tests with customers |

## Security and privacy

- **Local only.** The web app listens on `localhost` only, checks the `Host` header, requires a per-session token on
  every API call, and uses a strict Content Security Policy. It loads no external scripts, fonts or images.
- **No secrets on disk.** Access keys and SAS tokens stay in memory. They are never written to disk, settings, reports
  or AI packs.
- **No telemetry.** The tool talks only to your storage account, Azure Resource Manager and Azure Monitor
  (`management.azure.com`), Log Analytics (`api.loganalytics.azure.com`), `time.windows.com` (SNTP clock check), on an
  Azure VM the local instance metadata endpoint, and, only for the optional module install, your PowerShell repository.
  Microsoft Entra ID sign-in goes through Azure CLI or Az.Accounts.
- **Readable source, no binaries.** The C# measurement engine is compiled on your computer when the tool starts, so
  everything that runs can be reviewed.
- **Your data stays with you.** Runs are saved in the data folder only. Reports and AI packs include computer, account,
  container and blob names and IP addresses, so share them only where your organisation allows.
- **Accountable.** The activity log (`audit.log` in the data folder, the older half moved to `audit.1.log` at 5 MB)
  records what the tool did, when and as which Windows user. It holds names, IDs, counts and setting names only:
  entries are never copied from requests, and token, key and SAS signature patterns are removed before writing.
- **Safe CSV exports.** A text value that would start a spreadsheet formula (`=`, `+`, `-`, `@`, tab or carriage
  return) gets a leading apostrophe in every CSV the tool writes, so a crafted blob, file or caller name can't run as
  a formula when the file is opened in Excel. Numbers stay numbers.

## Limitations

- **The tool's own tests only read**, so they measure downloads. Upload (write) speed is measured from your
  application's own uploads with an activity capture, which needs the blob request logs in Log Analytics.
  Time-to-migrate estimates use the measured read rate, and the report says so.
- **Activity captures show the storage side.** Azure's request logs don't include the time users wait inside the
  application, or the network between users and the application. Logs arrive 2 to 15 minutes after each request.
- **The data must already be in the container.** The tool never uploads test data: use the documents your application
  uploads during its own tests, or a set your Azure team copies there (for example with AzCopy).
- **Results describe** the computer, its network path and the time of the test. They aren't a guarantee or an official
  benchmark of Azure performance.
- **Reading blobs is billed** as normal read transactions and data transfer on your Azure bill.
- **Built and tested for Windows.** With PowerShell 7 on other systems, the file pickers and network adapter details
  aren't available, and it hasn't been tested there.
- **On-premises reads** can come from the storage array's or file server's own cache (the Windows file cache is
  bypassed unless you choose to use it).
- **On-premises counters describe the whole volume or share**, so other programs' I/O in the same seconds is included;
  the report compares the bytes the tool read with the bytes the counters saw. On shared storage, results describe
  what this computer experienced during the test window.
- **NFS mounts** have no per-share I/O counters in Windows: the tool records the network adapter, TCP, the file cache
  and CPU for them, and the latency of its own reads. Some NAS and NFS servers send no change notifications, so file
  events may be missing there; the counters work regardless.
- **On-premises captures are live only:** Windows keeps no history of its performance counters.

## Repository layout

```text
Start-StoragePerformanceAnalyzer.cmd   double-click launcher (execution policy Bypass for that process only)
Start-StoragePerformanceAnalyzer.ps1   host: start-up checks, local web server, unattended runs, Windows pickers, Azure sign-in, environment evidence
tools/Start-AppActivitySimulator.ps1   optional: stands in for an application during an app-driven test (writes test documents in a folder of its own)
src/engine/*.cs                        measurement engine (C#, compiled at start-up): REST client, runner, probe, recorder, activity capture, API,
                                       on-premises storage (Windows performance counters, file events, unbuffered reads),
                                       saved plans and verdicts, PoC plan, activity log, AI pack
web/                                   the local web app: pages, charts, report renderer, readiness and PoC scorecard, AI pack builder, command generator
web/img/azure/                         Azure service icons (Microsoft Azure Architecture Icons, unchanged)
web/img/icons/                         the tool's own icons
```

At the first start, the tool creates its data folder (`data/`, ignored by git):

```text
data/
  settings.json              non-secret settings
  poc.json                   the PoC plan: test cases, criteria, linked runs, sign-off (optional)
  plans/<name>.json          saved test plans (optional)
  audit.log, audit.1.log     activity log, one JSON line per action
  runs/<runId>/
    run.json                 the complete, fingerprinted record of the run
    summary.json             run summary with the SHA-256 of run.json and the pass/fail verdict
    report.html              last exported self-contained report
    ai-pack.zip              last AI analysis pack (optional)
    azure-metrics.json       Azure Monitor data (optional)
    azure-logs.json          StorageBlobLogs rows (optional)
    azure-activity.json      analysis of an application activity capture (captures only)
    azure-resource.json      storage account properties, read for the readiness check (optional)
    notes.json               notes, verdict and tags (optional)
```

Verify a run at any time with `Get-FileHash .\data\runs\<runId>\run.json -Algorithm SHA256`.

## Troubleshooting and FAQ

<details>
<summary><b>Troubleshooting</b></summary>

| Symptom | Fix |
| --- | --- |
| "running scripts is disabled on this system" | Start with `Start-StoragePerformanceAnalyzer.cmd`, or `powershell.exe -ExecutionPolicy Bypass -File .\Start-StoragePerformanceAnalyzer.ps1` |
| "is not digitally signed" | The files still carry the downloaded-from-the-internet mark: run `Get-ChildItem -Recurse \| Unblock-File` in the folder |
| "cannot ask for confirmation" | The session is non-interactive: add `-AcceptDisclaimer` |
| A module could not be installed | Check internet or proxy access to the PowerShell repository, or install it later with `Install-Module Az.Accounts -Scope CurrentUser` |
| "This tool is read-only" (HTTP 403) | A request would have changed data, for example an old saved plan with uploads. Choose existing blobs or files to read |
| "Azure: sign-in needed" or `AADSTS70043` | The sign-in expired: run `az login --tenant <tenant>` and press **Refresh** |
| Metrics show fewer transactions than issued | Metrics arrive 1-3 minutes after the traffic: fetch again |
| Logs return no rows | Logs arrive 2-15 minutes after the traffic; check that a diagnostic setting sends blob logs to the workspace |
| An activity capture finds no requests | Check the filter (the application server's IP address as Azure sees it: a private address with a private endpoint, otherwise the public or NAT address) and the window (in UTC); *Find activity* shows when the account was busy |
| The monitoring check can't find the account | It is in another subscription or tenant than your default sign-in: enter its subscription and tenant ID on the set-up page, or run `az login --tenant <tenant>` |
| TLS warning about the certificate issuer | A proxy or firewall inspects TLS; the results include its overhead |
| The AI analysis pack has no PDF | Microsoft Edge or Google Chrome is missing, or a policy blocks headless mode. The pack still has the HTML report |
| A scheduled run ends with exit code 2 | Run the same command in a console as the task's user to see why. "No Microsoft Entra ID sign-in": sign in once as that user (`az login`), or give the task a SAS token in `PERFLAB_SAS`; "No saved plan named": save the plan in the same `-DataPath` |

</details>

<details>
<summary><b>FAQ</b></summary>

**Does it change anything in Azure or on-premises?**
No. Every call that could change data is refused by the engine. See [Read-only and nothing deployed](#read-only-and-nothing-deployed).

**Do I need administrator rights?**
No. The tool runs as your user, listens on localhost and writes only to its data folder.

**Does it upload test data?**
No, never. Its own tests read blobs that are already in the container. To measure uploads, let your application
upload as it normally does and capture its activity; the documents it uploads can then serve as test data for the
read tests. The optional application simulator in `tools\` does upload, when you run it, into a test folder of its own
that it deletes at the end.

**Can I try an app-driven test without the application?**
Yes. Start a capture, then run `.\tools\Start-AppActivitySimulator.ps1` in another PowerShell window: it stands in for
a document application on the account the tool captures, runs the nine sub-tests, marks each one in the live capture
with its planned number, and prints what the capture should report. See
[Try an app-driven test without your application](#try-an-app-driven-test-without-your-application).

**Where must it run for an activity capture?**
For Azure, anywhere with an Azure sign-in that can read the account's metrics and the workspace: a capture never
connects to the storage account, so the application server isn't needed. For on-premises storage, on the computer
whose storage I/O you want to see, normally the application server: Windows counters are per computer.

**Do I have to press Start and Finish for every sub-test?**
No, they are optional: the capture records everything from **Start capture** to **Stop**. Ticking a sub-test decides
which results the report gives; Start and Finish mark when it ran. On Azure, the request logs name every operation, so
each sub-test gets its own requests even without them; the markers add how long it took. On-premises they matter
more: Windows counters see reads and writes, not uploads or saves, so without markers each sub-test is evaluated over
the whole window. To compare the application on-premises and on Azure, mark each sub-test (the simulator does), or
capture one sub-test at a time.

**Should I capture Azure and on-premises storage at the same time?**
Only if the application really uses both in the same window (a hybrid application, or a copy job between them):
**Both** records them on one clock. For one application that uses one storage, run one capture per storage with the
same sub-tests and compare them with **Compare selected**: each side then has the server and the network to itself.

**Does the tool upload, download or connect to the storage account during an app-driven test?**
No. The application makes every request. The tool reads Azure Monitor and Log Analytics (every 30 seconds while the
live view is open, and a few times after Stop) and checks its clock once against `time.windows.com`. The live view
lists each of these calls and counts the tool's requests to Azure Storage (0); Azure's own logs confirm it. Requests by
Azure itself (its storage resource provider reading the account settings, for example for the Azure portal, and
Microsoft Defender for Cloud checking the account) are left out and shown separately, so an idle window reads as "no
application activity".

**A sub-test shows no result. Was the data lost?**
The report says why, per sub-test, from the request logs and Azure Monitor (which counts every request to the account,
whatever the logs hold): **Not carried out** (no such request reached the account in the window), **Left out by the
filter** (the card names the caller), **Outside the window** (made shortly before Start or after Stop, with the times),
**Not in the logs** (Azure Monitor counted requests the logs don't hold: check the diagnostic setting) or **Not seen
yet** (the logs are still arriving). Waiting longer never adds requests that Azure didn't receive; when you press Stop
with nothing logged from the application, the live view asks first.

**How do I see whether Azure Monitor is on for the account, and which workspace it uses?**
Sign in, open *Azure monitoring set-up* and enter the account. The tool lists every diagnostic setting of the account
and its services, the log categories and metrics each one sends, the destination workspace (with its resource group,
region, workspace ID and retention), the records of the last 24 hours, and whether your sign-in can query them.

**Do I need Azure CLI or Az PowerShell?**
Only for Azure-side evidence (metrics and request logs) with Microsoft Entra ID. Tests with an access key or SAS work
without them.

**Which Azure services does it work with?**
Azure Blob Storage, through the blob endpoint. On-premises it works with any folder or UNC path the computer can read:
a local disk, a mapped drive, an SMB share or NAS, or an NFS mount.

**Can I test on-premises storage without Azure?**
Yes. Connect only the on-premises folder on the Storage targets page, then run the tests on it (step 4) or capture
your application working on it (step 5). No Azure sign-in is needed, and the report rates the storage the same way:
latency per I/O, queue length, IOPS, throughput, busy time and what set the pace. See
[On-premises storage](#on-premises-storage).

**Is it the same as watching Performance Monitor?**
It reads the same counters through the same Windows API (PDH), every second, for the storage behind the folder only,
and adds what Performance Monitor can't: each sub-test's figures for its own period, file events, ratings, the
likely limit, and a comparison with Azure. Download `perfmon-counters.csv` from the report to open the recording in
Performance Monitor itself.

**Why do the on-premises bytes differ a little from what the application wrote?**
Windows counts every program's I/O on the volume or share, including the file system's own metadata and log writes,
so the counters can show a little more than the application wrote. For the tool's own tests, the report compares the
bytes the tool read with the bytes the counters saw.

**Does it cost anything in Azure?**
Reading blobs is billed as normal read transactions and data transfer. Request logs in Log Analytics are billed by your
workspace, if your team turns them on. The tool itself creates nothing.

**Can I analyse the results with AI?**
Yes. The **AI analysis pack** is one zip with the report (HTML and PDF), every measurement as CSV, a full context
document and a ready-made expert prompt for GitHub Copilot (agent mode in VS Code) or Microsoft 365 Copilot. It holds no
keys or tokens.

**How sure can I be that one run is really faster than another?**
Every comparison has a section *Is the difference real?*. It tests the throughput of the repeats (the iterations) with
Welch's t-test on their logarithms, and the time per file (or per request) with the Mann-Whitney U test and the
Hodges-Lehmann ratio, and gives each a 95% confidence interval and a p-value. A difference counts as real when the
interval leaves out 1.00x (no change) and p is below 0.05. The throughput test needs at least two repeats a side (three
or more give a narrower interval) and the time test at least 8 files or requests a side; with fewer, the verdict reads
*too few repeats* rather than a guess. A difference that isn't confirmed is reported as such, with the advice to repeat
both runs.

**Can I show a report in a meeting?**
Yes. Press **Present** on a report, a comparison or the PoC scorecard (or **P** on the page): it opens full screen, one
section per slide, with **G** for an overview of all slides. Exported HTML reports have the same button.

**Can I schedule tests?**
Yes. Save the test as a plan and run it with `-RunPlan` from Task Scheduler or a pipeline: see
[Unattended runs](#unattended-runs-command-line). Each run is a normal run in the results, with its report, its Azure
evidence when you let it wait for it, and a pass/fail exit code. Within the app, **Repeat** runs the same test up to 96
times, minutes apart, while the page stays open.

**Is the account itself ready for production load?**
The readiness card in each report reads the account's properties (with Monitoring Reader or Reader) and compares the
busiest second of the test and the busiest Azure Monitor minute with Azure's published scalability targets for the
account's type and region, multiplied by the expected production load from Settings. Standard accounts have fixed
targets (for example 20,000 requests per second in smaller regions); premium block blob accounts have no fixed
published target, so the card shows the measured load without a percentage.

**Who did what, and when?**
**Settings > Activity log** lists every action of the tool with the Windows user, and exports it as CSV. The PoC
scorecard includes the record of its evidence runs, and each AI pack the record of its run.

**Is it a Microsoft product?**
No. It's a custom tool, provided as is. See the [disclaimer](#disclaimer).

</details>

## Author

<table>
  <tr>
    <td>
      <b>Zahir Hussain Shah</b><br>
      Senior Cloud &amp; AI Solution Engineer<br>
      Microsoft Qatar<br>
      GitHub: <a href="https://github.com/zhshah">@zhshah</a>
    </td>
  </tr>
</table>

I built this tool to help customers answer one question with evidence instead of estimates: *how will Azure Storage
really perform from our sites, and how do we prove it?* If it helps you, please **star the repository** and share it.
Questions and ideas are welcome through [GitHub Issues](https://github.com/zhshah/Storage-Performance-Analyzer/issues);
this is a personal project, maintained on a best-effort basis.

## Disclaimer

This is not a Microsoft product, and it is not owned, published or supported by Microsoft. It is a custom tool developed
to help Azure customers analyse Azure Storage performance to and from Azure during the planning and migration stages.

- It is provided "as is", without warranty or support. Use it at your own risk.
- Results describe the computer, its network path and the time of the test. They aren't a guarantee or an official
  benchmark of Azure performance.
- Downloads create real network traffic, and Azure bills read transactions and data transfer as usual.

## License and attributions

The tool's code is released under the [MIT License](LICENSE).

- **Azure service icons** in `web/img/azure/` are Microsoft's
  [Azure Architecture Icons](https://learn.microsoft.com/azure/architecture/icons/), used unchanged. They remain
  Microsoft's property, Microsoft's terms for those icons apply, and the MIT License doesn't cover them.
- The **GitHub mark** on the About page belongs to GitHub, Inc. and only links to the author's GitHub profile.
- Microsoft, Azure, Microsoft Entra, Microsoft 365, GitHub and GitHub Copilot are trademarks of their respective owners.
