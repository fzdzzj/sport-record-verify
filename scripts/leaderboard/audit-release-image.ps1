param(
    [Parameter(Mandatory = $true)][string]$Image,
    [string]$OutFile
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression

function Get-Sha256Hex([byte[]]$Bytes) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($Bytes))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

function Get-EntryBytes($Entry) {
    $s = $Entry.Open()
    $ms = New-Object System.IO.MemoryStream
    try { $s.CopyTo($ms); return ,$ms.ToArray() }
    finally { $s.Dispose(); $ms.Dispose() }
}

function Get-EntryText($Entry) {
    $bytes = Get-EntryBytes $Entry
    return [Text.Encoding]::GetEncoding(28591).GetString($bytes)
}

function Get-EntrySha256($Entry) {
    $s = $Entry.Open()
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($s))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose(); $s.Dispose() }
}

function Get-ClassTreeDigest($Zip) {
    $parts = New-Object System.Collections.Generic.List[string]
    foreach ($e in $Zip.Entries) {
        if ($e.FullName -like 'BOOT-INF/classes/*.class') {
            $parts.Add($e.FullName + '=' + (Get-EntrySha256 $e))
        }
    }
    $parts.Sort([StringComparer]::Ordinal)
    $text = [Text.Encoding]::UTF8.GetBytes(($parts -join "`n"))
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($text))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

$inspectJson = (& docker image inspect $Image --format '{{json .}}' 2>$null)
if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($inspectJson)) { throw "docker image inspect failed for $Image" }
$inspect = $inspectJson | ConvertFrom-Json

