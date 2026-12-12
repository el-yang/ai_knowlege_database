<#
.SYNOPSIS
    上传链缓存命中实验：同一文件上传两次，冷缓存 / 热缓存各一次。

.DESCRIPTION
    观测点：FileUploadService 输出的 event=upload_done 汇总行。
      冷缓存（Redis 无 key） → cacheHits=0，avgMissMs 接近 Ollama 单次延迟
      热缓存（key 已存在）   → cacheHits=chunks，avgMissMs=0.00

    默认用 scripts/mapreduce-osdi04.pdf（PDFBox 抽取结果是确定性的，
    同一文件重复上传必然得到同一批 chunk 与同一批 SHA-256，
    所以冷/热的唯一变量就是 Redis 里有没有 embedding:* 这个 key）。

.PARAMETER File
    待上传文件，默认 scripts/mapreduce-osdi04.pdf。

.PARAMETER Token
    登录令牌。也可用环境变量 TOKEN。
    获取：curl.exe -s -X POST http://localhost:8080/api/auth/login `
            -H "Content-Type: application/json" `
            -d '{\"username\":\"<user>\",\"password\":\"<pass>\"}'

.PARAMETER KbId
    知识库 ID，默认 1（接口参数 knowledgeBaseId）。

.PARAMETER LogFile
    app.log 路径，默认 <当前目录>/logs/app.log。应用跑在容器里时需在容器内查看。

.PARAMETER Mode
    Both（默认）= 先清缓存跑冷、再跑热做对照；
    Cold = 只清缓存并跑一次，专门观察未命中；
    Hot  = 不清缓存，只跑一次，观察命中（也可用于「部分命中」验证）。

.EXAMPLE
    $env:TOKEN = '<token>'
    .\scripts\upload-cache-experiment.ps1

.EXAMPLE
    .\scripts\upload-cache-experiment.ps1 -Token '<token>' -File .\scripts\mapreduce-osdi04.pdf
#>

#Requires -Version 5.1
[CmdletBinding()]
param(
    [string]$File,
    [string]$BaseUrl = 'http://localhost:8080',
    [int]$KbId = 1,
    [string]$Token = $env:TOKEN,
    [string]$LogFile,
    [ValidateSet('Both', 'Cold', 'Hot')]
    [string]$Mode = 'Both',
    [string]$RedisContainer = 'ai-kb-redis'
)

$ErrorActionPreference = 'Stop'
# 说明：curl.exe 输出的 UTF-8 中文会被按控制台代码页（gb2312）误解码，
# 因此只在调用 curl 的那一小段临时切到 UTF-8，见 Invoke-CurlUtf8；
# 脚本自身的提示语保持控制台默认编码，避免依赖终端能否切 65001。
# 注意：PS 5.1 在 param() 默认值求值时 $PSScriptRoot 还是空的，必须放到脚本体里解析
if (-not $File) { $File = Join-Path $PSScriptRoot 'mapreduce-osdi04.pdf' }
if (-not $LogFile) { $LogFile = Join-Path (Get-Location).Path 'logs/app.log' }

function Stop-Experiment {
    param([string]$Message)
    Write-Host "ERROR: $Message" -ForegroundColor Red
    exit 1
}

# ---------- 前置检查 ----------
if (-not (Test-Path -LiteralPath $File)) { Stop-Experiment "文件不存在：$File" }
$FilePath = (Resolve-Path -LiteralPath $File).Path
$FileSize = (Get-Item -LiteralPath $FilePath).Length

if (-not $Token) { Stop-Experiment '缺少 Token：用 -Token 传入，或先设置环境变量 TOKEN' }
if (-not (Test-Path -LiteralPath $LogFile)) {
    Stop-Experiment "找不到日志文件 $LogFile（确认应用已启动，且当前目录是项目根；容器内路径为 /app/logs/app.log）"
}
# PowerShell 5.1 里 curl 是 Invoke-WebRequest 的别名，必须显式用 curl.exe
if (-not (Get-Command curl.exe -ErrorAction SilentlyContinue)) {
    Stop-Experiment '找不到 curl.exe（Windows 10 1803+ 自带），无法发起 multipart 上传'
}

# ---------- Redis 访问方式：本机 redis-cli 优先，否则借 docker 容器 ----------
$script:UseDockerRedis = $false
if (Get-Command redis-cli -ErrorAction SilentlyContinue) {
    Write-Verbose '使用本机 redis-cli'
} else {
    $running = @(& docker ps --format '{{.Names}}' 2>$null)
    if ($running -contains $RedisContainer) {
        $script:UseDockerRedis = $true
        Write-Verbose "使用 docker exec $RedisContainer redis-cli"
    } else {
        Stop-Experiment "既没有本机 redis-cli，也找不到运行中的容器 $RedisContainer"
    }
}

function Invoke-Redis {
    param([string[]]$Arguments)
    if ($script:UseDockerRedis) {
        & docker exec -i $RedisContainer redis-cli @Arguments
    } else {
        & redis-cli @Arguments
    }
}

function Get-EmbeddingKeyCount {
    @(Invoke-Redis @('--scan', '--pattern', 'embedding:*')).Count
}

function Clear-EmbeddingCache {
    $before = Get-EmbeddingKeyCount
    if ($before -gt 0) {
        $keys = @(Invoke-Redis @('--scan', '--pattern', 'embedding:*'))
        # 分批 DEL，避免单条命令过长
        for ($i = 0; $i -lt $keys.Count; $i += 200) {
            $last = [Math]::Min($i + 199, $keys.Count - 1)
            $batch = $keys[$i..$last]
            Invoke-Redis (@('DEL') + $batch) | Out-Null
        }
    }
    Write-Host ("cache: embedding:* keys {0} -> {1}" -f $before, (Get-EmbeddingKeyCount))
}

# ---------- 汇总行字段提取 ----------
function Get-LogField {
    param([string]$Text, [string]$Name)
    # 用 (^|\s) 边界，避免编号相近的字段互相误匹配（如 embedMs 与 missEmbedMs）
    $m = [regex]::Match($Text, '(?:^|\s)' + [regex]::Escape($Name) + '=(\S+)')
    if ($m.Success) { $m.Groups[1].Value } else { '' }
}

# 清理缓存前先验 token：token 失效时若已清缓存，等于白毁掉热缓存
function Test-UploadToken {
    try {
        $me = Invoke-RestMethod -Method Get -Uri "$BaseUrl/api/auth/me" `
            -Headers @{ Authorization = "Bearer $Token" } -TimeoutSec 15 -ErrorAction Stop
        Write-Host ("token: OK userId={0} username={1}" -f $me.userId, $me.username)
    } catch {
        $hint = "TOKEN 无效或已过期（GET /api/auth/me 校验失败）。本次未清理任何缓存。`n" +
                "  重新登录后把 token 传入：`n" +
                "    `$r = Invoke-RestMethod -Method Post -Uri $BaseUrl/api/auth/login " +
                "-ContentType 'application/json' -Body (@{username='<user>';password='<pass>'} | ConvertTo-Json)`n" +
                "    `$env:TOKEN = `$r.token"
        Stop-Experiment $hint
    }
}

