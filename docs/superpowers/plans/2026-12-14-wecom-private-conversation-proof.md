# WeCom private conversation proof implementation plan

**Goal:** Keep the intended private conversation, the actual Windows selection and the observed outbound message as three separate facts.

**Architecture:** Reuse the existing conversation keys, send orchestration and receipt ledger. Verify the missing Windows observation using an isolated, read-only toolbar probe before allowing it into the unattended send path.

**Constraints:** No OCR, title-based identity, remark changes, extra input actions, edits to the frozen I/O core, live test messages or automatic replay of ambiguous historical tasks.

- [x] Cover the existing bridge receipt endpoint with a queued manual private reply. Verify that a wrong or incomplete conversation ID cannot mark it sent, that an identical historical terminal receipt can be replayed, and that unresolved commands expire into a state that prevents blind retry.
- [x] Extend `DeviceBridgeStore.receipt`'s existing conversation match check to ordinary `S:` commands and document the behavior of the existing endpoint. Keep the independent observed message reconciliation and receipt timing unchanged.
- [x] Simulate the frozen sender reporting failure after submit in the Windows orchestration tests. Verify the outcome stays unknown and does not count toward failures that stop the entire worker. A failure before submit keeps its existing status.
- [x] Prepare a separate, read-only official customer ID probe and test its behavior with mock SDK responses. Keep it off the production send path.
- [ ] On an authorized test Windows device, validate a trusted account and conversation mapping, then switch between two controlled customers with matching or similar nicknames, a group and self-chat. Include renaming a test customer and switching away while an observation is pending. Require a fresh observation or invalidation on each switch. The tool must work without an operator reopening it for every send.
- [ ] After actual Windows acceptance, wire a verified provider into the existing post-search, before-draft, pre-paste and pre-submit gates for text and each attachment. Treat missing or stale evidence as unproven; keep uncertain results on the ledger. A probe failure leaves this production gate unactivated.
- [ ] On the test account, confirm that each observed outbound is tied to the original private conversation and the relevant part of the send. Cover confirmed text followed by an unconfirmed location card, and verify that recovery never repeats the already confirmed text.

### Independent fix: reconcile opening cards before searching

The ready-card recovery path currently searches for the customer's nickname before checking whether the card is already present. A short nickname can therefore leave a delivered card pending. This fix only recognizes an existing outbound; the separate Windows identity gate still applies to any actual send.

- [x] In `backend/tests/test_contact_welcome.py`, stage a ready card for a symbol-only nickname. Insert a matching SQLite outbound after the recorded welcome text and verify that recovery marks it sent without looking up a search term or opening a window. Verify that two matches, a card from another conversation, and a card before the welcome do not mark it sent. Run the test once against the old code.
- [x] In `agent/autopilot.py`, read the current account's anchored history before nickname lookup. Reuse the existing historical card matcher. Only a unique, unclaimed match can close a ready task. In `agent/reply_store.py`, record the match with a conditional update so it cannot replace an in-flight task or claim another task's outbound.
- [x] Run the opening-card, reply-delivery and queue regressions. Neither the actual send path nor the frozen sender changes. Roll back the code independently if needed; preserve all ledger entries and receipts.

The new receipt describes historical reconciliation. A matching record confirms the card reached the conversation; it does not identify whether an operator or AI sent it.

### Independent fix: leave the turn available when a search is already isolated

The sender already blocks a search that led to the contact picker. Opening-card and partial-reply recovery used to make the same call before checking this, so a known block could waste the turn and cool-down. Check the persisted picker isolation before either recovery path reserves a send.

- [x] In `backend/tests/test_contact_welcome.py` and `backend/tests/test_send_outcome_accounting.py`, queue two conversations and isolate the first search using the real ledger. Require opening/reply recovery to select the second conversation in the same pass and leave the first without a new send attempt.
- [x] Run the new cases with the existing queue and desktop-block tests. A picker that is actually open still blocks all desktop sends until the window is available.
