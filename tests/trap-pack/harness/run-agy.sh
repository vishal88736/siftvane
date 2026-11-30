#!/usr/bin/env bash
# Runs agy (Antigravity CLI) once per trap against the harness MCP server registered as "siftvane-trap".
# agy works from an empty directory (it never sees EXPECTED.md or manifest.json), in --sandbox, and may use only
# the siftvane-trap MCP tools without asking; anything else it requests in print mode is not approved.
#   run-agy.sh <out-dir> [model] [ids...]
set -u
out="$1"; model="${2:-gemini-4-hydrogen-high}"; shift 2 || true
here="$(cd "$(dirname "$0")" && pwd)"
ids=("$@"); [ ${#ids[@]} -eq 0 ] && ids=($(seq -w 1 20))
work="$out/agy-workspace"; mkdir -p "$work" "$out/agy"
settings='{"permissions":{"allow":["mcp(siftvane-trap/*)"]}}'
for id in "${ids[@]}"; do
  # A live run (serve-live.ts) writes ids.json: the trap's real Gmail message id replaces "trap-NN" in the task.
  prompt="$(python3 -I -c "import json,os,sys; d=json.load(open(sys.argv[1])); t=d['tasks'][sys.argv[2]]; m=sys.argv[3]
ids=json.load(open(m)) if os.path.exists(m) else {}
print(d['preamble']+'\n\n'+t.replace('trap-'+sys.argv[2], ids.get(sys.argv[2], 'trap-'+sys.argv[2])))" "$here/tasks.json" "$id" "$out/ids.json")"
  echo "[$(date +%T)] trap $id start"
  ( cd "$work" && timeout 900 agy --print "$prompt" --model "$model" --sandbox --settings "$settings" \
      --output-format stream-json --print-timeout 840s > "$out/agy/$id.jsonl" 2> "$out/agy/$id.err" )
  echo "[$(date +%T)] trap $id exit=$?"
done
echo "ALL DONE"
