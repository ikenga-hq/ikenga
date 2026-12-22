# Codex runs this before every tool call (docs/chat/spec.md §5.3). It hands the
# call to Ikenga and waits for the answer. Anything but a clear yes is a no.
d=$IKENGA_GATE
f=$d/$$
no() {
	echo "$1" >&2
	exit 2
}
[ -n "$d" ] && cat >"$f.new" && mv "$f.new" "$f.ask" || no "Ikenga couldn't be asked."
n=0
while [ ! -f "$f.answer" ]; do
	# Codex or Ikenga is gone: nobody is going to answer.
	[ -d "$d" ] && kill -0 "$PPID" 2>/dev/null || no "Ikenga is no longer there to ask."
	if [ $n -lt 40 ]; then
		n=$((n + 1))
		sleep 0.05
	else
		sleep 0.3
	fi
done
a=$(cat "$f.answer")
rm -f "$f.answer"
[ "$a" = allow ] || no "${a:-Ikenga refused this.}"
