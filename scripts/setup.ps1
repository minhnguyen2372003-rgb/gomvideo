# Cài và cập nhật các công cụ GomVideo cần vào thư mục bin\ (không cần quyền admin).
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$root = Split-Path -Parent $PSScriptRoot
$bin = Join-Path $root 'bin'
New-Item -ItemType Directory -Force $bin | Out-Null

function Get-Download($url, $out) {
    Write-Host "    Đang tải $(Split-Path -Leaf $out) ..."
    Invoke-WebRequest -Uri $url -OutFile $out -UseBasicParsing
}

# 1. Deno: chạy giao diện web, đồng thời là trình chạy JavaScript yt-dlp cần cho YouTube.
$deno = Join-Path $bin 'deno.exe'
if (-not (Test-Path $deno)) {
    Write-Host '[1/3] Cài Deno'
    $zip = Join-Path $bin 'deno.zip'
    Get-Download 'https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip' $zip
    Expand-Archive $zip $bin -Force
    Remove-Item $zip
} else {
    Write-Host '[1/3] Deno: đã có'
}

# 2. yt-dlp: bộ tải video. Có rồi thì tự cập nhật.
$yt = Join-Path $bin 'yt-dlp.exe'
if (-not (Test-Path $yt)) {
    Write-Host '[2/3] Cài yt-dlp'
    Get-Download 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe' $yt
} else {
    Write-Host '[2/3] yt-dlp: kiểm tra bản mới ...'
    try {
        $ErrorActionPreference = 'Continue'
        $out = & $yt -U 2>&1 | ForEach-Object { "$_" }
        Write-Host "    $($out | Select-Object -Last 1)"
    } catch {
        Write-Host '    Không kiểm tra được (có thể đang offline), dùng bản hiện có.'
    } finally {
        $ErrorActionPreference = 'Stop'
    }
}

# 3. ffmpeg: ghép hình với tiếng, chuyển MP3. Dùng bản có sẵn trên máy nếu có.
$hasFfmpeg = (Get-Command ffmpeg -ErrorAction SilentlyContinue) -or (Test-Path (Join-Path $bin 'ffmpeg.exe'))
if ($hasFfmpeg) {
    Write-Host '[3/3] ffmpeg: đã có'
} else {
    Write-Host '[3/3] Cài ffmpeg (khoảng 150 MB, chỉ tải một lần)'
    $zip = Join-Path $bin 'ffmpeg.zip'
    Get-Download 'https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip' $zip
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($zip)
    try {
        foreach ($e in $archive.Entries) {
            if ($e.Name -in @('ffmpeg.exe', 'ffprobe.exe')) {
                [IO.Compression.ZipFileExtensions]::ExtractToFile($e, (Join-Path $bin $e.Name), $true)
            }
        }
    } finally { $archive.Dispose() }
    Remove-Item $zip
}
