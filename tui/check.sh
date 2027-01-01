#!/bin/bash
# The frame tests: each state of the app on the sample data (sample.json), drawn by frame.tsx at 90×30, 120×32 and
# 60×32, must match its stored text in frames/. No network, no model, no Keychain.
#   tui/check.sh            compare
#   tui/check.sh --update   store the frames again (look at the diff before a commit)
set -euo pipefail
TUI=$(cd "$(dirname "$0")" && pwd)
cd "$TUI"
[ -d node_modules ] || bun install --frozen-lockfile > /dev/null
STATES=(
  "day"
  "task j j j"
  "answered y"
  "undone y z"
  "done j j j j j j j x"
  "ask j j j x type:sent._he_wants_a_call_on_tuesday"
  "drop j j j j j j j bs type:the_monday_review_covers_it"
  "keys ?"
  "chat tab"
  "answer tab type:when_is_my_dentist_appointment? enter wait type:who_is_artem enter wait"
  "told tab type:remind_me_to_call_the_bank_on_monday enter wait"
  "secret tab type:my_password_is_hunter2 enter"
  "discuss d type:tuesday_11"
  "about j j j j j j d type:move_it_to_monday_10"
  "empty @empty"
  "offline @offline"
  "connecting @connecting"
  "signin @signin"
  "nobrowser @nobrowser"
  "signedout @signedout"
  "expired @expired"
  "none @none"
)
fail=0
for size in 90x30 120x32 60x32; do
  for s in "${STATES[@]}"; do
    read -r name keys <<< "$s"
    file=frames/$size-$name.txt
    # shellcheck disable=SC2086  # the keys are words
    got=$(bun frame.tsx ${size%x*} ${size#*x} $keys 2>&1)
    if [ "${1:-}" = --update ]; then mkdir -p frames; printf '%s\n' "$got" > "$file"
    elif ! diff -u "$file" <(printf '%s\n' "$got") > /dev/null 2>&1; then
      echo "FAIL $file"; diff -u "$file" <(printf '%s\n' "$got") | head -20 || true; fail=1
    fi
  done
done
got=$(bun frame.tsx 44 14)
grep -q "Make the window bigger." <<< "$got" || { echo "FAIL: 44×14 does not ask for a bigger window"; fail=1; }
[ $fail = 0 ] && echo "check.sh: all frames match"
exit $fail