# curl.exe 的 stdout 是 UTF-8；只在这一次调用期间切到 UTF-8 解码，结束后还原
function Invoke-CurlUtf8 {
    param([string[]]$Arguments)
    $prev = [Console]::OutputEncoding
    try {
        [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
        return (& curl.exe @Arguments)
    } finally {
        [Console]::OutputEncoding = $prev
    }
}

function Invoke-Upload {
    $form = 'file=@{0}' -f ('"' + $FilePath + '"')
    $raw = Invoke-CurlUtf8 @(
        '-sS', '--max-time', '600',
        '-X', 'POST', "$BaseUrl/api/files/upload?knowledgeBaseId=$KbId",
        '-H', "Authorization: Bearer $Token",
        '-F', $form,
        '-w', '\nHTTP=%{http_code} total=%{time_total}s'
    )

    $lines = @($raw -split "`r?`n" | Where-Object { $_ -ne '' })
    if ($lines.Count -lt 2) { Stop-Experiment "上传无有效响应：$raw" }

    $statusLine = $lines[-1]
    $body = ($lines[0..($lines.Count - 2)] -join '')

    Write-Host $statusLine
    if ($statusLine -match 'HTTP=401') {
        Stop-Experiment "TOKEN 已失效（HTTP 401），响应：$body"
    }
    if ($statusLine -notmatch 'HTTP=2\d\d') { Stop-Experiment "上传失败，响应：$body" }
    return $body
}

function Invoke-Run {
    param([string]$Label)

    $body = Invoke-Upload
    $fileId = (ConvertFrom-Json $body).fileId
    if (-not $fileId) { Stop-Experiment "响应里没有 fileId：$body" }

    $line = Select-String -LiteralPath $LogFile -Pattern "event=upload_done fileId=$fileId " |
            Select-Object -Last 1
    if (-not $line) {
        Stop-Experiment "日志里没有 fileId=$fileId 的汇总行（检查 $LogFile 与 root 级别）"
    }

    $text = $line.Line
    $summary = '{0} fileId={1} chunks={2} embedCalls={3} cacheHits={4} embedMs={5} avgEmbedMs={6} avgMissMs={7} totalMs={8}' -f `
        $Label, $fileId,
        (Get-LogField $text 'chunks'),
        (Get-LogField $text 'embedCalls'),
        (Get-LogField $text 'cacheHits'),
        (Get-LogField $text 'embedMs'),
        (Get-LogField $text 'avgEmbedMs'),
        (Get-LogField $text 'avgMissMs'),
        (Get-LogField $text 'totalMs')
    Write-Host $summary
    return $summary
}

# ---------- 执行 ----------
Write-Host ("file={0} size={1}B base={2} kb={3} mode={4}" -f $FilePath, $FileSize, $BaseUrl, $KbId, $Mode)
Test-UploadToken

$cold = $null
$hot = $null

if ($Mode -ne 'Hot') {
    Write-Host '冷跑前删除所有 embedding:* key（只删该前缀，不 FLUSHDB）'
    Clear-EmbeddingCache
    $cold = Invoke-Run 'run=COLD'
}
if ($Mode -ne 'Cold') {
    $hot = Invoke-Run 'run=HOT '
}

# ---------- 判定 ----------
Write-Host "`n-- verdict --"
if ($cold) {
    $coldHits = [int](Get-LogField $cold 'cacheHits')
    if ($coldHits -eq 0) {
        Write-Host 'cold: PASS (cacheHits=0，全部回源)' -ForegroundColor Green
    } else {
        Write-Host ("cold: CHECK (cacheHits={0}；PDF 内部存在重复段落时属正常去重，不是缺陷)" -f $coldHits) -ForegroundColor Yellow
    }
}
if ($hot) {
    $hotHits = [int](Get-LogField $hot 'cacheHits')
    $hotCalls = [int](Get-LogField $hot 'embedCalls')
    if ($hotCalls -gt 0 -and $hotHits -eq $hotCalls) {
        Write-Host ("hot : PASS ({0}/{1} 全部命中)" -f $hotHits, $hotCalls) -ForegroundColor Green
    } else {
        Write-Host ("hot : CHECK (cacheHits={0} / embedCalls={1}；做部分命中验证时，差值应等于你删掉的 key 数)" -f $hotHits, $hotCalls) -ForegroundColor Yellow
    }
}

if ($cold) {
    $coldCalls = [int](Get-LogField $cold 'embedCalls')
    Write-Host ("`n提示：首次回源若包含 Ollama 模型冷加载，avgMissMs 会明显偏大；" +
                "正式测量前先预热一次再清缓存。冷跑 {0} 个 chunk 预计耗时 {1}s 量级。" -f
                $coldCalls, [Math]::Round($coldCalls * 0.5))
}

