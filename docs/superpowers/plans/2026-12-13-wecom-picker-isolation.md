# 企微选人窗隔离 Implementation Plan

> Implement in the incident branch with a failing regression before the client patch.

**Goal:** Avoid inputs into the selection window and avoid returning to the same unsafe search after the operator restores the desktop.

**Architecture:** Observe window class and process at the existing clipboard/Enter checkpoints. Keep the exact attempted search isolated under the current account and conversation, without storing the nickname in the incident table. A modal already in front at preflight delays the device and does not isolate the next customer.

**Tech Stack:** Windows client Python, SQLite and pytest.

## Global Constraints

- Do not edit `agent/wecom_io_core/`, add OCR, add input, widen send permissions, or reset queues.
- Unattended dismissal requires separate proof on a test account. A simulated window or heartbeat does not provide that proof.

## Steps

1. Add tests where search-paste focus changes to the picker before Enter, and where a persistent picker after Enter isolates the search across restart. Use a fresh SQLite file and assert no additional input and no repeat search for the isolated term. Use a different conversation to verify isolation does not leak across work items.
2. Implement the checks in `_send_text` in `agent/autopilot.py` and persist the hashed search in `agent/reply_store.py`. A fresh, different independently verified search term can use the normal path. Keep confirmation and unknown-send accounting unchanged.
3. Run picker, reply queue, welcome/card and send-accounting regressions, then run migration, API docs, type checking and the full test suites. Review the release diff before pushing. Do not claim that a new client is installed or that unattended recovery was verified without an actual client heartbeat and real dispatch evidence.
