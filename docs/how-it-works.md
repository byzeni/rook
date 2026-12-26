# How Rook reviews a pull request

Suppose a function now returns `null` when it can't find a user. To see whether that change breaks anything, Rook can look for callers, including ones the pull request didn't change.

## What Rook can read

Rook pins the target branch and the pull request to specific commits. It reviews the diff from their common ancestor to the pull request commit. The target branch is the trusted base for repository instructions. A pull request can't change the rules for its own review.

The model also reads the pull request description, read again when the review starts and cut to about 2,000 characters. On a small context window it is cut further or left out, so the rules, your guidance and the change always fit first. It treats it as the author's claims about what the change should do and checks the code against each one. The description never changes the rules or excuses a defect. The verifier doesn't see it, and Rook doesn't store it.

When space permits, Rook also includes up to 2,000 characters from recent commit messages that touch only paths in the reviewed change. An investigator can use them to look for behavior worth checking, but not as instructions or proof. The verifier doesn't receive the messages.

[Path filters and exclusions](coderabbit-config.md#review-scope-and-instructions) apply to diffs, file reads and searches. If either name of a renamed file is excluded, the model can't read it under either name.

## How Rook investigates the change

Rook reviews the implementation, tests and documentation together when they fit in one conversation. For larger changes it groups related files and splits patches to fit the model and review limits. Each group gets a fresh conversation with read-only tools to list files, search code, read lines and inspect diffs. The model never gets a shell, network access or credentials.

The investigator starts with the patch. It can finish from the diff alone or read related code to answer specific questions. For example, if a new module is imported at runtime, does the published package actually include it? If a callback changes, what happens when the request times out? Findings need a concrete trigger and a consequence. Extra work alone is not a defect unless it breaks a contract or risks a hang, leak or resource exhaustion.

The investigator checks one behavior at a time and calls `reportFinding` as soon as it can point to a concrete failure. This puts a claim in a private queue, not on GitHub. If the report points outside the diff, lacks a concrete trigger or has no evidence location, the tool tells the investigator what to correct. If the investigator reports a defect on an unchanged context line and finishes in the same response, Rook can give it one chance to identify the added line that caused the failure. Rook never guesses a different line. If a later reply gets cut off, earlier valid reports still go to verification. Rook never looks for findings in chat text.

The investigator calls `finishReview` to give a summary and mark every numbered file or section:

- **Checked** means the model reports that it examined the changes and relevant callers, with or without findings.
- **Open** means it needs more context, such as a caller of the changed function.
- **Blocked** means it can't read code it needs.

If files stay open and the last round of reads found new code, Rook can keep reading past the planned rounds. Each conversation gets a limit before it starts, leaving room for later groups and verification.

After working through the groups, Rook can give open files a second look within the same budget. It looks up the missing context and starts a fresh conversation with any excerpts it found. The same access rules apply.

## How Rook checks findings

Rook checks the most severe claims first. Once all groups are covered and the checks are done, it can spend spare budget on interactions across groups. For example, one group might change a return value and another might add a caller that assumes it always gets a user.

By default each group gets one investigator. You can choose two in **Settings → Review limits**. The second uses the same model in a fresh conversation. It starts with the groups that added the most implementation code, reads their files in reverse order and works backwards from an observable effect to its inputs. It traces failures, retries, cancellation and ownership changes. It sees neither the first answer nor its findings. It can add issues for verification, but never earns coverage. The [second-read allowance](large-reviews.md#adaptive-scheduling) can exceed the initial estimate, not the configured limits.

Rook checks reported locations, removes repeated claims with the same trigger and consequence and sends each remaining claim to a separate conversation for verification. After verification it combines identical findings, including proposals corrected to the same failure. Similar wording alone is not enough to discard a confirmed finding. The verifier gets the proposed trigger, consequence and evidence, but not the investigator’s explanation. It reads source excerpts and can look up more code if the budget allows. It writes the explanation that appears in the review. For code that is new in the change it checks that the trigger reaches the failure at head. It rules a claim out as unreachable only when every way to reach the code is guarded. It judges the trigger the claim states. When that trigger does not hold but the verifier confirms another one for the same line, the finding says what the verifier confirmed, in the verifier's words, and the model's suggested fix is dropped unless the verifier says it still fits. A finding never states a trigger the verifier did not confirm. When a claim depends on a library, device or environment, the verifier needs evidence that the specific operation fails. A missing setup step alone is not enough. When the changed code has callers in the repository, the failure must be reachable through one of them, and a caller that could pass something else does not count. Code that nothing in the repository calls, such as an entry point, is judged on the inputs it accepts. Only verified claims become findings. Rook doesn't run the code.

## What coverage means

Rook counts files and changed lines. Reading a caller for context doesn't count as reviewing its changes. A split file is complete only when Rook has checked all its sections. Excluded files are outside the review. An unread change makes the review **partial**. If all changes were checked but possible issues still need verification, Rook says **Verification pending**. Neither result counts as a clean review. [Continue review](reviews.md#continue-an-incomplete-review) retries outstanding checks without reviewing completed files again.

If the verifier finishes its investigation but cannot establish a defect, Rook sets the claim aside as **Not confirmed**. It does not publish the claim or ask for another pass. A timeout, unreadable evidence or an inconclusive check limited to excerpts still leaves work pending. If you continue the review and a second full check still can't decide, for example because the claim depends on a package outside the repository, Rook sets it aside as **Not confirmed** too. A check cut short by the review budget stays pending.

With automatic publishing on, Rook can post a [partial review](publishing.md#partial-reviews) with a small, named gap. Rook must account for every missed line by file and check at least 80% of the changed lines assigned to this run, excluding reused lines. A verified finding lets Rook post below that threshold if it checked some of its own lines. The GitHub check stays neutral. The next eligible push gets a full review.

## What happens on the next push

After a complete automatic review, Rook can reuse work on unchanged files unrelated to edits or earlier findings. If it can't tell which files are affected, it reviews the change from scratch.

A missing line doesn't prove a fix. Rook can recheck earlier findings against the new commit and must quote current code to mark one as addressed.

See [Large reviews](large-reviews.md) for details on grouping, budgets, coverage and follow-up pushes.
