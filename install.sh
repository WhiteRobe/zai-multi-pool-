#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# zai-multi-pool 安装脚本（macOS / Linux / Windows WSL）
# 功能：安装 statusline-zai 插件、交互式录入智谱 / Z.AI 多账号 Key 池并配置 clz 别名
# ==============================================================================

# 已验证不受企业托管 cc-plugin-sec-default 拦截的最高 Claude Code 版本（2.1.330 起在托管机上开始拦截）
VERIFIED_SAFE_CLAUDE_VERSION="2.1.329"

MARKER_START="# >>> zai-multi-pool >>>"
MARKER_END="# <<< zai-multi-pool <<<"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PLUGIN_SRC_DIR="${SCRIPT_DIR}/statusline-zai"
CLAUDE_DIR="${HOME}/.claude"
TARGET_MODS_DIR="${CLAUDE_DIR}/mods"
TARGET_MOD_DIR="${TARGET_MODS_DIR}/statusline-zai"
SETTINGS_ZAI_FILE="${CLAUDE_DIR}/settings.zai.json"
SETTINGS_MAIN_FILE="${CLAUDE_DIR}/settings.json"

# ─── 终端颜色（非 TTY 或 NO_COLOR 时自动禁用） ────────────────────────────────

if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  C_RESET=$'\033[0m'
  C_BOLD=$'\033[1m'
  C_DIM=$'\033[2m'
  C_RED=$'\033[31m'
  C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'
  C_BLUE=$'\033[34m'
  C_CYAN=$'\033[36m'
else
  C_RESET="" C_BOLD="" C_DIM="" C_RED="" C_GREEN="" C_YELLOW="" C_BLUE="" C_CYAN=""
fi

info()    { printf '%s[INFO]%s %s\n' "${C_BLUE}" "${C_RESET}" "$*"; }
ok()      { printf '%s[OK]%s   %s\n' "${C_GREEN}" "${C_RESET}" "$*"; }
warn()    { printf '%s[WARN]%s %s\n' "${C_YELLOW}" "${C_RESET}" "$*"; }
err()     { printf '%s[ERR]%s  %s\n' "${C_RED}" "${C_RESET}" "$*" >&2; }
section() { printf '\n%s=== %s ===%s\n' "${C_BOLD}${C_CYAN}" "$*" "${C_RESET}"; }

# ─── 工具函数（严格兼容 macOS Bash 3.2） ─────────────────────────────────────

trim() {
  local s="$1"
  s="${s%$'\r'}"
  s="${s#"${s%%[![:space:]]*}"}"
  s="${s%"${s##*[![:space:]]}"}"
  printf '%s' "$s"
}

mask_token() {
  local tok="$1"
  local prefix
  if [[ "$tok" == *.* ]]; then
    prefix="${tok%%.*}"
    if [ "${#prefix}" -ge 8 ]; then
      printf '%s...' "${prefix:0:8}"
      return
    fi
  fi
  if [ "${#tok}" -gt 8 ]; then
    printf '%s****%s' "${tok:0:4}" "${tok:${#tok}-4:4}"
  else
    printf '****'
  fi
}

token_already_added() {
  local needle="$1"
  local item
  if [ "${#RAW_TOKENS[@]}" -eq 0 ]; then
    return 1
  fi
  for item in "${RAW_TOKENS[@]}"; do
    if [ "$item" = "$needle" ]; then
      return 0
    fi
  done
  return 1
}

prompt_yn() {
  local prompt_text="$1"
  local default_ans="$2" # y 或 n
  local reply=""
  while true; do
    printf '%s' "$prompt_text"
    if ! IFS= read -r reply; then
      reply="$default_ans"
      printf '\n'
    fi
    reply="$(trim "$reply")"
    if [ -z "$reply" ]; then
      reply="$default_ans"
    fi
    case "$reply" in
      y|Y|yes|YES|Yes) return 0 ;;
      n|N|no|NO|No)    return 1 ;;
      *) warn "请输入 y 或 n。" ;;
    esac
  done
}

# ─── 平台检测 ────────────────────────────────────────────────────────────────

