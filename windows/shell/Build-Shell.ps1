[CmdletBinding()]
param([Parameter(Mandatory)][string]$OutputDirectory)

$ErrorActionPreference = 'Stop'
$tools = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (!(Test-Path -LiteralPath $tools)) { throw 'Install Visual Studio Build Tools with the Desktop development with C++ workload.' }
$install = & $tools -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (!$install) { throw 'Could not find the x64 MSVC build tools.' }
Import-Module (Join-Path $install 'Common7\Tools\Microsoft.VisualStudio.DevShell.dll')
Enter-VsDevShell -VsInstallPath $install -Arch amd64 -HostArch amd64 -SkipAutomaticLocation

$root = Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')
$destination = [IO.Path]::GetFullPath($OutputDirectory)
$stage = Join-Path $destination 'package'
$payload = Join-Path $stage 'FileHopShell'
[IO.Directory]::CreateDirectory((Join-Path $payload 'Assets')) | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'AppxManifest.xml') -Destination $stage -Force
Copy-Item -LiteralPath (Join-Path $root 'assets/filehop.ico') -Destination $destination -Force
Add-Type -AssemblyName System.Drawing
$image = [Drawing.Image]::FromFile((Join-Path $root 'assets/filehop.png'))
try {
    foreach ($logo in @{ StoreLogo = 50; Square150x150Logo = 150; Square44x44Logo = 44 }.GetEnumerator()) {
        $sized = [Drawing.Bitmap]::new($image, [int]$logo.Value, [int]$logo.Value)
        try { $sized.Save((Join-Path $payload "Assets/$($logo.Key).png"), [Drawing.Imaging.ImageFormat]::Png) }
        finally { $sized.Dispose() }
    }
} finally { $image.Dispose() }

Push-Location -LiteralPath $destination
try {
    & rc.exe /nologo /fo FileHopIcon.res (Join-Path $PSScriptRoot 'Icon.rc')
    if ($LASTEXITCODE -ne 0) { throw 'Could not compile the Explorer command icon.' }
    & cl.exe /nologo /LD /std:c++17 /EHsc /MT /W4 /O2 (Join-Path $PSScriptRoot 'ExplorerCommand.cpp') FileHopIcon.res /link /OUT:package/FileHopShell/FileHopCommand.dll /IMPLIB:FileHopCommand.lib /EXPORT:DllGetClassObject,PRIVATE /EXPORT:DllCanUnloadNow,PRIVATE shell32.lib shlwapi.lib ole32.lib uuid.lib
    if ($LASTEXITCODE -ne 0) { throw 'Could not compile the Explorer command DLL.' }
    & makeappx.exe pack /o /nv /d $stage /p (Join-Path $destination 'FileHop.Shell.msix')
    if ($LASTEXITCODE -ne 0) { throw 'Could not build the sparse identity package.' }
} finally { Pop-Location }
