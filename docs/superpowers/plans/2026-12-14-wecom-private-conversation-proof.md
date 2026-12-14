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
