#Requires -Version 7.0
# Run in a clean release checkout with the verified official win-x64 Node
# executable and its LICENSE in NodeDir. Out must be a new directory.
param([Parameter(Mandatory)][string]$NodeDir,[Parameter(Mandatory)][string]$Out)
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot -Parent
$runtime=(Resolve-Path -LiteralPath $NodeDir).Path
$bin=Join-Path $runtime 'node.exe'
$sign=Get-AuthenticodeSignature -LiteralPath $bin
if($sign.Status -ne 'Valid' -or $sign.SignerCertificate.Subject -notmatch 'OpenJS Foundation'){throw 'Unverified Node runtime'}
if((& $bin -p "process.arch==='x64' && parseInt(process.versions.node)>=24") -ne 'true'){throw 'Expected x64 Node 24+'}
if(git -C $root status --porcelain){throw 'Build releases from a clean checkout'}
$version=(Get-Content (Join-Path $root 'package.json') -Raw -Encoding utf8 | ConvertFrom-Json).version
if($version -notmatch '^\d+\.\d+\.\d+$'){throw 'Expected a stable version'}
$stem="RouteLab-v$version"
if(Test-Path -LiteralPath $Out){throw 'Choose a fresh output directory'}
$dir=[IO.Directory]::CreateDirectory($Out).FullName
$portable=Join-Path $dir "$stem-universal.zip"
$windows=Join-Path $dir "$stem-windows-x64.zip"
git -C $root archive --format=zip --prefix=RouteLab/ --output="$portable" HEAD -- . ':(exclude)packaging'
if($LASTEXITCODE -ne 0){throw 'git archive failed'}
$stage=Join-Path $dir 'windows'
[IO.Compression.ZipFile]::ExtractToDirectory($portable,$stage,[Text.Encoding]::UTF8)
$app=Join-Path $stage 'RouteLab'
$node=[IO.Directory]::CreateDirectory((Join-Path $app 'runtime')).FullName
foreach($name in 'node.exe','LICENSE'){Copy-Item -LiteralPath (Join-Path $runtime $name) -Destination $node}
foreach($name in '安装RouteLab.cmd','install.cjs'){Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $stage}
$files=[ordered]@{}
Get-ChildItem -LiteralPath $app -File -Force -Recurse | Sort-Object FullName | ForEach-Object {
 $key=[IO.Path]::GetRelativePath($app,$_.FullName).Replace('\','/')
 $files[$key]=(Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
}
@{version=$version;files=$files} | ConvertTo-Json -Depth 3 | Set-Content -LiteralPath (Join-Path $stage 'files.json') -Encoding utf8NoBOM
[IO.Compression.ZipFile]::CreateFromDirectory($stage,$windows,[IO.Compression.CompressionLevel]::Optimal,$false,[Text.Encoding]::UTF8)
$lines=foreach($zip in $portable,$windows){
 (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()+'  '+[IO.Path]::GetFileName($zip)
}
$lines | Set-Content -LiteralPath (Join-Path $dir 'SHA256SUMS.txt') -Encoding ascii
$lines
