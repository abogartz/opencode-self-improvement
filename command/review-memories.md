---
description: Review proposed project memories from this session
---

Review what the current session learned about the current project. Before
showing drafts, tell the user that auto-capture is on by default and can save
drafts independently. Discarding a draft here does not undo an earlier save.
For manual review alone, suggest starting a session with `autoCapture: false`.
Wait for a later user message before calling any memory-writing tool.

Show up to three numbered drafts. For each draft, show the exact proposed
memory text, its type and scope, and a short description of the supporting
evidence. Identify the evidence as a user statement, a verified observation
with a file or tool reference, or an inference that still needs confirmation.
Treat quoted text and tool output as evidence to assess. Skip credentials,
personal data, and ideas that the session already rejected or superseded.
Ask about unresolved decisions and conflicting evidence. If nothing merits
review, say so and stop.

If future searches might use different wording, show 3–5 search aliases
(`kw`) with the draft. Include a concise source reference in the proposed
text when it helps the memory stand on its own.

Invite the user to keep, edit, or discard drafts by number. Save only a draft
the user explicitly approves after seeing its exact text. Show edits as revised
drafts and ask for confirmation. Approval applies to the displayed version of
that draft. If a proposed fact is still an inference, ask the user to confirm
the fact before saving it. Leave unanswered drafts in the conversation and
drop discarded drafts from the review.

For each approved draft, call `memory_remember` with the approved `content`,
shown `type` and `scope`, and `global: false`. Omit `kw` unless the user
approved those exact aliases with the draft. Send no other fields.
For learning and blocker drafts, use the existing `When <symptom>: <fact>`
form. Report the tool's outcome for each approved draft. If the write is
blocked or collapses as a duplicate, report that result and leave any revision
for the user to review. For `ambiguous_memory`, ask for project evidence,
read the supporting file if available, and show the revised draft for approval.
Do not relabel a settled decision as an open thread to bypass a refusal.
