# Build mobile/dist first. Requires Python cryptography and an SSH account with sudo.
param([Parameter(Mandatory)][string]$Server)
$ErrorActionPreference='Stop'
Push-Location "$PSScriptRoot/.."
try {
    $info = python android-client/package-ota.py
    if ($LASTEXITCODE) { throw 'Signing failed' }
    $release = $info | ConvertFrom-Json
    $hash = $release.sha256
    $stage = "cyber-arm-pilot/ota-$($release.build)"
    $manifest = (Get-FileHash dist/ota/current.json).Hash.ToLowerInvariant()
    ssh -o StrictHostKeyChecking=yes $Server "mkdir -m700 $stage"
    if ($LASTEXITCODE) { throw 'Staging failed' }
    scp -o StrictHostKeyChecking=yes "dist/ota/$hash.zip" dist/ota/current.json "$($Server):$stage/"
    if ($LASTEXITCODE) { throw 'Upload failed' }
    $dir = '/var/www/cyberslots/ota'
    ssh -o StrictHostKeyChecking=yes $Server "set -e; cd $stage; echo '$hash  $hash.zip' | sha256sum -c -; echo '$manifest  current.json' | sha256sum -c -; sudo install -m644 $hash.zip $dir/$hash.tmp; sudo install -m644 current.json $dir/$hash.json; sudo restorecon $dir/$hash.tmp $dir/$hash.json; sudo mv $dir/$hash.tmp $dir/$hash.zip; sudo mv $dir/$hash.json $dir/current.json"
    if ($LASTEXITCODE) { throw 'Publication failed' }
    $info
} finally { Pop-Location }