$tag = [Guid]::NewGuid().ToString('N').Substring(0, 12)
$container = "lb-version-audit-$tag"
$tmp = Join-Path $env:TEMP $container
New-Item -ItemType Directory -Force $tmp | Out-Null
$jarPath = Join-Path $tmp 'app.jar'
$apiPath = Join-Path $tmp 'api.jar'
try {
    & docker create --name $container $Image | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "docker create failed for $Image" }
    & docker cp "${container}:/app/app.jar" $jarPath | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "docker cp app.jar failed for $Image" }
    & docker rm $container | Out-Null
    $container = $null

    $jarBytes = [IO.File]::ReadAllBytes($jarPath)
    $jarSha = Get-Sha256Hex $jarBytes
    $zip = [IO.Compression.ZipFile]::OpenRead($jarPath)
    try {
        $classTreeDigest = Get-ClassTreeDigest $zip
        $classCount = @($zip.Entries | Where-Object { $_.FullName -like 'BOOT-INF/classes/*.class' }).Count
        $has = @{}
        foreach ($name in @(
            'com/sportverify/leaderboard/mapper/SportRecordMapper.class',
            'com/sportverify/leaderboard/service/LeaderboardSourceSync.class',
            'com/sportverify/leaderboard/mapper/LeaderboardSourceMapper.class',
            'com/sportverify/leaderboard/service/SegmentEffortService.class',
            'com/sportverify/leaderboard/mapper/SegmentEffortMapper.class',
            'com/sportverify/leaderboard/service/LeaderboardService.class',
            'com/sportverify/leaderboard/mapper/LeaderboardContributionMapper.class',
            'com/sportverify/leaderboard/mq/LeaderboardEventConsumer.class',
            'com/sportverify/leaderboard/controller/LeaderboardController.class'
        )) { $has[$name] = ($null -ne $zip.GetEntry("BOOT-INF/classes/$name")) }

        $allServiceText = ''
        foreach ($e in $zip.Entries) {
            if ($e.FullName -like 'BOOT-INF/classes/com/sportverify/leaderboard/*.class') {
                $allServiceText += Get-EntryText $e
            }
        }
        $mapperText = if ($has['com/sportverify/leaderboard/mapper/SportRecordMapper.class']) { Get-EntryText ($zip.GetEntry('BOOT-INF/classes/com/sportverify/leaderboard/mapper/SportRecordMapper.class')) } else { '' }
        $consumerText = if ($has['com/sportverify/leaderboard/mq/LeaderboardEventConsumer.class']) { Get-EntryText ($zip.GetEntry('BOOT-INF/classes/com/sportverify/leaderboard/mq/LeaderboardEventConsumer.class')) } else { '' }
        $serviceText = if ($has['com/sportverify/leaderboard/service/LeaderboardService.class']) { Get-EntryText ($zip.GetEntry('BOOT-INF/classes/com/sportverify/leaderboard/service/LeaderboardService.class')) } else { '' }
        $sourceSyncText = if ($has['com/sportverify/leaderboard/service/LeaderboardSourceSync.class']) { Get-EntryText ($zip.GetEntry('BOOT-INF/classes/com/sportverify/leaderboard/service/LeaderboardSourceSync.class')) } else { '' }
        $contributionMapperText = if ($has['com/sportverify/leaderboard/mapper/LeaderboardContributionMapper.class']) { Get-EntryText ($zip.GetEntry('BOOT-INF/classes/com/sportverify/leaderboard/mapper/LeaderboardContributionMapper.class')) } else { '' }
        $sourceMapperText = if ($has['com/sportverify/leaderboard/mapper/LeaderboardSourceMapper.class']) { Get-EntryText ($zip.GetEntry('BOOT-INF/classes/com/sportverify/leaderboard/mapper/LeaderboardSourceMapper.class')) } else { '' }

        $features = [ordered]@{
            verifiedDistanceCoalesce = ($has['com/sportverify/leaderboard/mapper/SportRecordMapper.class'] -and $mapperText.Contains('verified_distance_km') -and $mapperText.Contains('COALESCE'))
            versionEventStatusTag = $allServiceText.Contains('RECORD_STATUS_CHANGED')
            versionEventVisibilityTag = $allServiceText.Contains('RECORD_VISIBILITY_CHANGED')
            versionEventClubTag = $allServiceText.Contains('CLUB_CONTRIBUTION_CHANGED')
            projectionSourceSync = $has['com/sportverify/leaderboard/service/LeaderboardSourceSync.class']
            projectionOrphanScan = ($has['com/sportverify/leaderboard/mapper/LeaderboardSourceMapper.class'] -and $sourceMapperText.Contains('(JII)Ljava/util/List;'))
            segmentEffort = ($has['com/sportverify/leaderboard/service/SegmentEffortService.class'] -and $has['com/sportverify/leaderboard/mapper/SegmentEffortMapper.class'] -and $allServiceText.Contains('leaderboard_segment_effort'))
            reconcileIneligibleContributions = $allServiceText.Contains('reconcileIneligibleContributions')
            eligibilityCheckedReversal = $contributionMapperText.Contains('reverseIfIneligible')
            visibilityEligibleReversal = ($serviceText.Contains('getVisibility') -and $contributionMapperText.Contains('visibility'))
            clubVisibilityEligibleProjection = ($sourceSyncText.Contains('getVisibility') -and $sourceSyncText.Contains('deleteClub'))
            segmentVersionedRead = ($serviceText.Contains('(Ljava/lang/Long;Ljava/lang/Integer;Ljava/lang/Long;)') -and $has['com/sportverify/leaderboard/service/SegmentEffortService.class'])
            consumerCallsUnconditionalRollback = $consumerText.Contains('rollbackOnRejected')
            clubNameRefresh = $serviceText.Contains('refreshClubNames')
        }

        $apiEntry = $zip.GetEntry('BOOT-INF/lib/sport-verify-api-0.1.0-SNAPSHOT.jar')
        $api = $null
        if ($null -ne $apiEntry) {
            [IO.Compression.ZipFileExtensions]::ExtractToFile($apiEntry, $apiPath, $true)
            $apiBytes = [IO.File]::ReadAllBytes($apiPath)
            $apiZip = [IO.Compression.ZipFile]::OpenRead($apiPath)
            try {
                $apiParts = New-Object System.Collections.Generic.List[string]
                foreach ($e in $apiZip.Entries) {
                    if ($e.FullName -like '*.class') { $apiParts.Add($e.FullName + '=' + (Get-EntrySha256 $e)) }
                }
                $apiParts.Sort([StringComparer]::Ordinal)
                $apiDigest = Get-Sha256Hex ([Text.Encoding]::UTF8.GetBytes(($apiParts -join "`n")))
                $api = [ordered]@{
                    jarSha256 = Get-Sha256Hex $apiBytes
                    classTreeDigest = $apiDigest
                    hasRecordStatusChanged = ($null -ne $apiZip.GetEntry('com/sportverify/api/event/RecordStatusChanged.class'))
                    hasLeaderboardRecordSource = ($null -ne $apiZip.GetEntry('com/sportverify/api/record/dto/LeaderboardRecordSource.class'))
                    hasSegmentMatchApi = ($null -ne $apiZip.GetEntry('com/sportverify/api/mapmatch/SegmentMatchApi.class'))
                }
            }
            finally { $apiZip.Dispose() }
        }
    }
    finally { $zip.Dispose() }

    $result = [ordered]@{
        checkedAt = (Get-Date).ToString('yyyy-MM-ddTHH:mm:ssK')
        requestedImage = $Image
        imageId = $inspect.Id
        repoDigests = @($inspect.RepoDigests)
        repoTags = @($inspect.RepoTags)
        created = $inspect.Created
        architecture = $inspect.Architecture
        os = $inspect.Os
        labels = $inspect.Config.Labels
        jarSha256 = $jarSha
        classTreeDigest = $classTreeDigest
        classCount = $classCount
        api = $api
        features = $features
    }
    $json = $result | ConvertTo-Json -Depth 8
    if ($OutFile) {
        $dir = Split-Path -Parent $OutFile
        if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Force $dir | Out-Null }
        $json | Set-Content -Encoding UTF8 $OutFile
    }
    Write-Output $json
}
finally {
    if ($container) { & docker rm -f $container 2>$null | Out-Null }
    if (Test-Path $tmp) { Remove-Item -Force -Recurse $tmp -ErrorAction SilentlyContinue }
}