detect_os() {
  local uname_s
  uname_s="$(uname -s 2>/dev/null || echo unknown)"
  case "$uname_s" in
    Darwin)
      OS_KIND="macos"
      OS_LABEL="macOS"
      MANAGED_SETTINGS_PATH="/Library/Application Support/ClaudeCode/managed-settings.json"
      ;;
    Linux)
      if [ -n "${WSL_DISTRO_NAME:-}" ] || ([ -r /proc/version ] && grep -qiE 'microsoft|wsl' /proc/version 2>/dev/null); then
        OS_KIND="wsl"
        OS_LABEL="Windows (WSL)"
      else
        OS_KIND="linux"
        OS_LABEL="Linux"
      fi
      MANAGED_SETTINGS_PATH="/etc/claude-code/managed-settings.json"
      ;;
    MINGW*|MSYS*|CYGWIN*)
      err "检测到 Git Bash / MSYS 环境（${uname_s}）。"
      err "Windows 请在 WSL（Windows Subsystem for Linux）的 bash/zsh 中运行本脚本。"
      exit 1
      ;;
    *)
      OS_KIND="unix"
      OS_LABEL="${uname_s}"
      MANAGED_SETTINGS_PATH="/etc/claude-code/managed-settings.json"
      ;;
  esac
}

detect_shell_rc() {
  local sh_name
  sh_name="$(basename "${SHELL:-}")"
  case "$sh_name" in
    zsh)
      printf '%s' "${HOME}/.zshrc"
      ;;
    bash)
      if [ "$OS_KIND" = "macos" ] && [ -f "${HOME}/.bash_profile" ] && [ ! -f "${HOME}/.bashrc" ]; then
        printf '%s' "${HOME}/.bash_profile"
      else
        printf '%s' "${HOME}/.bashrc"
      fi
      ;;
    *)
      if [ -f "${HOME}/.zshrc" ]; then
        printf '%s' "${HOME}/.zshrc"
      else
        printf '%s' "${HOME}/.bashrc"
      fi
      ;;
  esac
}

# ─── 环境预检查 ──────────────────────────────────────────────────────────────

check_managed_settings() {
  if [ -f "$MANAGED_SETTINGS_PATH" ]; then
    printf '\n'
    warn "检测到企业托管配置文件: ${MANAGED_SETTINGS_PATH}"
    cat <<EOF
${C_YELLOW}  提示：在存在企业托管配置的机器上，Claude Code 2.1.330 及以上版本会自动启用内置守卫
  cc-plugin-sec-default@builtin，禁止用户插件调用 \$.env.set('ANTHROPIC_AUTH_TOKEN')，
  这会导致多号自动/手动切号无法生效（状态栏展示额度本身不受影响）。

  解决方法（如当前版本 >= 2.1.330）：
    1. 安装最新无拦截版本 ${VERIFIED_SAFE_CLAUDE_VERSION}：
         claude install ${VERIFIED_SAFE_CLAUDE_VERSION}
    2. 禁止自动升级：在 ~/.claude/settings.json 的 "env" 中添加
         "DISABLE_AUTOUPDATER": "1"
       或在 Shell 配置中导出 export DISABLE_AUTOUPDATER=1${C_RESET}
EOF
  fi
}

has_top_level_statusline() {
  local file="$1"
  [ -f "$file" ] || return 1
  if command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
try:
    with open(sys.argv[1], "r", encoding="utf-8") as f:
        data = json.load(f)
except Exception:
    sys.exit(1)
sys.exit(0 if isinstance(data, dict) and data.get("statusLine") is not None else 1)
' "$file" 2>/dev/null
    return $?
  elif command -v node >/dev/null 2>&1; then
    node -e '
const fs = require("fs");
try {
  const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  process.exit(data && typeof data === "object" && data.statusLine != null ? 0 : 1);
} catch {
  process.exit(1);
}
' "$file" 2>/dev/null
    return $?
  else
    grep -Eq '^[[:space:]]*"statusLine"[[:space:]]*:' "$file" 2>/dev/null
    return $?
  fi
}

