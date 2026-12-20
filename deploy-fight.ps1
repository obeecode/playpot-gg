# Deploys the new FightEscrow (weekly play sessions) to Base Sepolia, then points live.env.ps1 at it.
# Run from the playpot-gg folder:   powershell -ExecutionPolicy Bypass -File .\deploy-fight.ps1
# It asks for the DEPLOYER private key in a hidden prompt. The key is used for this one deploy and is never saved or printed.
# The deployer only needs a little Base Sepolia ETH for gas. It does not own the contract (the referee and arbiter are fixed below).
$ErrorActionPreference = "Continue"   # forge and cast print progress and errors on stderr; we check exit codes ourselves
$repo = $PSScriptRoot
$rpc = "https://sepolia.base.org"
$token = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"     # Circle test USDC, Base Sepolia
$referee = "0xC3Abd6eD23D0b57dCBB0fA0C6F4f45eD745d2DB5"
$arbiter = "0x372a02FC8013013add49aD758eB682926E68750d"
$treasury = "0x25f2c0C83a53B95De574836671bd9aBB3df77c37"

foreach ($tool in "forge", "cast") {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { throw "$tool is not installed or not on PATH. Open the terminal where forge worked before, then run this again." }
}

Write-Host "1/5  Checking that Circle's test USDC accepts our kind of permit signature..."
$out = (cast call $token "permit(address,address,uint256,uint256,bytes)" 0x0000000000000000000000000000000000000001 0x0000000000000000000000000000000000000002 1 99999999999 ("0x" + ("00" * 65)) --rpc-url $rpc 2>&1) | Out-String
Write-Host $out.Trim()
if ($out -match "ECRecover|invalid signature|FiatToken: invalid|signature") { Write-Host "OK: the permit function exists (it refused the fake signature, which is what we want)." -ForegroundColor Green }
elseif ($out -match "function selector was not recognized|function not found|execution reverted\s*$") { throw "This USDC has no permit with a bytes signature. Stop here and tell Claude; do not deploy." }
else { Write-Host "Unexpected answer above. Stop and tell Claude what it says." -ForegroundColor Yellow; throw "unexpected permit check answer" }

Write-Host "2/5  Building and testing the contracts..."
Push-Location (Join-Path $repo "contracts")
forge build --quiet
if ($LASTEXITCODE -ne 0) { Pop-Location; throw "forge build failed" }
forge test --match-contract FightEscrow
if ($LASTEXITCODE -ne 0) { Pop-Location; throw "contract tests failed; not deploying" }

Write-Host "3/5  Deploying. Paste the deployer private key when asked (nothing shows as you paste), then press Enter."
$pk = $null
for ($try = 1; $try -le 3 -and -not $pk; $try++) {
  $sec = Read-Host "Deployer private key (0x + 64 letters/digits)" -AsSecureString
  $cand = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)).Trim()
  if ($cand -notmatch '^0x') { $cand = "0x" + $cand }
  if ($cand -match '^0x[0-9a-fA-F]{64}$') { $pk = $cand }
  elseif ($try -ge 1) { $vis = (Read-Host "The hidden box did not take the paste. Paste it once more here (it WILL show on screen; do not screenshot it, the screen clears after)").Trim()
    if ($vis -notmatch '^0x') { $vis = "0x" + $vis }
    Clear-Host
    if ($vis -match '^0x[0-9a-fA-F]{64}$') { $pk = $vis } }
  if (-not $pk) { Write-Host ("That was not a full key: I got " + ($cand.Length - 2) + " characters, a key has 64 (after the 0x). Nothing was shown or sent. Try again.") -ForegroundColor Yellow }
}
if (-not $pk) { Pop-Location; throw "No valid key entered. Nothing was deployed." }
$deployer = (cast wallet address --private-key $pk 2>$null | Out-String).Trim()
$bal = (cast balance $deployer --rpc-url $rpc --ether 2>$null | Out-String).Trim()
Write-Host "Deployer wallet: $deployer   balance: $bal ETH (Base Sepolia)"
if ([double]$bal -lt 0.0003) { Pop-Location; throw "The deployer wallet needs about 0.0003 Base Sepolia ETH for gas. Send some to $deployer from the Coinbase faucet, wait a minute, and run this again. Nothing was deployed and live.env.ps1 was not changed." }
$env:TOKEN = $token; $env:REFEREE = $referee; $env:ARBITER = $arbiter; $env:TREASURY = $treasury
$env:CHALLENGE_WINDOW = "60"; $env:MATCH_DURATION = "1800"
try {
  $log = (forge script script/DeployFight.s.sol --rpc-url $rpc --private-key $pk --broadcast 2>&1) | Out-String
} finally { $pk = $null; Remove-Item Env:\TOKEN, Env:\REFEREE, Env:\ARBITER, Env:\TREASURY -ErrorAction SilentlyContinue }
Pop-Location
Write-Host $log
$m = [regex]::Match($log, "FIGHT_ESCROW\s*=\s*(0x[0-9a-fA-F]{40})")
if (-not $m.Success) { throw "Could not find the new address in the output above. Tell Claude what it says." }
$addr = $m.Groups[1].Value

Write-Host "4/5  New escrow: $addr"
Write-Host "     Waiting for it to be readable on chain..."
Start-Sleep -Seconds 8
$code = (cast code $addr --rpc-url $rpc 2>$null | Out-String).Trim()
if ($code.Length -lt 20) { throw "The deploy did NOT land (no contract at $addr). live.env.ps1 was not changed. Read the error above (usually not enough ETH) and run this again." }
cast call $addr "MAX_SESSION()(uint256)" --rpc-url $rpc

Write-Host "5/5  Pointing live.env.ps1 at it..."
$envFile = Join-Path $repo "live.env.ps1"
if (-not (Test-Path $envFile)) { throw "live.env.ps1 not found. Run .\start-fight.ps1 once first." }
$lines = Get-Content $envFile | Where-Object { $_ -notmatch '^\s*\$env:FIGHT_ESCROW\s*=' }
$lines += "`$env:FIGHT_ESCROW = `"$addr`""
$lines | Set-Content -Path $envFile -Encoding ASCII
Write-Host ""
Write-Host "Done. New FightEscrow: $addr" -ForegroundColor Green
Write-Host "Tell Claude this address (it is public) so the deployment file and docs get updated, then run .\start-fight.ps1"
