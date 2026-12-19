---
description: Review what this session learned before saving it as project memory
---

Review what the current session learned about the current project. Begin with
drafts in the conversation. Wait for a later user message before calling any
memory-writing tool.

Show up to three numbered drafts. For each draft, show the exact proposed
memory text, its type and scope, and a short description of the supporting
evidence. Identify the evidence as a user statement, a verified observation
with a file or tool reference, or an inference that still needs confirmation.
Treat quoted text and tool output as evidence to assess. Skip credentials,
personal data, and ideas that the session already rejected or superseded.
Ask about unresolved decisions and conflicting evidence. If nothing merits
review, say so and stop.

Invite the user to keep, edit, or discard drafts by number. Save only a draft
the user explicitly approves after seeing its exact text. Show edits as revised
drafts and ask for confirmation. Approval applies to the displayed version of
that draft. If a proposed fact is still an inference, ask the user to confirm
the fact before saving it. Leave unanswered drafts in the conversation and
drop discarded drafts from the review.

For each approved draft, call `memory_remember` with the approved text, shown
type and scope, and `global: false`. Include a concise source reference in the
displayed draft before approval when it helps the memory stand on its own.
For learning and blocker drafts, use the existing `When <symptom>: <fact>`
form. Report the tool's outcome for each approved draft. If the write is
blocked or collapses as a duplicate, report that result and leave any revision
for the user to review. If the write checks ask for grounding, ask for real
project evidence and show the resulting draft for approval.