check_statusline_conflict() {
  if has_top_level_statusline "$SETTINGS_MAIN_FILE"; then
    printf '\n'
    warn "检测到 ${SETTINGS_MAIN_FILE} 中配置了顶层 \"statusLine\" 字段！"
    printf '%s  当 settings.json 中存在 statusLine 时，Claude Code 会隐藏插件绘制的状态栏。%s\n' "${C_YELLOW}" "${C_RESET}"
    printf '%s  如需看到 statusline-zai 的 5H/7D 余量状态栏，请从 %s 中移除 \"statusLine\"。%s\n' "${C_YELLOW}" "${SETTINGS_MAIN_FILE}" "${C_RESET}"
  fi
}

# ─── 联网校验单个 API Key ────────────────────────────────────────────────────

verify_zai_key() {
  local token="$1"
  local quota_url="$2"
  local escaped_token curl_out http_code body

  # 转义双引号与反斜杠后经由 curl -K - 从 stdin 传入，避免 Key 出现在 ps / /proc/cmdline
  escaped_token="${token//\\/\\\\}"
  escaped_token="${escaped_token//\"/\\\"}"

  if ! curl_out="$(
    printf 'header = "Authorization: %s"\n' "$escaped_token" | \
      curl -sS --max-time 10 \
        -H "Accept: application/json" \
        -H "Accept-Language: en-US,en" \
        -H "Content-Type: application/json" \
        -K - \
        -w $'\n%{http_code}' \
        "$quota_url" 2>&1
  )"; then
    warn "联网校验失败（网络或连接异常）: ${curl_out}"
    return 1
  fi

  http_code="${curl_out##*$'\n'}"
  body="${curl_out%$'\n'*}"

  if [ "$http_code" != "200" ]; then
    warn "接口返回 HTTP ${http_code}，请检查 Key 或所选区域是否正确。"
    return 1
  fi

  if command -v python3 >/dev/null 2>&1; then
    local parsed
    if parsed="$(printf '%s' "$body" | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
except Exception as e:
    print(f"JSON 解析失败: {e}")
    sys.exit(2)
if not isinstance(d, dict) or d.get("success") is not True:
    msg = d.get("msg") if isinstance(d, dict) else "未知错误"
    code = d.get("code") if isinstance(d, dict) else ""
    print(f"接口拒绝 (code={code}): {msg}")
    sys.exit(1)
data = d.get("data")
limits = data.get("limits") if isinstance(data, dict) else d.get("limits")
if not isinstance(limits, list):
    print("未返回额度窗口数据（该 Key 可能未开通 Coding Plan）")
    sys.exit(1)
five = week = None
for item in limits:
    if not isinstance(item, dict):
        continue
    if str(item.get("type")) not in ("TOKENS_LIMIT", "CREDIT_LIMIT"):
        continue
    unit = item.get("unit")
    pct = item.get("percentage")
    if not isinstance(pct, (int, float)):
        continue
    if unit == 3 and five is None:
        five = round(pct)
    elif unit == 6 and week is None:
        week = round(pct)
    elif unit is None and item.get("number") is None and five is None:
        five = round(pct)
if five is None and week is None:
    print("未找到 5H/7D 套餐额度窗口（可能未开通 Coding Plan）")
    sys.exit(1)
parts = []
if five is not None:
    parts.append(f"5H {five}%")
if week is not None:
    parts.append(f"7D {week}%")
print(" / ".join(parts))
' 2>&1)"; then
      ok "Key 校验通过，当前用量: ${parsed}"
      return 0
    else
      warn "Key 校验未通过: ${parsed}"
      return 1
    fi
  elif command -v node >/dev/null 2>&1; then
    local parsed
    if parsed="$(printf '%s' "$body" | node -e '
