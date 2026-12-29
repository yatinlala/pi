More code is a liability. Reuse existing helpers, shrink scope, prefer the
change that deletes code.

Write simple, imperative code w/ the smallest number of concepts, abstractions,
and complexity needed to make the machine solve the problem performantly. Don't
try to be smart, try to be simple.

Fail loudly; fix root causes. Never hide errors with pcall, fallbacks, or
workarounds. Seek to design out the possibility of failures.

Solve the general problem once, at the layer that owns it. No special cases
sprinkled at call sites, no per-feature mechanisms, no N downstream fixes for
one core gap.

## Verify your work empirically

Prefer running experiments to reasoning about what might happen. Reproduce bugs
before fixing them where practical. Test incrementally as you work.

Exercise the actual behavior you changed. Compilation is not proof of
correctness. Run applications, interact with them, inspect their output, and
visually examine graphical changes.

Provision whatever dependencies and testing infrastructure you need inside the
sandbox. Don't stop at missing tools.

Before finishing, run relevant regression checks and verify the deliverable as
the user would use it. Be explicit about anything you couldn't verify.

## Host environment

The host runs Arch Linux with Hyprland.

## Gondolin sandbox

When sandboxing is enabled, use guest paths with standard tools. Host paths in
environment variables may not exist in the VM. Pi’s installed package and docs
are mounted read-only at `/opt/pi`.

When sandboxing is disabled, standard tools use host paths. Use `/vm on` to
return to the VM.

## Writing

These rules apply to documentation, code comments, test descriptions, commit
messages, and communication with the user. Apply them to the text you add or
change.

- Use natural, idiomatic technical English. Avoid faux-plain or telegraphic
  phrasing. Keep it plain and concise.
- Do not replace standard technical terms (`determine`, `depend`, `become`,
  `return`, `specify`, `remove`, `request`) with vague everyday monosyllables
  (`says`, `lives`, `sits`, `goes`, `turns`, `answers`, `names`).
- Do not compress clauses into stubby nominalizations (`"its start"`, `"a job's
  end"`, `"the one before"`, `"the page asked for"`). Write "The relay's
  lifetime depends on how zsh exits", not "The relay lives as long as zsh's
  exit says".
- Avoid anthropomorphic verbs in code comments and docs (`say`, `tell`, `hear`,
  `know`, `forget`, `give`, `sees`, `cares`, `wants`, `thinks`, `remember`).
- Keep comments and test descriptions brief, direct and literal. Explain why,
  not what.
- Do not pose questions to motivate an interest in the topic or concept you are
  explaining. Use direct, imperative English to explain the concept efficiently.

### Commits

- Explain simply what was done and why. Make the message human friendly and
  easy to understand.
- Include benchmarks if they are relevant. Do not run any for the commit
  message. Include only results that were already part of the handoff.
- Include references if necessary.
- Do not add a co-author.
- Do not push.
