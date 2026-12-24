ManifestDPIAware true
Caption "Call.md"
!define CALL_MD_DIR "${__FILEDIR__}"

; A native Windows task dialog. NSIS is a 32-bit process even for the x64 installer.
; TASKDIALOGCONFIG (96 bytes), one custom button and optionally the standard Cancel button.
!macro prompt title body action cancel
  InitPluginsDir
  File /oname=$PLUGINSDIR\call.ico "${HEADER_ICO}"
  System::Call 'user32::LoadImageW(p 0, w "$PLUGINSDIR\call.ico", i 1, i 0, i 0, i 0x50) p.r1'
  System::Call '*(&w64 "Call.md") p.r2'
  System::Call '*(&w100 "${title}") p.r3'
  System::Call `*(&w200 "${body}") p.r4` ; backticks: a text may have an apostrophe
  System::Call '*(&w64 "${action}") p.r5'
  System::Call '*(i 100, p r5) p.r6'
  System::Call '*(i 96, p 0, p 0, i 10, i ${cancel}, p r2, p r1, p r3, p r4, i 1, p r6, i 100, i 0, p 0, i 0, p 0, p 0, p 0, p 0, p 0, p 0, p 0, p 0, i 0) p.r7'
  System::Call 'comctl32::TaskDialogIndirect(p r7, *i .r0, p 0, p 0) i.r8'
  System::Free $7
  System::Free $6
  System::Free $5
  System::Free $4
  System::Free $3
  System::Free $2
  System::Call 'user32::DestroyIcon(p r1)'
  ${If} $8 != 0
  ${OrIf} $0 != 100
    SetErrorLevel 1
    Quit
  ${EndIf}
!macroend

!macro checkRecorder args
  ; The 32-bit PowerShell process cannot read the path of the 64-bit recorder.
  nsExec::Exec '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "$PLUGINSDIR\close.ps1" ${args}'
  Pop $0
!macroend

!macro prepare
  InitPluginsDir
  File /oname=$PLUGINSDIR\close.ps1 "${CALL_MD_DIR}/close.ps1"
  ${If} ${Silent}
    !ifdef BUILD_UNINSTALLER
      !insertmacro checkRecorder "-WaitOnly"
    !else
      ${If} ${isUpdated}
        !insertmacro checkRecorder "-WaitOnly -Updated"
      ${Else}
        !insertmacro checkRecorder "-WaitOnly"
      ${EndIf}
    !endif
  ${Else}
    !ifdef BUILD_UNINSTALLER
      !insertmacro prompt "Uninstall Call.md?" "Your calls stay in your Call.md folder." "Uninstall" 8
    !endif
    ${Do}
      !ifdef BUILD_UNINSTALLER
        !insertmacro checkRecorder "-Quit"
      !else
        !insertmacro checkRecorder ""
        ${If} $0 == 10
          !insertmacro prompt "Call.md is open" "Quit Call.md to continue." "Quit and install" 8
          !insertmacro checkRecorder "-Quit"
        ${EndIf}
      !endif
      ${If} $0 != 13
        ${ExitDo}
      ${EndIf}
      !insertmacro prompt "Call.md is open" "Quit Call.md, then choose Continue." "Continue" 8
    ${Loop}
  ${EndIf}
  ${If} $0 != 0
    ${IfNot} ${Silent}
      ${If} $0 == 11
        !ifdef BUILD_UNINSTALLER
          !insertmacro prompt "Call.md is recording" "Stop the recording, then uninstall." "OK" 0
        !else
          !insertmacro prompt "Call.md is recording" "Stop the recording, then install." "OK" 0
        !endif
      ${ElseIf} $0 == 14
        !insertmacro prompt "Call.md is busy" "Call.md is still saving a recording. Wait a few minutes and try again. If this keeps happening, restart your computer." "OK" 0
      ${Else}
        !insertmacro prompt "Call.md is busy" "Wait for Call.md to finish, or quit it. If it stays open, quit again and choose Quit now when asked. Then try again." "OK" 0
      ${EndIf}
    ${EndIf}
    !ifndef BUILD_UNINSTALLER
      ; A restart Call.md asked for must not leave it closed: the version that is still there opens again.
      ${If} ${Silent}
      ${AndIf} ${isUpdated}
      ${AndIf} ${isForceRun}
        Exec '"$INSTDIR\Call.md.exe" --updated'
      ${EndIf}
    !endif
    SetErrorLevel 2
    Quit
  ${EndIf}
!macroend

!macro customInit
  !insertmacro prepare
!macroend

!macro customHeader
  !ifdef BUILD_UNINSTALLER
    ; Keep the one-click pages and install mode, replacing only the stock confirmation.
    !undef ONE_CLICK
  !endif
!macroend

!macro customUnInit
  !insertmacro prepare
  SetSilent silent
!macroend

; The idle-only check above replaces electron-builder's forced process termination.
!macro customCheckAppRunning
  !ifndef BUILD_UNINSTALLER
    ${IfNot} ${Silent}
      ; electron-builder's one-click banner has just created its status label.
      FindWindow $0 "#32770" "" $hwndparent
      FindWindow $0 "#32770" "" $hwndparent $0
      GetDlgItem $0 $0 1000
      SendMessage $0 ${WM_SETTEXT} 0 "STR:Installing Call.md…"
    ${EndIf}
  !endif
!macroend
