# Get help with DevNorm

The source and installable repositories share one [issue tracker](https://github.com/samuelj1519/devnorm-source/issues). Search existing issues first. Use the [security policy](SECURITY.md) for sensitive reports and the [code of conduct](CODE_OF_CONDUCT.md) for community concerns.

## Start with a local check

| Symptom | First check |
| --- | --- |
| The host cannot find a skill | Confirm the selected host and installation path. Reload the host and try an explicit request for `devnorm-adopt`. |
| The CLI version looks wrong | Compare `command -v dn` with the path to the verified main skill. Check `dn --version` and its capability manifest. |
| A task seems to have disappeared | Check the repository, project ID and original state directory. Preserve the ledger. Avoid reinitializing it. |
| A check returned zero but work is pending | Inspect the result fields for that command. For example, check `probe.status` for audits and `deliveryVerdict` for reports. |

See the [setup and recovery guides](https://github.com/samuelj1519/devnorm-source/tree/main/kit/docs) for the next step. For a tagged build, read the guides from the matching checkout.

## Ask a question or report a problem

[Choose an issue template](https://github.com/samuelj1519/devnorm-source/issues/new/choose) for a bug or proposed change. For a usage question, open a blank issue. Include only information you can share publicly.

- What were you trying to do? What did you expect and what happened?
- Which DevNorm version, host, operating system, Git and Bun versions did you use? Mark anything unknown.
- Can you reproduce it in a disposable repository? Give the smallest example with synthetic inputs and the relevant result fields.

Keep private paths, project data, credentials, transcripts, full reports and ledger files out of issues. If you have a fix, see [Contributing](CONTRIBUTING.md).
