Unicode true
!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"
!include "WinVer.nsh"
Name "毛毡板桌面"
OutFile "${OUTPUT_FILE}"
InstallDir "$LOCALAPPDATA\Programs\FeltBoard"
InstallDirRegKey HKCU "Software\FeltBoard" "InstallLocation"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 16
SetOverwrite on
Icon "${SOURCE_DIR}\assets\tray.ico"
UninstallIcon "${SOURCE_DIR}\assets\tray.ico"
VIProductVersion "${APP_VERSION}.0"
VIAddVersionKey /LANG=2052 "ProductName" "毛毡板桌面"
VIAddVersionKey /LANG=2052 "FileDescription" "毛毡板桌面 Windows 安装程序"
VIAddVersionKey /LANG=2052 "FileVersion" "${APP_VERSION}"
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\FeltBoard.exe"
!define MUI_FINISHPAGE_RUN_TEXT "运行毛毡板桌面"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_UNPAGE_FINISH
!insertmacro MUI_LANGUAGE "SimpChinese"
!insertmacro MUI_LANGUAGE "English"
Var NoShortcuts
Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "此安装包需要 64 位 Windows 10 或更新版本。"
    Abort
  ${EndIf}
  ${IfNot} ${AtLeastWin10}
    MessageBox MB_ICONSTOP "此安装包需要 Windows 10 或更新版本。"
    Abort
  ${EndIf}
  SetRegView 64
  SetShellVarContext current
  StrCpy $NoShortcuts "0"
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/NOSHORTCUTS" $R1
  ${IfNot} ${Errors}
    StrCpy $NoShortcuts "1"
  ${EndIf}
FunctionEnd
!macro CheckClosed
  IfFileExists "$INSTDIR\runtime\electron\electron.exe" 0 closed
  retry:
  ClearErrors
  FileOpen $0 "$INSTDIR\runtime\electron\electron.exe" a
  ${If} ${Errors}
    IfSilent silent_abort
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "请先从系统托盘退出毛毡板，再点击重试。" IDRETRY retry
    Abort
    silent_abort:
    SetErrorLevel 2
    Abort
  ${Else}
    FileClose $0
  ${EndIf}
  closed:
!macroend
Section "Install"
  !insertmacro CheckClosed
  SetOutPath "$INSTDIR"
  File /r "${PAYLOAD_DIR}\*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "Software\FeltBoard" "InstallLocation" "$INSTDIR"
  WriteRegDWORD HKCU "Software\FeltBoard" "ShortcutsCreated" 0
  ${If} $NoShortcuts == "0"
    CreateDirectory "$SMPROGRAMS\FeltBoard"
    CreateShortcut "$DESKTOP\毛毡板桌面.lnk" "$INSTDIR\FeltBoard.exe" "" "$INSTDIR\app\assets\tray.ico"
    CreateShortcut "$SMPROGRAMS\FeltBoard\毛毡板桌面.lnk" "$INSTDIR\FeltBoard.exe" "" "$INSTDIR\app\assets\tray.ico"
    CreateShortcut "$SMPROGRAMS\FeltBoard\卸载毛毡板.lnk" "$INSTDIR\Uninstall.exe"
    WriteRegDWORD HKCU "Software\FeltBoard" "ShortcutsCreated" 1
  ${EndIf}
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\FeltBoard" "DisplayName" "毛毡板桌面"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\FeltBoard" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\FeltBoard" "Publisher" "Felt Board"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\FeltBoard" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\FeltBoard" "DisplayIcon" "$INSTDIR\FeltBoard.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\FeltBoard" "UninstallString" '$\"$INSTDIR\Uninstall.exe$\"'
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\FeltBoard" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\FeltBoard" "NoRepair" 1
SectionEnd
Section "Uninstall"
  SetRegView 64
  SetShellVarContext current
  !insertmacro CheckClosed
  ReadRegDWORD $0 HKCU "Software\FeltBoard" "ShortcutsCreated"
  ${If} $0 == 1
    Delete "$DESKTOP\毛毡板桌面.lnk"
    Delete "$SMPROGRAMS\FeltBoard\毛毡板桌面.lnk"
    Delete "$SMPROGRAMS\FeltBoard\卸载毛毡板.lnk"
    RMDir "$SMPROGRAMS\FeltBoard"
  ${EndIf}
  !include "${UNINSTALL_MANIFEST}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\FeltBoard"
  DeleteRegKey HKCU "Software\FeltBoard"
  ; User photos/configuration under LocalLow\FeltBoard are intentionally retained.
SectionEnd