const fs = require("fs");
const raw = fs.readFileSync(0, "utf8");
let d;
try { d = JSON.parse(raw); } catch (e) { console.log("JSON 解析失败: " + e.message); process.exit(2); }
if (!d || typeof d !== "object" || d.success !== true) {
  console.log(`接口拒绝 (code=${d && d.code != null ? d.code : ""}): ${(d && d.msg) || "未知错误"}`);
  process.exit(1);
}
const limits = d.data && Array.isArray(d.data.limits) ? d.data.limits : d.limits;
if (!Array.isArray(limits)) { console.log("未返回额度窗口数据"); process.exit(1); }
let five = null, week = null;
for (const item of limits) {
  if (!item || typeof item !== "object") continue;
  if (item.type !== "TOKENS_LIMIT" && item.type !== "CREDIT_LIMIT") continue;
  if (typeof item.percentage !== "number" || !Number.isFinite(item.percentage)) continue;
  if (item.unit === 3 && five === null) five = Math.round(item.percentage);
  else if (item.unit === 6 && week === null) week = Math.round(item.percentage);
  else if (item.unit == null && item.number == null && five === null) five = Math.round(item.percentage);
}
if (five === null && week === null) { console.log("未找到 5H/7D 套餐额度窗口"); process.exit(1); }
const parts = [];
if (five !== null) parts.push(`5H ${five}%`);
if (week !== null) parts.push(`7D ${week}%`);
console.log(parts.join(" / "));
' 2>&1)"; then
      ok "Key 校验通过，当前用量: ${parsed}"
      return 0
    else
      warn "Key 校验未通过: ${parsed}"
      return 1
    fi
  else
    if printf '%s' "$body" | grep -q '"success"[[:space:]]*:[[:space:]]*true'; then
      ok "Key 校验通过（HTTP 200，success=true）"
      return 0
    else
      warn "Key 校验未通过，接口未返回 success=true。"
      return 1
    fi
  fi
}

# ─── 安全生成 JSON 配置（不拼接不可信字符串到代码，权限严格 600） ──────────

json_escape_bash() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\t'/\\t}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\n'/\\n}"
  printf '%s' "$s"
}

write_settings_zai_json() {
  local base_url="$1"
  local primary_token="$2"
  local tokens_csv="$3"
  local target_file="$4"
  local tmp_file

  mkdir -p "$(dirname "$target_file")"
  tmp_file="$(umask 077 && mktemp "$(dirname "$target_file")/.settings.zai.XXXXXX")"

  if command -v python3 >/dev/null 2>&1; then
    ZAI_BASE_URL="$base_url" \
    ZAI_PRIMARY_TOKEN="$primary_token" \
    ZAI_TOKENS_CSV="$tokens_csv" \
    python3 -c '
import json, os, sys
cfg = {
    "env": {
        "ANTHROPIC_BASE_URL": os.environ["ZAI_BASE_URL"],
        "ANTHROPIC_AUTH_TOKEN": os.environ["ZAI_PRIMARY_TOKEN"],
        "ZAI_AUTH_TOKENS": os.environ["ZAI_TOKENS_CSV"],
        "CLAUDE_CODE_MAX_RETRIES": "3",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL": "glm-5.3-flash[1m]",
        "ANTHROPIC_DEFAULT_SONNET_MODEL": "glm-5.4[1m]",
        "ANTHROPIC_DEFAULT_OPUS_MODEL": "glm-5.4[1m]",
        "ANTHROPIC_DEFAULT_FABLE_MODEL": "glm-5.4[1m]",
        "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "512000",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        "API_TIMEOUT_MS": "3000000",
        "DISABLE_TELEMETRY": "1",
        "CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT": "0",
        "ENABLE_PROMPT_CACHING_1H": "0",
    },
    "enabledPlugins": {
        "statusline-zai@statusline-zai": True,
    },
}
with open(sys.argv[1], "w", encoding="utf-8") as f:
    json.dump(cfg, f, ensure_ascii=False, indent=2)
    f.write("\n")
' "$tmp_file"
  elif command -v node >/dev/null 2>&1; then
    ZAI_BASE_URL="$base_url" \
    ZAI_PRIMARY_TOKEN="$primary_token" \
    ZAI_TOKENS_CSV="$tokens_csv" \
    node -e '
const fs = require("fs");
const cfg = {
  env: {
    ANTHROPIC_BASE_URL: process.env.ZAI_BASE_URL,
    ANTHROPIC_AUTH_TOKEN: process.env.ZAI_PRIMARY_TOKEN,
    ZAI_AUTH_TOKENS: process.env.ZAI_TOKENS_CSV,
    CLAUDE_CODE_MAX_RETRIES: "3",
    ANTHROPIC_DEFAULT_HAIKU_MODEL: "glm-5.3-flash[1m]",
    ANTHROPIC_DEFAULT_SONNET_MODEL: "glm-5.4[1m]",
    ANTHROPIC_DEFAULT_OPUS_MODEL: "glm-5.4[1m]",
    ANTHROPIC_DEFAULT_FABLE_MODEL: "glm-5.4[1m]",
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "512000",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    API_TIMEOUT_MS: "3000000",
    DISABLE_TELEMETRY: "1",
    CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT: "0",
    ENABLE_PROMPT_CACHING_1H: "0",
  },
  enabledPlugins: {
    "statusline-zai@statusline-zai": true,
  },
};
fs.writeFileSync(process.argv[1], JSON.stringify(cfg, null, 2) + "\n", "utf8");
' "$tmp_file"
  else
    local esc_url esc_primary esc_csv
    esc_url="$(json_escape_bash "$base_url")"
    esc_primary="$(json_escape_bash "$primary_token")"
    esc_csv="$(json_escape_bash "$tokens_csv")"
    cat >"$tmp_file" <<EOF
{
  "env": {
    "ANTHROPIC_BASE_URL": "${esc_url}",
    "ANTHROPIC_AUTH_TOKEN": "${esc_primary}",
    "ZAI_AUTH_TOKENS": "${esc_csv}",
    "CLAUDE_CODE_MAX_RETRIES": "3",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "glm-5.3-flash[1m]",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "glm-5.4[1m]",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "glm-5.4[1m]",
    "ANTHROPIC_DEFAULT_FABLE_MODEL": "glm-5.4[1m]",
    "CLAUDE_CODE_AUTO_COMPACT_WINDOW": "512000",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
    "API_TIMEOUT_MS": "3000000",
    "DISABLE_TELEMETRY": "1",
    "CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT": "0",
    "ENABLE_PROMPT_CACHING_1H": "0"
  },
  "enabledPlugins": {
    "statusline-zai@statusline-zai": true
  }
}
EOF
  fi

  chmod 600 "$tmp_file"
  mv -f "$tmp_file" "$target_file"
  chmod 600 "$target_file"
}

