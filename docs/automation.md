# Automatic reviews

Turn on automatic reviews under **Repositories**. Rook follows pull requests **opened after you turn it on**, including later pushes to those PRs. Pushing to an older PR won't opt it in. To review an older PR, use **New review** or a [review command](coderabbit-config.md#review-commands).

## Repository modes

| Mode | When Rook reviews | What gets posted |
| --- | --- | --- |
| Manual only | You start a review in Rook | Nothing unless you publish a completed review |
| Automatic · Private | Eligible PRs, pushes and maintainer commands | Nothing unless you publish a completed review |
| Automatic · Publish to GitHub | Same triggers as private automation | [Progress and results](publishing.md), including qualifying partial reviews |

For posting, grant the App **Pull requests: Read and write**, approve the installation change and confirm the publishing mode. No workflow runner, build or initial manual review is required. Keep untrusted contributions manual. Drafts and forks can only be reviewed privately from Rook.

**Settings → Review defaults** sets the mode and summary placement for repositories Rook discovers in the future. The initial defaults are **Manual only** and **PR description**. [Setup](setup.md) changes the mode to automatic private for **Read only** or automatic publishing for **Post reviews**. Check these settings before adding more repositories. A sync preserves existing choices. If you rename or transfer a repository, or change your GitHub username, the next sync updates the name on saved reviews too.

For an automatic default, the cutoff is the time Rook discovers the repository. It survives restarts and switches between the two automatic modes. **Manual only** clears posting. Enabling automation again sets a new cutoff. Repositories enabled before Rook started recording cutoffs keep following existing PRs until you disable and re-enable them.

## Which pull requests qualify?

Rook needs the creation time for a new subscription and the repository's actual default branch. Before queueing work, it reads the root [CodeRabbit configuration](coderabbit-config.md#automatic-review-rules) at the pinned target commit. If the read fails, Rook skips that target and retries on a later poll.

### Target branches

Under **Repositories → Target branches**, choose one of the following:

- **Follow repository rules** (default) includes the default branch plus `reviews.auto_review.base_branches`.
- **Default branch only** ignores extra branches from YAML.
- **All branches** accepts any target.
- **Default branch and patterns** adds your patterns instead of the repository's.

These choices override only the branch list. Patterns are case-sensitive RE2 expressions, not file globs. They match anywhere unless anchored. Use `^release/.*$` to add release branches or `.*` for all branches. Supply up to 32 simple patterns of at most 256 characters each.

### Skip pull requests

Under **Repositories → Skip pull requests**, enter author logins or title keywords. You can add `github-actions[bot]` in one click to skip Release Please and other PRs opened by that account. The server logs an author or title skip once per push rather than every poll.

Logins match exactly, including case. Title keywords ignore case. If the first or last character is a letter, digit or underscore, that edge must fall on a word boundary. For example, `WIP` matches `WIP: search` but not `swipe`. A match in either your lists or the supported repository lists skips the PR. Your lists work with both YAML versions.

To skip a single PR, put `@rook ignore` or `@coderabbitai ignore` on its own line in the **PR description**, outside code. Remove the line to allow reviews again on the next push. Rook checks the description for eligibility but doesn't store it with the review, display it or send it to the model. The publisher separately checks the live description for [summary placement](publishing.md#summary-placement).

Manual reviews and authorized review commands still work on skipped PRs. A label change can make a PR eligible, but doesn't rerun a head Rook has already reviewed for that target.

### Pause one pull request

Comment `/rook pause` on a pull request to stop automatic reviews there. Rook cancels queued and running automatic reviews of that PR and skips later pushes. Reviews you request with a command still run. Comment `/rook resume` to turn automatic reviews back on. Rook then reviews the latest changes once, if they still qualify, instead of every push it missed. The inbox and the review header show **Paused** while a pause is in place. See [review commands](coderabbit-config.md#review-commands).

## New pushes and closed PRs

When Rook sees a new eligible head, it replaces queued automatic work, stops stale investigation and verification, and queues the new revision. When a PR closes or merges, Rook stops automatic reviews at the next poll. Reviews you started yourself stay pinned and keep running. Rook can't retract model requests or GitHub writes already sent.

See [how Rook compares pushes](reviews.md#compare-pushes) for when it can reuse an earlier review.

## Instant updates

Rook polls GitHub every 30 seconds by default, with a small random delay. Polling still runs with a webhook. A delivery simply asks Rook to check a repository sooner, so a push or comment can trigger a check within seconds. Rook reads the current PR, commands and permissions from GitHub’s API, not from the payload.

**New App:** If you create the App from Rook at a public HTTPS address, the manifest includes the webhook and events. GitHub supplies the secret.

**Existing App:**

1. Open Rook at its public HTTPS address. Loopback and plain HTTP addresses won't work.
2. Go to **Repositories → Instant updates → Set up instant updates**. Rook generates a secret and sets the App’s webhook URL to `https://<your-rook>/api/github/webhook`.
3. In the App settings on GitHub, tick **Active** under Webhook and subscribe to **Pull request**, **Issue comment** and **Pull request review comment**. GitHub's API can't do these steps for Rook. You may need to grant **Issues: Read** first. Without the review comment event, [replies in review threads](learnings.md) still arrive with the next poll.
4. Check **Instant updates** for the delivery time after the first event arrives.

Behind an authentication proxy such as Authelia or Authentik, allow only `POST /api/github/webhook` through without a browser login. GitHub can't sign in. Rook [verifies the delivery signature](security.md#webhook-authentication) whether it arrives through the proxy or directly.
