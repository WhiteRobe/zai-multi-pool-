#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# zai-multi-pool 卸载脚本（macOS / Linux / Windows WSL）
# 幂等安全：可重复执行，清理插件、settings.zai.json、插件目录及 Shell 别名区块
# ==============================================================================

MARKER_START="# >>> zai-multi-pool >>>"
MARKER_END="# <<< zai-multi-pool <<<"

CLAUDE_DIR="${HOME}/.claude"
TARGET_MOD_DIR="${CLAUDE_DIR}/mods/statusline-zai"
SETTINGS_ZAI_FILE="${CLAUDE_DIR}/settings.zai.json"

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_RESET=$'\033[0m'
  C_BOLD=$'\033[1m'
  C_RED=$'\033[31m'
  C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'
  C_BLUE=$'\033[34m'
else
  C_RESET="" C_BOLD="" C_RED="" C_GREEN="" C_YELLOW="" C_BLUE=""
fi

info() { printf '%s[INFO]%s %s\n' "${C_BLUE}" "${C_RESET}" "$*"; }
ok()   { printf '%s[OK]%s   %s\n' "${C_GREEN}" "${C_RESET}" "$*"; }
warn() { printf '%s[WARN]%s %s\n' "${C_YELLOW}" "${C_RESET}" "$*"; }

AUTO_YES=0
for arg in "$@"; do
  case "$arg" in
    -y|--yes) AUTO_YES=1 ;;
    -h|--help)
      printf '用法: %s [-y|--yes]\n' "$0"
      printf '卸载 statusline-zai 插件、删除 ~/.claude/settings.zai.json 并清理 Shell 中的 clz 别名区块。\n'
      exit 0
      ;;
  esac
done

remove_alias_block() {
  local rc_file="$1"
  [ -f "$rc_file" ] || return 0
  if ! grep -Fq "$MARKER_START" "$rc_file" 2>/dev/null; then
    return 0
  fi

  local rc_dir tmp_file
  rc_dir="$(dirname "$rc_file")"
  tmp_file="$(mktemp "${rc_dir}/.zai-rc.XXXXXX")"

  awk -v start="$MARKER_START" -v end="$MARKER_END" '
    $0 == start { skip = 1; next }
    $0 == end   { skip = 0; next }
    !skip       { print }
  ' "$rc_file" >"$tmp_file"

  mv -f "$tmp_file" "$rc_file"
  ok "已从 ${rc_file} 移除 zai-multi-pool 别名区块"
}

main() {
  printf '%s=== 卸载 zai-multi-pool ===%s\n' "${C_BOLD}" "${C_RESET}"

  if [ "$AUTO_YES" -ne 1 ]; then
    printf '将执行以下清理操作：\n'
    printf '  - 卸载 Claude Code 插件 statusline-zai@statusline-zai 及本地市场\n'
    printf '  - 删除 %s\n' "$SETTINGS_ZAI_FILE"
    printf '  - 删除 %s\n' "$TARGET_MOD_DIR"
    printf '  - 从 ~/.zshrc / ~/.bashrc / ~/.bash_profile 移除 zai-multi-pool 别名区块\n'
    printf '确认继续卸载吗？[y/N]: '
    local reply=""
    IFS= read -r reply || reply=""
    case "$reply" in
      y|Y|yes|YES|Yes) ;;
      *)
        info "已取消卸载。"
        exit 0
        ;;
    esac
  fi

  if command -v claude >/dev/null 2>&1; then
    if claude plugin uninstall statusline-zai@statusline-zai >/dev/null 2>&1; then
      ok "已卸载插件 statusline-zai@statusline-zai"
    else
      info "插件 statusline-zai@statusline-zai 未安装或已卸载"
    fi

    if claude plugin marketplace remove statusline-zai >/dev/null 2>&1; then
      ok "已移除本地插件市场 statusline-zai"
    else
      info "本地插件市场 statusline-zai 不存在或已移除"
    fi
  else
    warn "未检测到 claude CLI，跳过插件命令卸载，仅清理本地文件。"
  fi

  if [ -f "$SETTINGS_ZAI_FILE" ] || [ -L "$SETTINGS_ZAI_FILE" ]; then
    rm -f "$SETTINGS_ZAI_FILE"
    ok "已删除 ${SETTINGS_ZAI_FILE}"
  else
    info "未找到 ${SETTINGS_ZAI_FILE}（跳过）"
  fi

  if [ -e "$TARGET_MOD_DIR" ] || [ -L "$TARGET_MOD_DIR" ]; then
    rm -rf "$TARGET_MOD_DIR"
    ok "已删除 ${TARGET_MOD_DIR}"
  else
    info "未找到 ${TARGET_MOD_DIR}（跳过）"
  fi

  remove_alias_block "${HOME}/.zshrc"
  remove_alias_block "${HOME}/.bashrc"
  remove_alias_block "${HOME}/.bash_profile"

  printf '\n'
  ok "卸载完成。如当前终端加载过 clz 别名，可运行 unalias clz 或重新打开终端。"
}

main "$@"
