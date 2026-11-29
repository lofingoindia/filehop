!macro customInstall
  IfFileExists "$INSTDIR\FileHopShell\FileHop.Shell.msix" 0 filehop_shell_install_done
  ExecWait '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\FileHopShell\Register-Shell.ps1" -FileHopDirectory "$INSTDIR" -SignedPackage "$INSTDIR\FileHopShell\FileHop.Shell.msix"' $0
  ${If} $0 != 0
    DetailPrint "Windows could not register the FileHop Explorer command."
  ${EndIf}
  filehop_shell_install_done:
!macroend

!macro customUnInstall
  IfFileExists "$INSTDIR\FileHopShell\FileHop.Shell.msix" 0 filehop_shell_uninstall_done
  ExecWait '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\FileHopShell\Register-Shell.ps1" -Unregister' $0
  ${If} $0 != 0
    DetailPrint "Windows could not unregister the FileHop Explorer command."
  ${EndIf}
  filehop_shell_uninstall_done:
!macroend
