[CmdletBinding(DefaultParameterSetName = 'Loose')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Loose')]
    [Parameter(Mandatory, ParameterSetName = 'Signed')]
    [string]$FileHopDirectory,

    [Parameter(Mandatory, ParameterSetName = 'Loose')]
    [string]$Manifest,

    [Parameter(Mandatory, ParameterSetName = 'Signed')]
    [string]$SignedPackage,

    [Parameter(Mandatory, ParameterSetName = 'Remove')]
    [switch]$Unregister
)

$ErrorActionPreference = 'Stop'
$name = 'Lofingo.FileHop.Shell'
if ($Unregister) {
    Get-AppxPackage -Name $name | Remove-AppxPackage
    return
}

$location = (Resolve-Path -LiteralPath $FileHopDirectory).Path
if (!(Test-Path -LiteralPath (Join-Path $location 'FileHop.exe') -PathType Leaf)) {
    throw 'Choose the folder containing the packaged FileHop.exe.'
}
if ($Manifest) {
    $manifestPath = (Resolve-Path -LiteralPath $Manifest).Path
    $payload = Join-Path (Split-Path -Parent $manifestPath) 'FileHopShell'
    $installedPayload = Join-Path $location 'FileHopShell'
    [IO.Directory]::CreateDirectory((Join-Path $installedPayload 'Assets')) | Out-Null
    foreach ($file in @('FileHopCommand.dll', 'Assets/StoreLogo.png', 'Assets/Square44x44Logo.png', 'Assets/Square150x150Logo.png')) {
        Copy-Item -LiteralPath (Join-Path $payload $file) -Destination (Join-Path $installedPayload $file) -Force
    }
    Add-AppxPackage -Register $manifestPath -ExternalLocation $location -ForceApplicationShutdown
} else {
    $packagePath = (Resolve-Path -LiteralPath $SignedPackage).Path
    if (!(Test-Path -LiteralPath (Join-Path $location 'FileHopShell/FileHopCommand.dll') -PathType Leaf)) {
        throw 'The FileHop Explorer command DLL must be deployed alongside the signed sparse package.'
    }
    Add-AppxPackage -Path $packagePath -ExternalLocation $location -ForceApplicationShutdown
}
Get-AppxPackage -Name $name | Select-Object Name, Version, PackageFullName
