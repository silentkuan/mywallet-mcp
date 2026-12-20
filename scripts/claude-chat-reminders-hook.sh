#!/bin/sh
# Claude Code UserPromptSubmit hook: asks mywallet-mcp for today's chat reminders and prints them, so Claude Code
# puts them at the end of its reply (stdout of this hook is added to the prompt context). Prints nothing when there
# are no reminders, and never blocks the prompt: any error or a slow server just means no reminder this time.
# Settings (~/.claude/settings.json):
#   "hooks": { "UserPromptSubmit": [ { "hooks": [ { "type": "command", "command": "/opt/mywallet-mcp/scripts/claude-chat-reminders-hook.sh", "timeout": 10 } ] } ] }
ENV_FILE="${MYWALLET_ENV:-/opt/mywallet-mcp/.env}"
MCP_URL="${MYWALLET_MCP_URL:-http://127.0.0.1:3000/mcp}"
KEY=$(sed -n 's/^MCP_API_KEY=//p' "$ENV_FILE" 2>/dev/null | head -1 | sed "s/^[\"']//; s/[\"']\$//")
[ -n "$KEY" ] || exit 0
cat >/dev/null # the hook input (prompt JSON) is not needed
curl -s --max-time 5 -X POST "$MCP_URL" \
  -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_chat_reminders","arguments":{}}}' 2>/dev/null |
python3 -c '
import sys, json
try:
    raw = sys.stdin.read()
    line = next((l[5:].strip() for l in raw.splitlines() if l.startswith("data:")), raw.strip())
    text = json.loads(json.loads(line)["result"]["content"][0]["text"]).get("text", "").strip()
except Exception:
    sys.exit(0)
if text:
    print("mywallet 聊天提醒（今天，新加坡时间）：请把下面这几行原样放在这次回复的最后，前面空一行，不要改写或省略。"
          "kjy 回应这些日期提醒说「知道了」时，用 mywallet 的 acknowledge_reminder 标记（说这次都不用再提就加 wholeDate=true）；"
          "月经和补充品那两行不用标记，记录了就会消失。"
          "交通费那行：kjy 报金额就用 add_transaction 记（category Transport，date 填那一天）；说那天没坐车、请假或在家工作，"
          "就用 acknowledge_reminder（id 是 rem-transport，dates 填那几天）。"
          "任务那行：做好了用 finish_recurring_task（outcome done），这次不做用 skipped，只说知道了用 acknowledged。"
          "每月投资：买了用 record_plan_purchase，这个月不买用 skip_plan_month；回调：买了用 record_plan_purchase（带 alertId），不买用 dismiss_investment_alert。")
    print(text)
' 2>/dev/null
exit 0
