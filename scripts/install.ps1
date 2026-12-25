# 8gent Code installer for Windows (Windows PowerShell 5.1 and PowerShell 7).
#
#   irm https://raw.githubusercontent.com/8gi-foundation/8gent-code/main/scripts/install.ps1 | iex
#
# Downloads the self-contained 8gent.exe from the newest GitHub release that
# carries it, installs it to %LOCALAPPDATA%\Programs\8gent\bin and puts that
# folder first on your user PATH. No Bun, Node, npm or admin rights needed.
# The macOS and Linux counterpart is scripts/install.sh.
#
# Our own server comes first: it serves the release as static files
# (EIGHT_DOWNLOAD_BASE, default https://downloads.8gi.org/8gent), so a fresh
# install does not need GitHub at all. It names the version in <base>/stable,
# lists the artifacts with their SHA256 in <base>/stable.json and serves them
# under <base>/releases/v<version>/. When that server cannot deliver a
# release at all, the GitHub path below takes over. A release that cannot be
# authenticated, and a SHA256 that does not match, are the failures that
# never fall back: an artifact that does not match its signed checksum is
# never installed.
#
# Trust chain, in order; any failure stops the install with nothing changed:
#   1. Only https, only github.com release downloads, and every redirect hop
#      checked against GitHub's download hosts. The own server is ours
#      (https, or http://127.0.0.1 for tests).
#   2. SHA256SUMS is signed with the release signing key embedded below
#      (minisign). Once a key is embedded the signature is REQUIRED: it is
#      checked with minisign.exe from PATH, or else with minisign 0.12
#      downloaded from github.com/jedisct1/minisign and pinned by the SHA256
#      below. EIGHT_ALLOW_UNVERIFIED=1 is the explicit opt-out.
#   3. The exe is checked against GitHub's build provenance attestation
#      (signed by release-binaries.yml for this tag) with `gh attestation
#      verify` when the GitHub CLI is installed and signed in.
#   4. The exe's SHA256 must match SHA256SUMS, and its own --version must name
#      the release, before it replaces anything.
#
# From our own server the release is authenticated the same way: once a key
# is embedded, SHA256SUMS and SHA256SUMS.minisig must both be there, the
# signature must verify, and the digest the signed sums carry must be the
# digest of the bytes that were downloaded and the digest the manifest names.
# A release that cannot be authenticated stops the install: nothing is
# installed, and the GitHub fallback is not used either. The channel's
# manifest and checksums are served by the host that serves the bytes, so
# without a key the channel is refused rather than trusted:
# EIGHT_ALLOW_UNSIGNED_CHANNEL=1 is the named, loud exception, and the
# install says so every time. The GitHub attestation covers the GitHub path
# only.
#
# Settings (environment variables, all optional):
#   EIGHT_VERSION           install this version (0.20.0 or v0.20.0) instead of the newest
#   EIGHT_INSTALL_DIR       where 8gent.exe goes
#   EIGHT_REPO              GitHub owner/repo (default: 8gi-foundation/8gent-code)
#   EIGHT_RELEASES_URL      the releases list (https, or http://127.0.0.1 for tests)
#   EIGHT_DOWNLOAD_BASE     our own download server (default: https://downloads.8gi.org/8gent)
#   EIGHT_NO_MODIFY_PATH    1 = leave your PATH alone
#   EIGHT_ALLOW_UNVERIFIED  1 = continue when a release key exists but no minisign can run
#   EIGHT_ALLOW_UNSIGNED_CHANNEL 1 = accept a channel release with no signature (checksum only; loud, off by default)
#
# It never replaces a newer 8gent with an older one unless EIGHT_VERSION asks
# for that version by name.

# Release signing key (minisign public key, base64). Kept identical to
# scripts/release-signing.pub by scripts/lib/install-sh.test.ts; see that file.
$EightSigningKey = 'RWTQHPqt5Y+jFR/OtejKOM8w3IZ2b75Uvc3me6DeOWtm75S49k/U5Qp/'

# Pinned signature verifier, used only when minisign is not on PATH: release
# 0.12 of github.com/jedisct1/minisign, checked against jedisct1's published
# signature when pinned.
$EightMinisignVersion = '0.12'
$EightMinisignWinSha256 = '37b600344e20c19314b2e82813db2bfdcc408b77b876f7727889dbd46d539479'