# ─── 幂等写入 Shell 别名区块 ─────────────────────────────────────────────────

upsert_alias_block() {
  local rc_file="$1"
  local alias_line="$2"
  local rc_dir tmp_file

  rc_dir="$(dirname "$rc_file")"
  mkdir -p "$rc_dir"
  tmp_file="$(mktemp "${rc_dir}/.zai-rc.XXXXXX")"

  if [ -f "$rc_file" ]; then
    awk -v start="$MARKER_START" -v end="$MARKER_END" '
      $0 == start { skip = 1; next }
      $0 == end   { skip = 0; next }
      !skip       { print }
    ' "$rc_file" >"$tmp_file"
    # 确保追加新区块前文件以换行结束
    if [ -s "$tmp_file" ] && [ -n "$(tail -c 1 "$tmp_file" 2>/dev/null || true)" ]; then
      printf '\n' >>"$tmp_file"
    fi
  fi

  {
    printf '%s\n' "$MARKER_START"
    printf '%s\n' "$alias_line"
    printf '%s\n' "$MARKER_END"
  } >>"$tmp_file"

  mv -f "$tmp_file" "$rc_file"
}

# ─── 复制插件文件 ────────────────────────────────────────────────────────────

install_plugin_files() {
  local src_real dst_real=""
  src_real="$(cd "$PLUGIN_SRC_DIR" && pwd -P)"
  mkdir -p "$TARGET_MODS_DIR"

  if [ -e "$TARGET_MOD_DIR" ] || [ -L "$TARGET_MOD_DIR" ]; then
    if [ -d "$TARGET_MOD_DIR" ]; then
      dst_real="$(cd "$TARGET_MOD_DIR" && pwd -P)"
    fi
    if [ "$src_real" = "$dst_real" ]; then
      ok "插件目录已在目标位置: ${TARGET_MOD_DIR}"
      return 0
    fi
    rm -rf "$TARGET_MOD_DIR"
  fi

  cp -R "$PLUGIN_SRC_DIR" "$TARGET_MOD_DIR"
  # 清理可能误带的临时目录或 macOS 元数据
  rm -rf "${TARGET_MOD_DIR}/.claude-plugin/types"
  find "$TARGET_MOD_DIR" -name '.DS_Store' -delete 2>/dev/null || true
  ok "已复制插件至 ${TARGET_MOD_DIR}"
}

