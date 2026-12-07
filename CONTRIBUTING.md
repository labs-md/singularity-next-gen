# Contributing

Thank you for your interest in Singularity.

## Pull requests

We do not accept pull requests yet. The core runs and is checked by `bun run acceptance`, but its interfaces are still changing quickly and outside changes would be hard to review well at this stage, so pull requests are limited to collaborators. You are free to fork the project under the MIT license. We will announce here when this changes, together with how contributions will be signed off.

Please do not paste patches into issues. Describe the problem or the idea instead.

## How commits are attributed

Much of this project is written with AI coding assistants, under review by the people who maintain it. We say so in every such commit with an `Assisted-by:` trailer that names the tool and the model, following the Linux kernel's [practice](https://docs.kernel.org/process/coding-assistants.html). A person is always the author and is responsible for every change. Commits made before this rule may carry a different trailer or none.

## Issues

Issues and [discussions](https://github.com/labs-md/singularity-next-gen/discussions) are welcome:

- **Bug reports**: run `bun install && bun run acceptance` (or the command closest to the problem) and include its output.
- **Questions** about the design or the roadmap.
- **Ideas**, especially from people who would run Singularity for a business or for themselves.

Please search existing issues first. Use the templates; they ask for what we need to act on your report.

## The roadmap

The plan lives in the issue tracker as a map of open decisions. Start from the [roadmap](https://github.com/labs-md/singularity-next-gen/issues?q=label%3Awayfinder%3Amap). Comments on open decisions are welcome.

## Security

Do not open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).
