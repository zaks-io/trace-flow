# Contributing

Trace Flow is primarily internal tooling for Zaks.io. We share the code as it evolves for our own
use. We cannot promise review times, acceptance of contributions, or long-term API compatibility.

For a substantial change, open an issue describing the problem before building it. Small bug fixes
and corrections to documentation can go straight to a pull request. Include the reproduction,
what changed, and the checks you ran. Keep changes focused.

Read [README.md](./README.md), [SETUP.md](./SETUP.md), and [AGENTS.md](./AGENTS.md) for the repository
layout, environment setup, and code conventions. Some maintainer workflows reference private
trackers and company infrastructure; outside contributors do not need access to those systems.
Use GitHub issues and your own development resources.

Run the checks relevant to your change. The workspace commands are in `package.json`; Rust checks
use `cargo test --workspace --locked`. Follow the setup guide before running integration checks.
A passing unit test does not establish that a hosted integration works. State what you could not
verify. Do not point tests or deployment commands at the company production environment.

Use synthetic fixtures. Never submit credentials, real conversations, customer data, local database
copies, or private operational logs. Report security issues through [SECURITY.md](./SECURITY.md),
and follow [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) in all repository interactions.

By intentionally submitting a contribution for inclusion, you agree to license it under Apache-2.0,
as described in section 5 of [LICENSE](./LICENSE). Submit work you have the right to contribute and
preserve the notices and licenses of any third-party material.

## Keep the architecture map current

The [architecture map](./docs/architecture/README.md), published at
[specs.trace-flow.dev](https://specs.trace-flow.dev), describes the system as the repository builds
it. Update it in the same pull request when you add, rename, remove or change the behavior of:

- an app, package, HTTP route or page, Worker binding, queue, bucket, KV namespace, Durable
  Object, rate limiter, Convex table or Tinybird datasource;
- a workspace dependency, a Tinybird pipe's datasource reads or writes, a Convex component's
  table access, or a Worker component's binding calls, which require regenerating the map;
- a call between services, or a route's status codes, retries, limits or key formats;
- a user flow, an operational flow, a cron, a Convex schedule or a Durable Object alarm;
- an ADR or spec, which also needs a row in `docs/architecture/views/decisions.c4`.

CI runs the map's tests on every pull request. They fail when the model no longer matches the
repository's apps, packages, routes, tables, bindings, ADRs, specs and links. Open the scenario
views that walk the code you changed and correct any step, status code, retry, limit or schedule
that no longer holds. In the pull request description, name the views you
updated or state that the change affects none. [Update it](./docs/architecture/README.md#update-it)
lists the commands, and the conventions above it explain how to model each kind of change.