function Install-Eight {
	$ErrorActionPreference = 'Stop'
	$ProgressPreference = 'SilentlyContinue'
	# Windows PowerShell 5.1 may default to TLS 1.0, which GitHub refuses.
	try {
		[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
	} catch {}

	$repo = if ($env:EIGHT_REPO) { $env:EIGHT_REPO } else { '8gi-foundation/8gent-code' }
	$releasesUrl = if ($env:EIGHT_RELEASES_URL) { $env:EIGHT_RELEASES_URL } else { "https://api.github.com/repos/$repo/releases?per_page=100" }
	$installDir = if ($env:EIGHT_INSTALL_DIR) { $env:EIGHT_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'Programs\8gent\bin' }
	$want = if ($env:EIGHT_VERSION) { $env:EIGHT_VERSION.TrimStart('v') } else { '' }

	$local = $false
	if ($releasesUrl -match '^http://127\.0\.0\.1[:/]') { $local = $true }
	elseif ($releasesUrl -notmatch '^https://') { throw "EIGHT_RELEASES_URL must be https (or http://127.0.0.1 for tests): $releasesUrl" }
	# Our own download server, asked before GitHub. A local test run uses it
	# only when EIGHT_DOWNLOAD_BASE says where it is, so the tests never reach
	# the network.
	$downloadBase = ''
	if ($env:EIGHT_DOWNLOAD_BASE) { $downloadBase = $env:EIGHT_DOWNLOAD_BASE.TrimEnd('/') }
	elseif (-not $local) { $downloadBase = 'https://downloads.8gi.org/8gent' }
	# The release key for a source. A remote source trusts only the embedded
	# key: a test key in the environment must never be able to downgrade a
	# real install. A local source - a test server on this machine - may be
	# given a test key instead, and without one it has no key at all.
	$key = if ($local) { $env:EIGHT_TEST_SIGNING_KEY } else { $EightSigningKey }
	if (-not $key) { $key = '' }
	# The channel's own source gets its own key: our own server is remote in a
	# real install, so it trusts only the embedded one.
	$channelKey = if ($downloadBase -match '^http://127\.0\.0\.1[:/]') { $env:EIGHT_TEST_SIGNING_KEY } else { $EightSigningKey }
	if (-not $channelKey) { $channelKey = '' }

	function Test-EightUrl([string]$url, [string]$kind) {
		$isLocal = ($url -match '^http://127\.0\.0\.1[:/]')
		if ($kind -eq 'channel' -or $kind -eq 'channel-hop') {
			# Our own server: https, or 127.0.0.1 in a test run.
			if ($isLocal) { return $true }
			return $url.StartsWith('https://', [StringComparison]::Ordinal)
		}
		if ($kind -eq 'verifier') {
			if ($local -and $isLocal) { return $true }
			return $url.StartsWith('https://github.com/jedisct1/minisign/releases/download/', [StringComparison]::Ordinal)
		}
		if ($kind -eq 'verifier-hop') {
			if ($local -and $isLocal) { return $true }
			$kind = 'hop'
		} elseif ($local) {
			return $isLocal
		}
		if ($url -notmatch '^https://') { return $false }
		if ($kind -eq 'list') { return $true }
		if ($kind -eq 'asset') { return $url.StartsWith("https://github.com/$repo/releases/download/", [StringComparison]::Ordinal) }
		$h = ([Uri]$url).Host.ToLowerInvariant()
		return @('github.com', 'api.github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com') -contains $h
	}

	# Download $url to $outFile, following at most 5 redirects, each one checked.
	function Get-EightFile([string]$url, [string]$outFile, [string]$kind) {
		if (-not (Test-EightUrl $url $kind)) { throw "Refusing to download from $url" }
		for ($hop = 0; $hop -le 5; $hop++) {
			$req = [System.Net.HttpWebRequest]::Create($url)
			$req.AllowAutoRedirect = $false
			$req.UserAgent = '8gent-installer'
			$req.Accept = if ($kind -eq 'list') { 'application/vnd.github+json' } else { 'application/octet-stream' }
			# Optional token (CI smoke only), first hop of the release list on api.github.com only.
			if ($kind -eq 'list' -and $hop -eq 0 -and $env:EIGHT_INSTALL_GITHUB_TOKEN -and ([Uri]$url).Host -eq 'api.github.com') {
				$req.Headers.Add('Authorization', "Bearer $env:EIGHT_INSTALL_GITHUB_TOKEN")
			}
			$resp = $null
			try {
				$resp = $req.GetResponse()
			} catch [System.Net.WebException] {
				$resp = $_.Exception.Response
				if (-not $resp) { throw "Download failed: $url ($($_.Exception.Message))" }
			}
			try {
				$code = [int]$resp.StatusCode
				if ($code -ge 300 -and $code -lt 400) {
					$next = (New-Object Uri ([Uri]$url), ([string]$resp.Headers['Location'])).AbsoluteUri
					$hopKind = if ($kind -eq 'verifier') { 'verifier-hop' } elseif ($kind -eq 'channel') { 'channel-hop' } else { 'hop' }
					if (-not (Test-EightUrl $next $hopKind)) { throw "Refusing a redirect to $next" }
					$url = $next
					continue
				}
				if ($code -ne 200) { throw "Download failed: $url (HTTP $code)" }
				$in = $resp.GetResponseStream()
				$out = [IO.File]::Create($outFile)
				try { $in.CopyTo($out) } finally { $out.Close(); $in.Close() }
				return
			} finally {
				$resp.Close()
			}
		}
		throw "Too many redirects for $url"
	}

	# The HTTP status of a failed download, or 0 when the host never answered.
	# The channel uses it to tell a missing file (a refusal) from an outage
	# (the GitHub fallback takes over).
	function Get-EightHttpStatus([string]$message) {
		if ($message -match '\(HTTP (\d+)\)') { return [int]$Matches[1] }
		return 0
	}

	# Our own server: it serves the release as static files.
	#   <base>/stable                       the current version, one line
	#   <base>/stable.json                  the manifest: the version and, per
	#                                       platform, the artifact's file name
	#                                       and SHA256
	#   <base>/releases/v<version>/<file>   the artifact
	#   <base>/releases/v<version>/SHA256SUMS   the checksums
	#   <base>/releases/v<version>/SHA256SUMS.minisig   the signature over them
	# GitHub stays the backup. Returns:
	#   @{ Status = 'ok'; Version; File; Path; Signed }   the artifact, verified
	#       against the manifest (and against the signed sums, when the release
	#       is signed)
	#   @{ Status = 'unavailable' }              the channel cannot deliver one:
	#       the installer falls back to GitHub
	#   @{ Status = 'mismatch'; Message }        the artifact does not match its
	#       manifest: the install stops there, it never falls back
	#   @{ Status = 'refuse'; Message }          the release cannot be
	#       authenticated (no signature, a signature that does not verify, a
	#       signed sum that does not match): the install stops there, it never
	#       falls back either
	function Get-EightChannel([string]$base, [string]$platform, [string]$want) {
		$unavailable = @{ Status = 'unavailable' }
		if (-not (Test-EightUrl "$base/" 'channel')) { return $unavailable }
		$version = $want
		if (-not $version) {
			$stableFile = Join-Path $tmp 'channel-stable'
			try { Get-EightFile "$base/stable" $stableFile 'channel' } catch { return $unavailable }
			$version = (Get-Content -LiteralPath $stableFile -Raw).Trim()
			if ($version -notmatch '^\d+\.\d+\.\d+$') { return $unavailable }
		}
		$manifestFile = Join-Path $tmp 'channel-manifest.json'
		try { Get-EightFile "$base/stable.json" $manifestFile 'channel' } catch { return $unavailable }
		$manifest = Get-Content -LiteralPath $manifestFile -Raw | ConvertFrom-Json
		$manifestVersion = [string]$manifest.version
		if ($want -and $manifestVersion -ne $want) {
			# A pinned version has its own manifest.
			$releaseFile = Join-Path $tmp 'channel-release.json'
			try { Get-EightFile "$base/releases/v$want/release.json" $releaseFile 'channel' } catch { return $unavailable }
			$manifest = Get-Content -LiteralPath $releaseFile -Raw | ConvertFrom-Json
			$manifestVersion = [string]$manifest.version
		}
		if ($manifestVersion -ne $version) { return $unavailable }
		$entry = $null
		foreach ($a in @($manifest.artifacts)) {
			if ([string]$a.platform -eq $platform) { $entry = $a; break }
		}
		if (-not $entry) {
			# A manifest may also map the platform to its entry.
			$prop = $manifest.artifacts.PSObject.Properties[$platform]
			if ($prop) { $entry = $prop.Value }
		}
		if (-not $entry) { return $unavailable }
		$file = [string]$entry.file
		$sha = ([string]$entry.sha256).ToLower()
		# A file name is a name, never a path.
		if (-not $file -or $file -match '[/\\]' -or $file -match '^\.') { return $unavailable }
		if ($sha -notmatch '^[0-9a-f]{64}$') { return $unavailable }
		$out = Join-Path $tmp $file
		$signed = $false
		if ($channelKey) {
			# A signed release: the signed sums are the authority. They are
			# read - and their signature checked - before the artifact is
			# fetched: a release the channel cannot prove is refused before a
			# single byte of it is downloaded. The manifest is checked against
			# them, never the other way round, and nothing is installed when
			# they do not agree.
			$sumsFile = Join-Path $tmp 'channel-SHA256SUMS'
			try { Get-EightFile "$base/releases/v$version/SHA256SUMS" $sumsFile 'channel' } catch {
				# The host answered and did not deliver the file: that is a
				# refusal. A host that never answered is an outage, and an
				# outage falls back to GitHub.
				$status = Get-EightHttpStatus $_.Exception.Message
				if ($status -eq 404 -or $status -eq 403) {
					return @{ Status = 'refuse'; Message = "the release channel at $base has no SHA256SUMS for v$version; refusing an unverified binary; nothing installed" }
				}
				return $unavailable
			}
			$sigFile = Join-Path $tmp 'channel-SHA256SUMS.minisig'
			try { Get-EightFile "$base/releases/v$version/SHA256SUMS.minisig" $sigFile 'channel' } catch {
				$status = Get-EightHttpStatus $_.Exception.Message
				if ($status -eq 404 -or $status -eq 403) {
					return @{ Status = 'refuse'; Message = "the release channel at $base has no SHA256SUMS.minisig for v$version; refusing unsigned checksums; nothing installed" }
				}
				return $unavailable
			}
			$verdict = Test-EightReleaseSignature $sumsFile $sigFile $channelKey
			if ($verdict.Status -eq 'invalid') {
				return @{ Status = 'refuse'; Message = "SHA256SUMS for v$version from $base does not carry a valid release signature; nothing installed" }
			}
			if ($verdict.Status -eq 'no-verifier') {
				return @{ Status = 'refuse'; Message = 'Cannot check the release signature: install minisign and run this again, or set EIGHT_ALLOW_UNVERIFIED=1 to skip it.' }
			}
			$signed = ($verdict.Status -eq 'ok')
			# The signed sums must list our file, and the digest they carry must
			# be the digest of the bytes we downloaded.
			$sums = @{}
			foreach ($line in Get-Content -LiteralPath $sumsFile) {
				if ($line -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') { $sums[$Matches[2].Trim()] = $Matches[1].ToLower() }
			}
			if (-not $sums.ContainsKey($file)) {
				return @{ Status = 'refuse'; Message = "the signed SHA256SUMS for v$version does not list $file; refusing an unverified binary; nothing installed" }
			}
			$signedSha = $sums[$file]
			# The release is proved; only now is the artifact fetched.
			try { Get-EightFile "$base/releases/v$version/$file" $out 'channel' } catch { return $unavailable }
			$actual = (Get-FileHash -LiteralPath $out -Algorithm SHA256).Hash.ToLower()
			if ($signedSha -ne $actual) {
				return @{ Status = 'refuse'; Message = "checksum mismatch for ${file}: the signed SHA256SUMS says $signedSha, the artifact is $actual; nothing installed" }
			}
			if ($signedSha -ne $sha) {
				return @{ Status = 'refuse'; Message = "checksum mismatch for ${file}: the signed SHA256SUMS says $signedSha, the manifest says $sha; nothing installed" }
			}
		} else {
			# No key: the checksums and the bytes come from the same host, so there is nothing to authenticate them
			# with. Refused, not warned about - unless the person asked for the checksum-only path by name.
			if ($env:EIGHT_ALLOW_UNSIGNED_CHANNEL -ne '1') {
				return @{ Status = 'refuse'; Message = "the release channel at $base publishes v$version without a signature this installer can check, and its checksums come from the same host as the artifact; refusing an unauthenticated release; nothing installed. Set EIGHT_ALLOW_UNSIGNED_CHANNEL=1 to accept the checksum only, or embed the release signing key (scripts/release-signing.pub)." }
			}
			try { Get-EightFile "$base/releases/v$version/$file" $out 'channel' } catch { return $unavailable }
			$actual = (Get-FileHash -LiteralPath $out -Algorithm SHA256).Hash.ToLower()
			if ($actual -ne $sha) {
				return @{ Status = 'mismatch'; Message = "checksum mismatch for $file from $base (expected $sha, got $actual); nothing installed" }
			}
			# The checksums, when the channel has them, must agree with the manifest.
			$sumsFile = Join-Path $tmp 'channel-SHA256SUMS'
			try {
				Get-EightFile "$base/releases/v$version/SHA256SUMS" $sumsFile 'channel'
				foreach ($line in Get-Content -LiteralPath $sumsFile) {
					if ($line -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') {
						if ($Matches[2].Trim() -eq $file -and $Matches[1].ToLower() -ne $actual) {
							return @{ Status = 'mismatch'; Message = "checksum mismatch for ${file}: $base/releases/v$version/SHA256SUMS says $($Matches[1]), the manifest says $sha; nothing installed" }
						}
					}
				}
			} catch { }
			# The channel is not signed: say so, plainly.
			Write-Warning 'this release is not signed: only the SHA256 checksum is checked. Install the release signing key to require a signature.'
		}
		# Windows starts an .exe: an artifact without that suffix is copied
		# under one before it is run.
		$run = $out
		if (-not $file.EndsWith('.exe')) {
			$run = "$out.exe"
			Copy-Item -LiteralPath $out -Destination $run
		}
		return @{ Status = 'ok'; Version = $version; File = $file; Path = $run; Signed = $signed }
	}

	# Run a program with a time limit; returns @{ Code; Out }. Never throws on a non-zero exit.
	function Invoke-EightProcess([string]$file, [string[]]$arguments, [int]$seconds) {
		$psi = New-Object System.Diagnostics.ProcessStartInfo
		$psi.FileName = $file
		$psi.Arguments = (($arguments | ForEach-Object { '"' + ($_ -replace '"', '\"') + '"' }) -join ' ')
		$psi.UseShellExecute = $false
		$psi.RedirectStandardOutput = $true
		$psi.RedirectStandardError = $true
		$psi.CreateNoWindow = $true
		try {
			$p = [System.Diagnostics.Process]::Start($psi)
		} catch {
			return @{ Code = -1; Out = ''; Err = '' }
		}
		$outTask = $p.StandardOutput.ReadToEndAsync()
		$errTask = $p.StandardError.ReadToEndAsync()
		if (-not $p.WaitForExit($seconds * 1000)) {
			try { $p.Kill() } catch {}
			return @{ Code = -2; Out = ''; Err = '' }
		}
		$p.WaitForExit()
		return @{ Code = $p.ExitCode; Out = $outTask.Result; Err = $errTask.Result }
	}

	# A minisign to check signatures with: the one on PATH, or else the pinned
	# release, downloaded and checked against its pinned SHA256 before it runs.
	# Empty when the pinned archive holds no binary for this machine. Throws
	# when the download or the pinned checksum fails.
	function Get-EightMinisign([string]$dir) {
		$onPath = Get-Command minisign -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
		if ($onPath) { return $onPath.Source }
		# The pinned verifier: exact release, SHA256 checked before it runs.
		$msZip = "minisign-$EightMinisignVersion-win64.zip"
		$msUrl = "https://github.com/jedisct1/minisign/releases/download/$EightMinisignVersion/$msZip"
		$msSha = $EightMinisignWinSha256
		if ($local -and $env:EIGHT_TEST_MINISIGN_URL) {
			$msUrl = $env:EIGHT_TEST_MINISIGN_URL
			if ($env:EIGHT_TEST_MINISIGN_SHA256) { $msSha = $env:EIGHT_TEST_MINISIGN_SHA256 }
		}
		Write-Host "Fetching the pinned signature verifier (minisign $EightMinisignVersion)..."
		$msFile = Join-Path $dir $msZip
		Get-EightFile $msUrl $msFile 'verifier'
		$gotSha = (Get-FileHash -LiteralPath $msFile -Algorithm SHA256).Hash.ToLower()
		if ($gotSha -ne $msSha) { throw "The downloaded minisign does not match its pinned SHA256 (expected $msSha, got $gotSha). Nothing installed." }
		$msDir = Join-Path $dir 'minisign'
		Expand-Archive -LiteralPath $msFile -DestinationPath $msDir -Force
		$msArch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'aarch64' } else { 'x86_64' }
		$msBin = Join-Path $msDir "minisign-win64\$msArch\minisign.exe"
		if (-not (Test-Path -LiteralPath $msBin)) { return '' }
		return $msBin
	}

	# Check the release signature over a SHA256SUMS file with the release key.
	# Returns:
	#   @{ Status = 'ok' }           the signature verifies
	#   @{ Status = 'invalid' }      it does not verify: nothing may be installed
	#   @{ Status = 'skipped' }      no verifier here, but EIGHT_ALLOW_UNVERIFIED=1
	#                                asked to go on without one
	#   @{ Status = 'no-verifier' }  nothing on this machine can check it
	function Test-EightReleaseSignature([string]$sumsFile, [string]$sigFile, [string]$pubKey) {
		$msBin = ''
		try { $msBin = Get-EightMinisign $tmp } catch { $msBin = '' }
		if ($msBin) {
			$r = Invoke-EightProcess $msBin @('-q', '-V', '-m', $sumsFile, '-x', $sigFile, '-P', $pubKey) 60
			if ($r.Code -ne 0) { return @{ Status = 'invalid' } }
			return @{ Status = 'ok' }
		}
		if ($env:EIGHT_ALLOW_UNVERIFIED -eq '1') {
			Write-Warning 'The release signature was NOT checked (no minisign for this machine), as EIGHT_ALLOW_UNVERIFIED=1 asked.'
			return @{ Status = 'skipped' }
		}
		return @{ Status = 'no-verifier' }
	}

	function Get-EightVersion([string]$exe) {
		if (-not (Test-Path -LiteralPath $exe)) { return $null }
		$r = Invoke-EightProcess $exe @('--version') 15
		if ($r.Code -eq 0 -and $r.Out -match '8gent Code v(\d+\.\d+\.\d+)') { return $Matches[1] }
		return $null
	}

	if (-not [Environment]::Is64BitOperatingSystem) { throw '8gent needs 64-bit Windows.' }
	# x64 runs natively on Intel and AMD and under emulation on Windows on Arm.
	# The baseline build is for CPUs without AVX2; it is tried when x64 will not start.
	$assets = @('8gent-windows-x64.exe', '8gent-windows-x64-baseline.exe')

	$tmp = Join-Path ([IO.Path]::GetTempPath()) ('8gent-install-' + [guid]::NewGuid().ToString('N'))
	New-Item -ItemType Directory -Path $tmp | Out-Null
	try {
		# Our own server first: it serves the release as static files, so a
		# fresh install does not need the GitHub API at all. When it cannot
		# deliver a verified artifact, the GitHub path below takes over.
		$channel = $null
		if ($downloadBase) {
			$res = Get-EightChannel $downloadBase 'windows-x64' $want
			if ($res.Status -eq 'mismatch' -or $res.Status -eq 'refuse') { throw $res.Message }
			if ($res.Status -eq 'ok') {
				$channel = $res
				# One line, and it says only what was checked: a signature that
				# was not checked (EIGHT_ALLOW_UNVERIFIED=1) is not a signature
				# that verifies.
				$line = "8gent v$($channel.Version) is on $downloadBase; its SHA256 matches the manifest"
				if ($channel.Signed) { $line += '; the release signature verifies.' } else { $line += '.' }
				Write-Host $line
			} else {
				Write-Warning "8gent install: $downloadBase did not answer with a usable release; using the GitHub releases instead."
			}
		}

		$version = ''
		if ($channel) {
			# Our own server named the version and holds the artifact.
			$version = $channel.Version
		} else {
			$listFile = Join-Path $tmp 'releases.json'
			# The release list can be rate limited on an unauthenticated runner (#4468):
			# retry transient failures 3 times with 2 s, 4 s, 8 s backoff; the error carries the HTTP status.
			$delay = 2
			for ($attempt = 0; ; $attempt++) {
				try { Get-EightFile $releasesUrl $listFile 'list'; break }
				catch {
					$msg = $_.Exception.Message
					# Only transient answers are retried: a transport error, 403, 429 or 5xx.
					$transient = ($msg -match '^Download failed') -and ((-not ($msg -match '\(HTTP (\d+)\)')) -or ($Matches[1] -in @('403', '429')) -or ([int]$Matches[1] -ge 500))
					if (-not $transient -or $attempt -ge 3) { throw "Could not read the release list at $releasesUrl ($msg)" }
					$sleep = $delay
					if ($local -and $env:EIGHT_TEST_RETRY_DELAY -match '^\d+$') { $sleep = [int]$env:EIGHT_TEST_RETRY_DELAY }
					Start-Sleep -Seconds $sleep
					$delay *= 2
				}
			}
			$releases = Get-Content -LiteralPath $listFile -Raw | ConvertFrom-Json

			# Newest published vX.Y.Z release that carries the x64 exe and SHA256SUMS.
			$candidates = @()
			foreach ($r in @($releases)) {
				if ($r.draft -or $r.prerelease) { continue }
				if (-not ($r.tag_name -match '^v(\d+\.\d+\.\d+)$')) { continue }
				$v = $Matches[1]
				$names = @($r.assets | ForEach-Object { $_.name })
				if (($names -notcontains $assets[0]) -or ($names -notcontains 'SHA256SUMS')) { continue }
				$candidates += [pscustomobject]@{ Version = $v; Release = $r }
			}
			if ($want) {
				$pick = $candidates | Where-Object { $_.Version -eq $want } | Select-Object -First 1
				if (-not $pick) { throw "Release v$want has no $($assets[0]) (see https://github.com/$repo/releases)." }
			} else {
				$pick = $candidates | Sort-Object { [version]$_.Version } -Descending | Select-Object -First 1
				if (-not $pick) { throw "No release carries $($assets[0]) yet (see https://github.com/$repo/releases)." }
			}
			$version = $pick.Version
			function Get-AssetUrl([string]$name) {
				$a = $pick.Release.assets | Where-Object { $_.name -eq $name } | Select-Object -First 1
				if (-not $a) { return $null }
				$u = [string]$a.browser_download_url
				if (-not (Test-EightUrl $u 'asset')) { throw "Refusing a download URL outside $repo's releases: $u" }
				return $u
			}

			# Check the URLs before anything is downloaded.
			foreach ($n in @($assets[0], 'SHA256SUMS')) { [void](Get-AssetUrl $n) }
		}

		$target = Join-Path $installDir '8gent.exe'
		$current = Get-EightVersion $target
		if ($current -and (-not $want) -and (([version]$current) -gt ([version]$version))) {
			Write-Host "8gent v$current is already installed at $target, newer than the newest release v$version. Nothing changed."
			return
		}
		if ($current -eq $version) {
			Write-Host "8gent v$version is already installed at $target."
			return
		}

		$chosen = $null
		if ($channel) {
			# The artifact from our own server is verified against the channel
			# manifest already; the release signature and the GitHub attestation
			# cover the GitHub path only.
			$got = Get-EightVersion $channel.Path
			if ($got -ne $version) { throw "The 8gent v$version from $downloadBase did not start on this machine (reported '$got'). Nothing installed." }
			$chosen = $channel.Path
		} else {
			$sumsFile = Join-Path $tmp 'SHA256SUMS'
			Get-EightFile (Get-AssetUrl 'SHA256SUMS') $sumsFile 'asset'
			if ($key) {
				$sigUrl = Get-AssetUrl 'SHA256SUMS.minisig'
				if (-not $sigUrl) { throw "Release v$version has no SHA256SUMS.minisig; refusing unsigned checksums." }
				$sigFile = Join-Path $tmp 'SHA256SUMS.minisig'
				Get-EightFile $sigUrl $sigFile 'asset'
				$msBin = Get-EightMinisign $tmp
				if ($msBin) {
					$r = Invoke-EightProcess $msBin @('-q', '-V', '-m', $sumsFile, '-x', $sigFile, '-P', $key) 60
					if ($r.Code -ne 0) { throw "SHA256SUMS for v$version does not carry a valid release signature. Nothing installed." }
					Write-Host 'Release signature on SHA256SUMS: verified.'
				} elseif ($env:EIGHT_ALLOW_UNVERIFIED -eq '1') {
					Write-Warning 'The release signature was NOT checked (no minisign for this machine), as EIGHT_ALLOW_UNVERIFIED=1 asked.'
				} else {
					throw 'Cannot check the release signature: install minisign and run this again, or set EIGHT_ALLOW_UNVERIFIED=1 to skip it.'
				}
			} else {
				Write-Warning 'This release has no signing key yet; only the SHA256 checksum (and the GitHub attestation, if gh is signed in) is checked.'
			}
			$sums = @{}
			foreach ($line in Get-Content -LiteralPath $sumsFile) {
				if ($line -match '^([0-9a-fA-F]{64})\s+\*?(.+)$') { $sums[$Matches[2].Trim()] = $Matches[1].ToLower() }
			}
			$gh = Get-Command gh -ErrorAction SilentlyContinue
			$ghReady = $false
			if ($gh) { $ghReady = ((Invoke-EightProcess $gh.Source @('auth', 'status') 30).Code -eq 0) }

			foreach ($name in $assets) {
				$assetUrl = Get-AssetUrl $name
				if (-not $assetUrl) { continue }
				if (-not $sums.ContainsKey($name)) { throw "SHA256SUMS for v$version does not list $name; refusing an unverified download." }
				$file = Join-Path $tmp $name
				Write-Host "Downloading 8gent v$version ($name)..."
				Get-EightFile $assetUrl $file 'asset'
				$actual = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLower()
				if ($actual -ne $sums[$name]) { throw "Checksum mismatch for $name (expected $($sums[$name]), got $actual). Nothing installed." }
				if ($ghReady) {
					# No --source-ref: gh before 2.64 does not have it. Ask for JSON and check the ref here.
					$r = Invoke-EightProcess $gh.Source @('attestation', 'verify', $file, '--repo', $repo, '--signer-workflow', "$repo/.github/workflows/release-binaries.yml", '--format', 'json') 120
					if ($r.Code -ne 0) {
						if ($r.Err -match 'unknown (flag|command)') { throw "The GitHub CLI on this machine cannot verify build attestations the way this installer needs; no verification was run. Nothing installed. Upgrade it (winget upgrade GitHub.cli) and run this again." }
						throw "GitHub build attestation for $name v$version did not verify. Nothing installed. gh said: $($r.Err)"
					}
					$refs = @([regex]::Matches($r.Out, '"sourceRepositoryRef"\s*:\s*"([^"]*)"') | ForEach-Object { $_.Groups[1].Value })
					$seen = ([regex]::Matches($r.Out, '"sourceRepositoryRef"')).Count
					if ($refs.Count -ne $seen) { throw "gh verified $name but a source ref was not a plain string; refusing to trust it. Nothing installed." }
					if ($refs.Count -eq 0) { throw "gh verified $name but reported no source ref; refusing to trust it. Nothing installed." }
					foreach ($ref in $refs) { if ($ref -cne "refs/tags/v$version") { throw "GitHub build attestation for $name was built from $ref, not refs/tags/v$version. Nothing installed." } }
					Write-Host 'GitHub build attestation: verified.'
				}
				$got = Get-EightVersion $file
				if ($got -eq $version) { $chosen = $file; break }
				Write-Host "$name did not start on this machine (reported '$got'); trying the next build."
			}
			if (-not $chosen) { throw "No 8gent v$version build started on this machine. Nothing installed." }
		}

		# Stage beside the target, then rename: a running 8gent.exe cannot be
		# overwritten but can be renamed. Any failure puts the old exe back.
		New-Item -ItemType Directory -Force -Path $installDir | Out-Null
		$staged = Join-Path $installDir ('.8gent.' + [guid]::NewGuid().ToString('N') + '.new')
		Copy-Item -LiteralPath $chosen -Destination $staged
		$old = "$target.old"
		$movedOld = $false
		try {
			if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Force -ErrorAction SilentlyContinue }
			if (Test-Path -LiteralPath $target) {
				if (Test-Path -LiteralPath $old) { $old = "$target.old-" + [guid]::NewGuid().ToString('N') }
				Move-Item -LiteralPath $target -Destination $old
				$movedOld = $true
			}
			Move-Item -LiteralPath $staged -Destination $target
		} catch {
			if ($movedOld -and -not (Test-Path -LiteralPath $target)) { Move-Item -LiteralPath $old -Destination $target }
			Remove-Item -LiteralPath $staged -Force -ErrorAction SilentlyContinue
			throw "Could not replace $target ($($_.Exception.Message)). The previous 8gent is unchanged."
		}
	} finally {
		Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
	}

	Write-Host "Installed 8gent v$version to $target"
	$same = { param($a) $a.TrimEnd('\') -ieq $installDir.TrimEnd('\') }
	if ($env:EIGHT_NO_MODIFY_PATH -ne '1') {
		# First on the user PATH, so an older npm copy in %APPDATA%\npm does not win.
		# Read and written raw as REG_EXPAND_SZ, so entries like %USERPROFILE%\bin
		# keep their variables instead of being frozen to today's values.
		$envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
		try {
			$userPath = [string]$envKey.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
			$parts = @($userPath -split ';' | Where-Object { $_ -and -not (& $same $_) })
			$envKey.SetValue('Path', ((@($installDir) + $parts) -join ';'), [Microsoft.Win32.RegistryValueKind]::ExpandString)
		} finally {
			$envKey.Close()
		}
		# Tell running programs (Explorer, new terminals) that the environment changed.
		[Environment]::SetEnvironmentVariable('EIGHT_INSTALL_PATH_TOUCH', '1', 'User')
		[Environment]::SetEnvironmentVariable('EIGHT_INSTALL_PATH_TOUCH', $null, 'User')
		$env:Path = $installDir + ';' + (($env:Path -split ';' | Where-Object { $_ -and -not (& $same $_) }) -join ';')
		Write-Host "Put $installDir first on your user PATH. New terminals pick it up; this one already has it."
	}
	$found = Get-Command 8gent -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
	if ($found -and ($found.Source -ine $target)) {
		Write-Warning "``8gent`` resolves to $($found.Source), not $target (often an older npm install, or a machine-wide PATH entry)."
		Write-Warning 'Fix: npm uninstall -g @8gi-foundation/8gent-code, then open a new terminal.'
	} elseif (-not $found) {
		Write-Host "$installDir is not on this terminal's PATH (EIGHT_NO_MODIFY_PATH=1). Run it as: & '$target'"
	} else {
		Write-Host 'Run: 8gent'
	}
}

Install-Eight