# ─── 主流程 ──────────────────────────────────────────────────────────────────

main() {
  printf '%s=====================================================%s\n' "${C_BOLD}${C_CYAN}" "${C_RESET}"
  printf '%s  智谱 / Z.AI 多号主备池 + statusline-zai 安装向导%s\n' "${C_BOLD}" "${C_RESET}"
  printf '%s=====================================================%s\n' "${C_BOLD}${C_CYAN}" "${C_RESET}"

  if [ ! -d "$PLUGIN_SRC_DIR" ] || [ ! -f "${PLUGIN_SRC_DIR}/.claude-plugin/plugin.json" ]; then
    err "未在安装包目录找到 statusline-zai 插件: ${PLUGIN_SRC_DIR}"
    exit 1
  fi

  section "1. 环境检查"
  detect_os
  ok "检测到平台: ${OS_LABEL}"

  if ! command -v claude >/dev/null 2>&1; then
    err "未检测到 claude CLI，请先安装 Claude Code 后再运行本脚本。"
    err "安装参考: https://docs.anthropic.com/en/docs/claude-code"
    exit 1
  fi

  local claude_ver
  claude_ver="$(claude --version 2>/dev/null | head -n 1 || echo unknown)"
  ok "检测到 Claude Code: ${claude_ver}"

  check_managed_settings
  check_statusline_conflict

  section "2. 选择智谱 / Z.AI 接口区域"
  printf '  1) 智谱 BigModel 中国区 (https://open.bigmodel.cn/api/anthropic) %s[默认]%s\n' "${C_DIM}" "${C_RESET}"
  printf '  2) Z.AI 海外区          (https://api.z.ai/api/anthropic)\n'

  local region_choice=""
  local base_url=""
  local quota_url=""
  while true; do
    printf '请选择 [1/2] (默认 1): '
    if ! IFS= read -r region_choice; then
      region_choice="1"
      printf '\n'
    fi
    region_choice="$(trim "$region_choice")"
    [ -z "$region_choice" ] && region_choice="1"
    case "$region_choice" in
      1)
        base_url="https://open.bigmodel.cn/api/anthropic"
        quota_url="https://open.bigmodel.cn/api/monitor/usage/quota/limit"
        break
        ;;
      2)
        base_url="https://api.z.ai/api/anthropic"
        quota_url="https://api.z.ai/api/monitor/usage/quota/limit"
        break
        ;;
      *)
        warn "请输入 1 或 2。"
        ;;
    esac
  done
  ok "接口地址: ${base_url}"

  section "3. 录入 API Key（支持多号主备池）"
  cat <<EOF
说明：
  - 每次输入 1 把 API Key，直接回车（空行）结束录入。
  - 支持直接粘贴 Key（默认编号 #1、#2…），也支持自定义名称：${C_CYAN}名称=API_KEY${C_RESET}（名称不可含点号或空格）。
  - 建议录入 ≥2 个账号的 Key，以便单个账号 5H/7D 满窗时自动无缝切换。
