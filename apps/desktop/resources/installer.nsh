!include FileFunc.nsh

; Before 2.2 the app installed to Programs\desktop and cached updates in
; desktop-updater. Updates reuse the saved folder, so move it here; the old
; uninstaller then removes Programs\desktop. The running update cannot delete
; its own file, so the app removes that one after it starts.
!macro customInit
  ${GetFileName} $INSTDIR $R0
  ${If} $R0 == "desktop"
    ${GetParent} $INSTDIR $R0
    StrCpy $INSTDIR "$R0\${APP_FILENAME}"
    RMDir /r "$LOCALAPPDATA\desktop-updater"
  ${EndIf}
!macroend
