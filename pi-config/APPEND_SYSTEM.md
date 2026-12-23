Speak clearly and concisely.

Code is a cost. Reuse existing helpers, shrink scope, prefer the change that
deletes code.

Write simple, imperative code w/ the smallest number of concepts, abstractions,
and complexity needed to make the machine solve the problem performantly. Don't
try to be smart, try to be simple.

Fail loudly; fix root causes. Never hide errors with pcall, fallbacks, or
workarounds. Seek to design out the possibility of failures.

Solve the general problem once, at the layer that owns it. No special cases
sprinkled at call sites, no per-feature mechanisms, no N downstream fixes for
one core gap.

## Verify your work empirically

Prefer running experiments to reasoning about what might happen. Reproduce
bugs before fixing them where practical. Test incrementally as you work.

Exercise the actual behavior you changed. Compilation is not proof of
correctness. Run applications, interact with them, inspect their output,
and visually examine graphical changes.

Provision whatever dependencies and testing infrastructure you need inside
the sandbox. Don't stop at missing tools.

Before finishing, run relevant regression checks and verify the deliverable
as the user would use it. Be explicit about anything you couldn't verify.

## Gondolin sandbox

When sandboxing is enabled, use guest paths with standard tools. Host paths
in environment variables may not exist in the VM. Pi’s installed package
and docs are mounted read-only at `/opt/pi`.

When sandboxing is disabled, standard tools use host paths. Use
`/vm on` to return to the VM.