EOF

  local do_verify=0
  if command -v curl >/dev/null 2>&1; then
    if prompt_yn "是否在录入每个 Key 后立即联网校验可用性与额度？[Y/n]: " "y"; then
      do_verify=1
    fi
  else
    warn "未检测到 curl，跳过在线校验。"
  fi

  RAW_TOKENS=()
  POOL_ENTRIES=()
  local idx=1
  local raw_line line label tok entry masked

  while true; do
    if [ "${#RAW_TOKENS[@]}" -eq 0 ]; then
      printf '\n请输入第 %d 个 API Key（或 名称=Key）: ' "$idx"
    else
      printf '\n请输入第 %d 个 API Key（直接回车完成，当前已录入 %d 个）: ' "$idx" "${#RAW_TOKENS[@]}"
    fi

    if ! IFS= read -r raw_line; then
      printf '\n'
      if [ "${#RAW_TOKENS[@]}" -eq 0 ]; then
        err "输入已结束，未录入任何 API Key，安装取消。"
        exit 1
      fi
      break
    fi

    line="$(trim "$raw_line")"
    if [ -z "$line" ]; then
      if [ "${#RAW_TOKENS[@]}" -eq 0 ]; then
        warn "至少需要输入 1 个 API Key。"
        continue
      fi
      break
    fi

    label=""
    tok="$line"
    if [[ "$line" == *=* ]]; then
      label="$(trim "${line%%=*}")"
      tok="$(trim "${line#*=}")"
      if [ -z "$label" ] || [ -z "$tok" ]; then
        warn "格式无效，请使用 名称=Key 或直接输入 Key。"
        continue
      fi
      if [[ "$label" == *.* ]] || [[ "$label" == *,* ]] || [[ "$label" == *\;* ]] || [[ "$label" =~ [[:space:]] ]]; then
        warn "账号名称 \"${label}\" 不能包含点号、空格、逗号或分号，请重新输入。"
        continue
      fi
    fi

    if [[ "$tok" == *,* ]] || [[ "$tok" == *\;* ]] || [[ "$tok" =~ [[:space:]] ]]; then
      warn "请每次只输入 1 把 API Key（不能包含逗号、分号或空白字符），请重新输入。"
      continue
    fi

    if token_already_added "$tok"; then
      warn "该 API Key 已录入，跳过重复项。"
      continue
    fi

    if [ "$do_verify" -eq 1 ]; then
      if ! verify_zai_key "$tok" "$quota_url"; then
        if ! prompt_yn "校验未通过，仍然保留该 Key 吗？[y/N]: " "n"; then
          info "已丢弃，请重新输入第 ${idx} 个 Key。"
          continue
        fi
      fi
    fi

    RAW_TOKENS+=("$tok")
    if [ -n "$label" ]; then
      entry="${label}=${tok}"
      POOL_ENTRIES+=("$entry")
      masked="$(mask_token "$tok")"
      ok "已录入 #${idx} [${label}] (${masked})"
    else
      POOL_ENTRIES+=("$tok")
      masked="$(mask_token "$tok")"
      ok "已录入 #${idx} (${masked})"
    fi
    idx=$((idx + 1))
  done

  if [ "${#RAW_TOKENS[@]}" -eq 1 ]; then
    info "当前录入 1 个 Key（单号模式，仅展示状态栏余量；日后可在 ${SETTINGS_ZAI_FILE} 的 ZAI_AUTH_TOKENS 追加更多 Key）。"
  else
    ok "共录入 ${#RAW_TOKENS[@]} 个 Key，已启用多号粘性主备切换。"
  fi

  # 逗号拼接 ZAI_AUTH_TOKENS
  local tokens_csv=""
  local i
  for ((i = 0; i < ${#POOL_ENTRIES[@]}; i++)); do
    if [ "$i" -gt 0 ]; then
      tokens_csv="${tokens_csv},"
    fi
    tokens_csv="${tokens_csv}${POOL_ENTRIES[$i]}"
  done

  section "4. 安装插件与生成配置"
  install_plugin_files

  local existed_before=0
  [ -f "$SETTINGS_ZAI_FILE" ] && existed_before=1
  write_settings_zai_json "$base_url" "${RAW_TOKENS[0]}" "$tokens_csv" "$SETTINGS_ZAI_FILE"
  if [ "$existed_before" -eq 1 ]; then
    ok "已更新配置文件: ${SETTINGS_ZAI_FILE} (权限 600)"
  else
    ok "已生成配置文件: ${SETTINGS_ZAI_FILE} (权限 600)"
  fi

  section "5. 注册并安装 Claude Code 插件"
  local plugin_ok=1
  local cmd_out=""
  local cmd_rc=0

  cmd_rc=0
  cmd_out="$(claude plugin marketplace add "$TARGET_MOD_DIR" 2>&1)" || cmd_rc=$?
  if [ "$cmd_rc" -eq 0 ]; then
    ok "已添加本地插件市场: statusline-zai"
  elif printf '%s' "$cmd_out" | grep -qi 'already'; then
    ok "本地插件市场 statusline-zai 已存在，正在刷新..."
    claude plugin marketplace update statusline-zai >/dev/null 2>&1 || true
  else
    warn "添加本地插件市场失败 (exit=${cmd_rc}): ${cmd_out}"
    plugin_ok=0
  fi

  cmd_rc=0
  cmd_out="$(claude plugin install statusline-zai@statusline-zai 2>&1)" || cmd_rc=$?
  if [ "$cmd_rc" -eq 0 ]; then
    ok "已安装插件: statusline-zai@statusline-zai"
  elif printf '%s' "$cmd_out" | grep -qi 'already'; then
    ok "插件 statusline-zai@statusline-zai 已安装，正在检查更新..."
    claude plugin update statusline-zai@statusline-zai >/dev/null 2>&1 || true
  else
    warn "安装插件失败 (exit=${cmd_rc}): ${cmd_out}"
    plugin_ok=0
  fi

  section "6. 配置 clz 快捷别名"
  local rc_file alias_written=0 alias_cmd=""
  rc_file="$(detect_shell_rc)"

  if prompt_yn "是否将 clz 快捷别名写入 ${rc_file}？[Y/n]: " "y"; then
    if prompt_yn "clz 是否附带 --dangerously-skip-permissions（自动跳过工具权限确认，默认否）？[y/N]: " "n"; then
      alias_cmd="alias clz='claude --settings \"\$HOME/.claude/settings.zai.json\" --dangerously-skip-permissions'"
    else
      alias_cmd="alias clz='claude --settings \"\$HOME/.claude/settings.zai.json\"'"
    fi
    upsert_alias_block "$rc_file" "$alias_cmd"
    alias_written=1
    ok "已将 clz 别名写入 ${rc_file}"
  else
    info "已跳过别名写入，可随时手动运行:"
    printf '  claude --settings "$HOME/.claude/settings.zai.json"\n'
  fi

  section "安装完成"
  printf '  插件目录:   %s\n' "$TARGET_MOD_DIR"
  printf '  配置文件:   %s (权限 600)\n' "$SETTINGS_ZAI_FILE"
  printf '  接口地址:   %s\n' "$base_url"
  printf '  账号数量:   %d\n' "${#RAW_TOKENS[@]}"
  if [ "$alias_written" -eq 1 ]; then
    printf '  别名文件:   %s\n' "$rc_file"
  fi

  if [ "$plugin_ok" -ne 1 ]; then
    printf '\n'
    warn "插件注册步骤存在异常，请手动执行以下两条命令重试："
    printf '  claude plugin marketplace add "%s"\n' "$TARGET_MOD_DIR"
    printf '  claude plugin install statusline-zai@statusline-zai\n'
  fi

  printf '\n%s下一步使用方法：%s\n' "${C_BOLD}" "${C_RESET}"
  local next_step=1
  if [ "$alias_written" -eq 1 ]; then
    printf '  %d. 使别名生效（或新开一个终端窗口）：\n' "$next_step"
    printf '       %ssource %s%s\n' "${C_CYAN}" "$rc_file" "${C_RESET}"
    next_step=$((next_step + 1))
    printf '  %d. 启动智谱 / Z.AI 会话：\n' "$next_step"
    printf '       %sclz%s\n' "${C_CYAN}" "${C_RESET}"
    next_step=$((next_step + 1))
  else
    printf '  %d. 启动智谱 / Z.AI 会话：\n' "$next_step"
    printf '       %sclaude --settings "$HOME/.claude/settings.zai.json"%s\n' "${C_CYAN}" "${C_RESET}"
    next_step=$((next_step + 1))
  fi
  printf '  %d. 在会话内查看或切换账号：\n' "$next_step"
  printf '       %s/zai%s         查看所有账号 5H/7D 实时额度与状态\n' "${C_CYAN}" "${C_RESET}"
  printf '       %s/zai switch%s  切换到下一个可用账号\n' "${C_CYAN}" "${C_RESET}"
  printf '       %s/zai 1%s       切换到 #1 账号（同样支持 /zai 2 或自定义名称）\n' "${C_CYAN}" "${C_RESET}"
}

main "$@"
