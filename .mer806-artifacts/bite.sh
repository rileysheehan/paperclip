#!/usr/bin/env bash
# MER-806 bite matrix: each mutation weakens one guard; record which focused tests catch it.
# Synthetic sentinels only. Restores the sources on exit.
set -u
ROOT="$HOME/src/paperclip-mer806"
cd "$ROOT"
U=packages/adapter-utils/src/server-utils.ts
H=packages/adapters/hermes/src/server/execute.ts
B="$ROOT/.mer806-artifacts/bite.$$"; mkdir -p "$B"
cp "$U" "$B/u"; cp "$H" "$B/h"
restore() { cd "$ROOT"; cp "$B/u" "$U"; cp "$B/h" "$H"; }
trap 'restore; rm -rf "$B"' EXIT

run_set() {
  local a h o c
  a=$(npx vitest run packages/adapter-utils/src/server-only-authority-env.test.ts 2>&1 | grep -E "^ +Tests +[0-9]" | tr -s ' ')
  h=$(cd packages/adapters/hermes && npx vitest run src/server/execute.server-authority.test.ts 2>&1 | grep -E "^ +Tests +[0-9]" | tr -s ' ')
  o=$(cd packages/adapters/hermes && npx vitest run src/server/execute.onspawn.test.ts 2>&1 | grep -E "^ +Tests +[0-9]" | tr -s ' ')
  c=$(cd server && npx vitest run src/__tests__/claude-local-server-authority.test.ts 2>&1 | grep -E "^ +Tests +[0-9]" | tr -s ' ')
  echo "  adapter-utils:[$a] hermes-launch:[$h] hermes-onspawn:[$o] claude-launch:[$c]"
}
mut() { python3 - "$@" <<'PY'
import sys, pathlib
p = pathlib.Path(sys.argv[1]); s = p.read_text(); old, new = (a.encode().decode('unicode_escape') for a in sys.argv[2:4])
assert s.count(old) == 1, (sys.argv[1], old, s.count(old))
p.write_text(s.replace(old, new))
PY
}

echo "FIX (candidate):"; run_set
echo "B0 base sources (both files at the parent commit):"
git show "${BASE:-21a1cd983}:$U" > "$U"; git show "${BASE:-21a1cd983}:$H" > "$H"; run_set; restore

while IFS='~' read -r name file old new; do
  restore
  mut "$file" "$old" "$new" || { echo "$name: did not apply"; continue; }
  echo "$name:"; run_set
done <<'EOF'
M1 no strip of the caller env~packages/adapter-utils/src/server-utils.ts~    stripServerOnlyAuthorityEnv(callerEnv);~
M2 hermes keeps server authority in opts.env~packages/adapters/hermes/src/server/execute.ts~    if (isForbiddenConfigEnvKey(key)) delete env[key];~    void key;
M3 remote gets the unstripped caller env~packages/adapter-utils/src/server-utils.ts~      remoteEnv: opts.remoteExecution ? callerEnv : null,~      remoteEnv: opts.remoteExecution ? opts.env : null,
M4 classifier misses the tool-action signing name~packages/adapter-utils/src/server-utils.ts~  "PAPERCLIP_TOOL_ACTION_SIGNING_SECRET", // tool-action argument signatures~
M5 config filter ignores server-only names~packages/adapter-utils/src/server-utils.ts~    key === "PAPERCLIP_WAKE_PAYLOAD_JSON" ||\n    isServerOnlyAuthorityEnvKey(key)\n  );~    key === "PAPERCLIP_WAKE_PAYLOAD_JSON"\n  );
M6 inherited sanitizer skips server-only names~packages/adapter-utils/src/server-utils.ts~  delete env.PAPERCLIPAI_CMD;\n  stripServerOnlyAuthorityEnv(env);~  delete env.PAPERCLIPAI_CMD;
M7 no final strip after the spawn-target merge~packages/adapter-utils/src/server-utils.ts~        stripServerOnlyAuthorityEnv(childEnv);~
M8 case-sensitive classifier~packages/adapter-utils/src/server-utils.ts~  return SERVER_ONLY_AUTHORITY_ENV_KEYS.has(key.toUpperCase());~  return SERVER_ONLY_AUTHORITY_ENV_KEYS.has(key);
EOF
