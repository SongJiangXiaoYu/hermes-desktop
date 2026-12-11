# 卸载时的数据保留策略(规格 §8:三选项)
#
# 应用把策略写在**安装目录**下的 uninstall-mode.ini 里:
#   [uninstall]
#   mode=keep | keep-credentials | clean
#   path=<数据目录完整路径>
#
# 用 ReadINIStr 读,不用 FileRead —— 后者空终止符是"读整个文件",
# 会把两行连在一起,比较必然失败。

!macro customUnInstall
  FileOpen $9 "$TEMP\hermes-uninstall.log" a
  FileWrite $9 "instdir=$INSTDIR\n"

  ReadINIStr $1 "$INSTDIR\uninstall-mode.ini" "uninstall" "mode"
  ReadINIStr $2 "$INSTDIR\uninstall-mode.ini" "uninstall" "path"
  FileWrite $9 "mode=$1 path=$2\n"

  ${If} $2 == ""
    StrCpy $2 "$LOCALAPPDATA\HermesCore"
  ${EndIf}

  ${If} $1 == "clean"
    DetailPrint "正在清除全部用户数据..."
    RMDir /r "$2"
  ${ElseIf} $1 == "keep-credentials"
    DetailPrint "正在清除会话 / 记忆 / 技能(保留凭据)..."
    Delete "$2\hermes.db"
    Delete "$2\hermes.db-wal"
    Delete "$2\hermes.db-shm"
    RMDir /r "$2\skills"
    RMDir /r "$2\memory"
    RMDir /r "$2\backups"
    RMDir /r "$2\run"
    RMDir /r "$2\logs"
  ${EndIf}
  FileClose $9
!macroend
