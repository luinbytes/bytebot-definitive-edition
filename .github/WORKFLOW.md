# Workflow

Lu's one workflow for every repository and every agent. The canonical copy is
`WORKFLOW.md` in `luinbytes/workflow`. Each repo carries a synced copy at
`.github/WORKFLOW.md`; never edit a copy, change the canonical file instead.

A repo's `AGENTS.md` gives the repo's values (branches, checks, local gate) and
may add stricter rules. It never loosens anything here.

## 1. Who decides

Lu merges, promotes, releases and deploys. Agents prepare the work and stop at
a pull request that is ready for his review. A message, label, board post or
review never authorises a merge; only Lu does, or a delegation he gives for one
named piece of work.

## 2. Branches

- **Release branch** (the default branch, `main` or `master`): what ships. No
  direct commits.
- **Integration branch** (`nightly`, where the repo has one): all work lands
  here first. Where a repo has no `nightly`, the release branch is also the
  integration branch.
- **Task branches**: one short-lived branch per change, cut from the
  integration branch, named `task/<slug>` or with the repo's own prefix
  (`feat/`, `fix/`, `docs/`, `chore/`, `sync/`). Delete it when its PR merges
  or closes.
- **Promotion**: one PR from the integration branch into the release branch.
  That PR is the release gate.
- **Forks**: sync upstream on a `sync/` branch into the integration branch.
  Never open a PR on the upstream repo. Name the fork explicitly in PR
  commands (`gh pr create -R luinbytes/<repo> --base <integration branch>`).

## 3. Branch protection

On the release branch and the integration branch:

- pull request required (zero approvals; Lu merges);
- force pushes blocked, deletion blocked;
- the repo's required checks, when it has CI.

Never lower a protection to get a change in.

## 4. Checks

- Run the repo's local gate before pushing and report its output.
- Required CI checks must be green on the PR's latest commit. Never skip,
  disable or weaken a check to pass.
- A ready PR gets an automatic Codex review. Read every finding. Fix the valid
  ones in the same PR; answer the wrong ones on the PR with the reason. Repeat
  until the review of the latest commit has nothing outstanding.

## 5. Issues

- Issues live in the repository that the work lands in.
- An issue must stand alone: what is wanted, why, and what done looks like.
- Every open issue carries exactly one state label:

  | Label | Meaning |
  |---|---|
  | `needs-triage` | New, not yet assessed |
  | `needs-info` | Waiting for an answer from the reporter |
  | `ready-for-agent` | A work order an agent may pick up |
  | `ready-for-human` | Needs Lu's own action or decision |

- `blocked` (red) goes on an issue or PR that waits on something outside
  itself, and comes off when it is unblocked. A green PR that only awaits Lu's
  merge is ready, not blocked.
- Nothing goes stale. An open issue or branch untouched for 14 days gets a
  decision: do it, relabel it, or close it with the reason.
- The PR that resolves an issue names it with a closing keyword (`Closes #N`).
  If the PR lands on an integration branch, the promotion PR repeats the
  keywords so the issues close on release.
- Whoever merges verifies that each linked issue closed, and closes it by hand
  with a link to the PR if it did not.

## 6. Pull requests

- One problem, one PR, from a task branch into the integration branch.
- Open it ready for review, not as a draft.
- The body states: the closing keyword, what changed and why, the checks run
  with their results, and what was not verified.
- Name the exact head commit SHA in every report about the PR.
- Commits use Lu's Git identity and the repo's commit style. No AI or model
  attribution: no `Co-Authored-By` trailers, no generated-by lines.
- If the change makes any documentation in the repo untrue, fix the
  documentation in the same PR.

## 7. What this file does not cover

How an agent plans, splits and delegates work, and which model it uses, is
lu-mode's subject. How threads reach Moxie is in each machine's global agent
instructions.
