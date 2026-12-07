param(
    [ValidateSet("all", "api", "frontend")]
    [string]$Only = "all",
    [string]$DockerUser = "bimacakra30"
)

$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
Push-Location $RepoRoot

try {
    # Pastikan Docker Desktop sudah aktif
    docker info *> $null
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] Docker Desktop belum aktif. Buka Docker Desktop dulu lalu jalankan ulang script ini." -ForegroundColor Red
        exit 1
    }

    $ShortSha = $null
    if (Get-Command git -ErrorAction SilentlyContinue) {
        $shaOut = git rev-parse --short=7 HEAD 2>$null
        if ($LASTEXITCODE -eq 0 -and $shaOut) {
            $ShortSha = $shaOut.Trim()
        }
    }

    function Build-And-Push {
        param(
            [string]$Name,
            [string]$ContextDir
        )

        $LatestTag = "$DockerUser/${Name}:latest"
        $Tags = @("-t", $LatestTag)
        if ($ShortSha) {
            $ShaTag = "$DockerUser/${Name}:sha-$ShortSha"
            $Tags += @("-t", $ShaTag)
        }

        Write-Host ""
        Write-Host "==> Building $LatestTag (linux/amd64)..." -ForegroundColor Cyan
        docker build --platform linux/amd64 @Tags $ContextDir
        if ($LASTEXITCODE -ne 0) {
            throw "Build $Name gagal (exit code $LASTEXITCODE)"
        }

        Write-Host "==> Pushing $LatestTag..." -ForegroundColor Cyan
        docker push $LatestTag
        if ($LASTEXITCODE -ne 0) {
            throw "Push $LatestTag gagal. Pastikan sudah menjalankan: docker login"
        }

        if ($ShortSha) {
            Write-Host "==> Pushing $ShaTag..." -ForegroundColor Cyan
            docker push $ShaTag
            if ($LASTEXITCODE -ne 0) {
                throw "Push $ShaTag gagal (exit code $LASTEXITCODE)"
            }
        }
    }

    if ($Only -eq "all" -or $Only -eq "api") {
        Build-And-Push -Name "cekbar-api" -ContextDir "./cekbar-api"
    }
    if ($Only -eq "all" -or $Only -eq "frontend") {
        Build-And-Push -Name "cekbar-frontend" -ContextDir "./cekbar-frontend"
    }

    Write-Host ""
    Write-Host "[OK] Selesai push ke Docker Hub ($DockerUser)!" -ForegroundColor Green
    Write-Host "Jalankan perintah berikut di VPS NAT:" -ForegroundColor Yellow
    Write-Host "  docker compose -f docker-compose.prod.yml pull"
    Write-Host "  docker compose -f docker-compose.prod.yml up -d"
}
finally {
    Pop-Location
}
