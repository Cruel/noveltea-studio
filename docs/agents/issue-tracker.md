# Issue tracker: GitHub

Issues and specs live in `Cruel/noveltea-studio`. Use `gh` from the repo root.

- Publish a ticket: `gh issue create --title "..." --body "..."`. Use a heredoc for multi-line bodies.
- Fetch a ticket: `gh issue view <number> --comments`. Use `--json number,title,body,labels,comments` when structured output is needed.
- List tickets: `gh issue list --state open`, adding `--label` as needed.
- Comment: `gh issue comment <number> --body "..."`.
- Change labels: `gh issue edit <number> --add-label "..."` or `--remove-label "..."`.
- Close: `gh issue close <number> --comment "..."`.

**PRs as a request surface: no.**
