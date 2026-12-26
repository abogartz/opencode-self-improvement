# Writing for readers

If you write or review a page here, help your reader do one thing.
Start with what they can accomplish and how they can tell it worked.

## Before you open a PR

1. **Name the reader and the task.** An installer needs a working command.
   Someone maintaining an adapter needs to know what the command calls.
   Give them separate paths if the steps differ.
2. **Write to “you”.** Lead with the common case, its expected result and
   one way to check it. Put details about how it works under their own
   heading. Keep a warning before the step if it changes whether you
   should take that step. Move rare failures next to their remedies.
3. **Explain a term where it first appears.** Try “Open a new session
   (a conversation with its own history).” Or link the word to its entry
   below. Use “access key” for a credential when the page also discusses
   model usage.
4. **Make the page easy to scan.** Use headings that answer questions,
   numbered steps for a sequence and a table for choices. Keep one idea
   per paragraph. Add the page to the [index](README.md).
5. **Verify the current tree.** Run the command in a clean directory.
   Check defaults in the code that reads them and compare output with
   what you quote. Explain what counts, the time window and what you
   leave out. Link to the source of a changing total. For a measured
   result keep the sample, setup and limits with the number.

## Terms you can link to

### Session

One conversation with its own history.

### Harness

The program you use to run the agent, such as OpenCode.

### Compaction

Replacing earlier conversation with a shorter summary so there is room to continue.

### Prompt

The input you send to the model for a reply.

### Store

The directory where the plugin keeps memories and related files.

### JSONL

A text file with one JSON value on each line.

### Token

A piece of text a model processes. Providers can count these units when
billing you. In sign-in instructions, the same word can mean a secret
credential that grants access. Call it an “access key” to avoid confusion.

### Seat

In a benchmark, the model and setup used for a run. For capture limits, a slot for one concurrent review. Say which you mean.

### Arm

One condition in an experiment, such as running with memory turned off.

### Ride

A memory “rides” a request when the plugin includes it in what the model receives. Prefer “includes”.

### Grounding

Checking a claim against a source you can inspect, such as a project file.

### Host shutdown grant

The time an application promises to give a plugin to finish work before it exits.

## Two edits to try

### Lead with the result

Before, from the [README benchmark](https://github.com/abogartz/opencode-self-improvement/blob/0ea16842b9eda58458083e0574dd698eef1b3e24/README.md#what-memory-is-worth-measured).

```md
| **Transport.** A fact learned in one session reaches a later session that provably cannot obtain it any other way | 5 per arm, with the empty-store floor verified first | `evo/Qwen3.8-Flash-Next-UD-Q4_K_XL`, local seat behind a recording proxy | empty store **0/5** (every failure: the artifact was never written), same store seeded **5/5**. Fixture leak-checked: no form of the answer is in any file the agent sees |
```

**After.** Can your agent use a fact you saved in an earlier conversation?
We [asked it to write a tax rate](https://github.com/abogartz/opencode-self-improvement/issues/391)
to `out/declaration.json`. With an empty memory directory it never wrote
the file in five attempts. After we saved the rate in that same directory
as a memory, the agent wrote the correct value in all five runs.

We tested the empty directory first and checked that the files the agent
could read contained no answer. We ran `evo/Qwen3.8-Flash-Next-UD-Q4_K_XL`
locally and recorded the requests through a proxy. This measures task
completion on one setup.

### Put the privacy decision first

Before, from the [archived oh-my-pi README](https://github.com/abogartz/opencode-self-improvement/blob/3d48b1dac0cd03d00b1be1b1f02bb34dbe9a49a0/README.oh-my-pi.md).
Both passages describe the old adapter. Use the [current adapter guide](https://github.com/abogartz/ocsi-oh-my-pi) for installation.

```md
**Auto-capture is enabled by default in interactive/RPC sessions.** It makes an
additional call to your selected model using conversation text after a
best-effort credential scrub; thinking blocks and raw tool results are excluded.
In print/JSON mode the default request deadline does not fit oh-my-pi 19.2.1, so
those runs record a refusal before generation.
```

**After.** In interactive and RPC modes, automatic capture sends your
conversation to your chosen model in an extra request by default.
It leaves out internal reasoning and raw tool results. It tries to remove
credentials but can miss them.

To turn off automatic capture, open or create `oh-my-pi.json` in your
memory directory. Set `"autoCapture": false` in the JSON object and
restart oh-my-pi.

**Using print or JSON mode on 19.2.1?** The default request needs more
time than the application allows, so capture records a refusal before
calling the model.

## Check your changes

Run `bun test ./test/host/docs-jargon.test.ts ./test/host/doc-links.test.ts`.
The first test checks the README and every Markdown page under `docs/`.
For a first use, the check recognizes short explanations in parentheses
that start with “a”, “an” or “the”. You can also link the term to this
guide, for example `[session](STYLE.md#session)` from the docs index.
Each unexplained term counts once per page, including
forms such as “riding” and “rode” under “ride”. Code samples do not count.
The test separately counts pages that use “token” for both model usage
and credentials, even if the first use has an explanation.
These checks recognize writing patterns. Read the explanation yourself
to make sure it helps.

Lower the ceilings when you remove violations. Keep existing limits when
adding pages. See [#660](https://github.com/abogartz/opencode-self-improvement/issues/660)
for a separate set of edits to existing pages.
