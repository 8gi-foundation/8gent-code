# Instances (no table at all)

Three failures were recorded during the session. The first shipped green, the
second shipped green, and the third was withdrawn after `merge-base` proved the
fork was 0 ahead and 109 behind. None of that is a table, so none of it is
linted, which is exactly why this file is rejected instead of quietly accepted.