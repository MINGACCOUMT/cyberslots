$ErrorActionPreference='Stop'
$PSNativeCommandUseErrorActionPreference=$true
Set-Location "$PSScriptRoot/.."
$env:Path="$env:JAVA_HOME/bin;$env:Path"
$tools="$env:ANDROID_HOME/build-tools/35.0.0"
$jar="$env:ANDROID_HOME/platforms/android-35/android.jar"
$work="$PWD/dist/android-$PID"
$out="$PWD/dist/CyberSlots-1.3.1-ota.apk"
if (!(Test-Path mobile/dist/index.html)) { throw 'Build mobile first' }
New-Item -ItemType Directory -Force "$work/classes" | Out-Null
& "$tools/aapt2.exe" compile --dir android-client/res -o "$work/res.zip"
& "$tools/aapt2.exe" link -I $jar --manifest android-client/AndroidManifest.xml -o "$work/app.apk" "$work/res.zip"
javac -encoding UTF-8 --release 8 -classpath $jar -d "$work/classes" android-client/MainActivity.java android-client/Ota.java
jar cf "$work/classes.jar" -C "$work/classes" .
& "$tools/d8.bat" --lib $jar --min-api 26 --output $work "$work/classes.jar"
Copy-Item LICENSE "$work/LICENSE.txt"
Push-Location $work
try { & "$tools/aapt.exe" add app.apk classes.dex LICENSE.txt } finally { Pop-Location }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$root=(Resolve-Path mobile/dist).Path
$zip=[IO.Compression.ZipFile]::Open("$work/app.apk",'Update')
try {
  Get-ChildItem $root -Recurse -File | Where-Object { $_.Extension -notin '.br','.gz' } | ForEach-Object {
    $name='assets/'+$_.FullName.Substring($root.Length+1).Replace('\','/')
    [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,$_.FullName,$name)
  }
} finally { $zip.Dispose() }
& "$tools/zipalign.exe" -f 4 "$work/app.apk" "$work/aligned.apk"
& "$tools/apksigner.bat" sign --ks "$HOME/.android/debug.keystore" --ks-key-alias androiddebugkey --ks-pass pass:android --key-pass pass:android --out $out "$work/aligned.apk"
& "$tools/apksigner.bat" verify --verbose $out
