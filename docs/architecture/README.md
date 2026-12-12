# Architecture map

A [LikeC4](https://likec4.dev) model of the whole of Trace Flow: every app and package, the
client, application and data layers, the Convex control plane, the Tinybird data plane, every data
store with its tables, keys and message shapes, external systems, user journeys and failure paths
as sequence diagrams, scheduled work, every ADR and spec mapped to what it governs, and the
Production, Preview, Development and Self-Contained Local environments. Browse it at
[specs.trace-flow.dev](https://specs.trace-flow.dev).

The model is code. CI validates it on every change to this folder and runs its coverage test on
every pull request, so a new, renamed or removed app, package, Convex table, Tinybird datasource
or Durable Object SQLite table, or a moved linked file, fails the build. CI compares service,
queue, R2 and KV bindings against Wrangler in each cloud environment. Update HTTP calls, key
formats and scenario steps when their contracts change.

## Use it

```bash
bun run dev:architecture        # live diagrams at http://localhost:5173, reloads on save
bun run --filter @trace-flow/architecture build   # static site in docs/architecture/dist
bun run --filter @trace-flow/architecture preview # serve dist the way the Worker does
```

Every merge to `main` publishes the site at [specs.trace-flow.dev](https://specs.trace-flow.dev)
through the Deploy workflow. `wrangler.jsonc` serves `dist` as static assets with no
authentication, because the site shows only what this public repository already contains.

The site opens at **System context**, whose description lists every view by folder. Every view
can be reached from there by clicking. Select a node to open its components, select a component
that serves routes, such as a Worker's router or a Web page, to open its individual routes and
what each one calls, and select an edge to open the scenario that walks it. Search (Ctrl/Cmd+K)
opens a diagram by name. On a node, **Open details** shows its source, specs, ADRs and schedule.
**Browse relationships** includes callers and dependencies from across the model.

| When investigating…                         | Start here                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A new workspace with no traces              | **Sign up and record the first trace**. Follow the capture step to the R2 envelope, then **Hand off spans and the Body Object** for the queue and Tinybird write.                                                                                                                                                                                                           |
| A trace with a missing body                 | **Open a request and response body**. Check the Body Access Token, the Raw API authorization recheck, the R2 key and the retention result.                                                                                                                                                                                                                                  |
| Stale agent metrics                         | **Inspect agent sessions, cost and signals**. For a snapshot-backed metric, follow the publication step to the generation manifest. For a fact-backed metric, inspect its datasource.                                                                                                                                                                                       |
| An alert that never arrived                 | **Configure and deliver a cost alert**. Cost monitors query Tinybird and record channel deliveries in Convex.                                                                                                                                                                                                                                                               |
| A rejected or unrecorded LLM Request        | **Reject, limit or skip recording a request**. Each status code is placed where the Proxy returns it, followed by the recording skip and the R2 and queue failures.                                                                                                                                                                                                         |
| A Collector that stopped uploading          | **Reject or throttle a Collector upload** for each Agent Ingest status and the Collector's reaction. **Use the Desktop tray and disconnect** covers pause, reconnect and disconnect.                                                                                                                                                                                        |
| A dashboard that signs users out            | **Keep a dashboard session signed in**. Check /api/token, its rate limiter and the refresh-token grant.                                                                                                                                                                                                                                                                     |
| Data left after an organization was deleted | **Delete an organization** lists each step in order and what deletion does not remove.                                                                                                                                                                                                                                                                                      |
| Work that should have run on its own        | **Scheduled work** lists every cron, Convex schedule and Durable Object alarm with its timing.                                                                                                                                                                                                                                                                              |
| Where a field, key or message lives         | **Queues, objects and keys** for formats and their writers and readers, then the LLM or agent **data lineage** view.                                                                                                                                                                                                                                                        |
| Why a component works the way it does       | **Architecture decision records** or **Specs** maps each document to the elements it governs.                                                                                                                                                                                                                                                                               |
| A failing client or Worker                  | Open its **Components** view, then **Observability** for telemetry destinations, **Follow an LLM Request in Sentry** for trace IDs and **Deployment** for each environment's names.                                                                                                                                                                                         |
| A throughput ceiling                        | **Cloudflare limits** and **Convex and Tinybird limits**. Red marks a single object, fixed shard count, platform-wide queue or account-wide quota. Open a Worker for its Durable Objects and rate limiters.                                                                                                                                                                 |
| Which secrets, threats or boundaries apply  | Read [specs/security/threat-model.md](../../specs/security/threat-model.md), then open **Security boundaries** for the system matrix, **Read-side secret boundaries** for ADR 0020, **Ingest and collector security boundaries** for Proxy/OTLP/Collector controls, and **Control-plane and external security boundaries** for Auth0, webhooks, Analyst, erasure and CI/CD. |
| A deploy that failed partway                | **Deploy a merge to production** shows which job waits on which, and why.                                                                                                                                                                                                                                                                                                   |

**All containers** shows every app, Worker and queue except dead-letter queues, by layer; the
**LLM capture path**, **Agent analytics path**, **Read path** and **Control plane** views each
follow one product path.
**Scenarios** holds every sequence diagram, in five folders: Accounts and settings, LLM capture,
Agent analytics, Reading data and Operations. **Deploy a merge to production** walks the Deploy
workflow's job order. **Data stores** shows readers and writers. The three **Convex data** views
show which Convex component touches each table group, one view per component group, and
**Convex schema references** shows typed document IDs between table groups. Each group links to
field and index definitions. **Tinybird workspace** connects read endpoints, materializations and
copy pipes to their datasource schemas. Local SQLite, Durable Objects, KV, queue messages and R2
objects link to their definitions on the corresponding elements.

The checked-out implementation determines the arrows. Document links also include proposals,
historical designs and superseded decisions. For example, the body-read design in the Raw API
spec predates the implemented read boundary in ADR 0020. The gated agent analytics views link
to the production readiness roadmap. The diagrams describe repository state, including deployment
configuration. Use logs or traces to confirm what happened to an individual request.

The `serve` script clears LLM provider keys from its environment, because `likec4 serve`
otherwise enables its AI layout features and installs an adapter package whenever it finds one.

## Layout

| Path                         | Contents                                                                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `likec4.config.json`         | Project settings and the theme colors behind every kind's `color`                                                                                 |
| `likec4.app.config.ts`       | Site title, dark default, the logo customization and the favicon directory                                                                        |
| `wrangler.jsonc`             | The public static-assets Worker that serves the built site at `specs.trace-flow.dev`                                                              |
| `theme/`                     | Fonts and app chrome tokens (`trace-flow.css`), the Trace Flow logo, and a link to the Web favicon                                                |
| `specification.c4`           | Element, relationship, tag and deployment node kinds, each with a notation                                                                        |
| `model/landscape.c4`         | People, the Trace Flow system and external systems                                                                                                |
| `model/llm-capture.c4`       | Proxy, Proxy Consumer, their queues, bucket, KV and Analytics Engine                                                                              |
| `model/read-apis.c4`         | Raw API and Pipes API                                                                                                                             |
| `model/web.c4`, `mcp.c4`     | Web and the MCP server                                                                                                                            |
| `model/control-plane.c4`     | Convex components and the services only Convex calls                                                                                              |
| `model/convex-data.c4`       | Convex table groups and what each Convex component reads or writes                                                                                |
| `model/data-plane.c4`        | Tinybird datasource groups and pipes                                                                                                              |
| `model/agent-analytics.c4`   | Desktop, CLI, Agent Ingest, Agent Consumer and their stores                                                                                       |
| `model/packages.c4`          | Workspace packages                                                                                                                                |
| `deployment/environments.c4` | Worker names, routes, queues, buckets and Convex and Tinybird deployments                                                                         |
| `views/`                     | System context, containers, components, routes, data and lineage, code, scenarios (one file per folder), limits, security, deployments, decisions |
| `scan/`                      | Reads the repository, including manifests, Tinybird pipes, Wrangler bindings, Convex schemas and HTTP routes                                      |
| `generate/`                  | Maps code to model elements and writes relationships                                                                                              |
| `generated/`                 | Committed workspace imports, Tinybird pipe edges, Convex table access and Worker binding edges                                                    |
| `test/`                      | Reader fixtures, model coverage, scenario step and generated-file checks                                                                          |

## Conventions

- Containers live inside `traceflow` and are added with `extend traceflow` in the file for their
  product path. Give each one a `summary`, a `technology` and a GitHub `link` to its directory.
  Components link to the file that implements them.
- Use plain arrows for runtime calls, `-[rpc]->` for Workers RPC and service bindings,
  `-[async]->` for Cloudflare Queues and `.imports` for code dependencies. Runtime views drop
  `imports` with `global predicate runtimeOnly`.
- The generator writes workspace-level `imports` from package manifests and Tinybird pipe edges
  from SQL reads and write targets. It also writes Convex table access edges from database calls
  in Convex source. Links titled `Source` define code ownership. The most specific matching path
  wins. Each workspace element links directly to its directory.
- The generator writes Worker binding edges from component and Durable Object calls. It reads
  production bindings from Wrangler and checks each app's source and the repository files it
  reaches through value imports. It matches calls by binding name or TypeScript type. Passing a
  binding into a repository helper counts where the helper calls it, including when the helper
  accepts a narrower interface. If several bindings match a type, the component's named accesses
  choose which ones count.
- Worker binding edges use `rpc` for service calls and Durable Object RPC, `async` for queues,
  and plain arrows for Durable Object fetch, R2, KV, rate limiters and Analytics Engine. R2 and
  KV calls are reads, writes or both. Workers AI bindings are outside this family. Route-level
  edges can still show what an individual endpoint calls.
- A Worker component gets binding calls from its own files and their value imports through
  unowned files. The walk stops at code owned by another component of the same Worker. If a
  call is reached only through files with equally specific `Source` claims, add a hand-written
  edge from the component whose entry point makes the call. Such a choice never emits an edge.
- Convex `query` and `get` calls count as reads. `insert`, `patch`, `replace` and `delete` count as
  writes. The TypeScript checker resolves the table from the name or ID and skips system tables.
  A call whose ID type can name every schema table, such as a generic `Id<TableNames>`, counts as
  access to the database itself. A value reference to an installed component in `_generated/api`
  counts as both a read and a write to its table group; the component names and packages come
  from that generated file. A component gets access from its own files and their value imports
  through unowned files. The walk stops at code owned by a component. The Convex backend and
  Convex data views include Data migrations, which owns the one-off backfills and repairs.
- In a generated family, the code decides which edges exist. A hand-written edge covers a derived
  edge with the same source, kind and target. For Convex access, a hand-written edge to the database
  also covers the same component's accesses to its table groups. The generator skips covered edges
  and fails if a hand-written edge covers none. Keep prose labels accurate when code changes.
  The generator loads the model without `generated/`, so put any prose or navigation on a
  hand-written edge.
- Style with the theme color names already in `specification.c4`; never put hex values on elements.
  `likec4.config.json` maps each name to the Web palette: `primary` is the terracotta brand
  accent, kept for the Trace Flow system itself, and the others use the dark-theme chart tokens from
  [ADR 0010](../adr/0010-ui-redesign.md). Node text is whichever Web ink reaches 4.5:1 on its fill.
  `theme/trace-flow.css` carries the Web fonts and surfaces into the LikeC4 app.
- Tags mark the product path (`#llm-capture`, `#agent-analytics`, `#read-path`,
  `#control-plane`), cron-driven work (`#scheduled`) and Agent Conversation Analytics, which is not
  production-ready (`#gated`). `#bottleneck` marks a single object, fixed shard count,
  platform-wide queue or account-wide quota that only sharding, batching or a new partition key can
  raise.
- Each Wrangler `ratelimits` binding is a `rateLimiter` inside its Worker, titled with the binding
  name, with `limit`, `period` and `keyedBy` metadata and a summary that starts with its limit.
  The **Cloudflare limits** views restate limits in `with` overrides; link the Cloudflare page a
  platform limit comes from on the view.
- Element names must stay unique enough to resolve inside `view of traceflow`. A child name that
  matches a top-level element silently wins there, which is why the providers group is `providers`
  and the KV namespace is `apiKeysKv`.
- Link specs and ADRs on the element that implements the behavior or owns the design. Mark proposals,
  historical references and superseded decisions in the link title. Add a sequence view when a
  Next.js page introduces a distinct user journey.
- Each HTTP route is a `route` inside the component that serves it, titled with its method and
  path, with `methods` and `path` metadata. A Hono registration, a Convex HTTP route, a Next.js
  page or metadata file and each method a route handler exports all count; a path registered
  through a constant is checked against the constant's value. Set `mountedBy` instead of matching
  source for routes a library or platform mounts, such as Auth0 SDK routes and the Proxy cron
  trigger. Draw each caller to the route it calls and each route to the component it hands off
  to, and give the component a view in `views/routes.c4` so selecting it opens its routes.
- Use the same element IDs across views. Use Markdown descriptions for clickable references such as
  `[[view:bodyRetrieval]]` and `navigateTo` on the step that hands work to another flow.
  See the [LikeC4 reference](https://likec4.dev/llms-full.txt).
- Give every relationship a scenario walks `navigateTo` that scenario, so selecting its edge in
  any view opens the flow. A relationship takes one target; choose the scenario that best explains
  the call. Add each new view to the System context table; the reachability test fails otherwise.
- Scheduled elements carry `#scheduled`, list their timing in `metadata { schedule [...] }` and
  link the cron or Wrangler file that triggers them as `'Schedule'`. Add a row to **Scheduled
  work** for each new cron, Convex schedule or Durable Object alarm.
- Each new ADR or spec gets a row in `views/decisions.c4` naming the elements it governs and the
  views that walk it, besides the link on its owning element.
- Use components and stores as scenario lifelines. Name the route in the step label when a
  component stands in for its routes.
- Every scenario step needs a backing relationship or one of these exceptions. A step can follow
  a model relationship of any kind except `imports` and `references`, which record code structure
  rather than calls. Each endpoint can match the same element, an ancestor or a descendant. A
  response can reverse a model relationship or an earlier backed step in the same view, with the
  same nesting rule. An element can call itself to show internal work. A person can appear at
  either end of a step. Views tagged `#lineage` show where data goes, so their steps can show
  movement without a call.
- Aim for element views that read at full screen, about 20 boxes and 30 arrows. Well past
  that, Graphviz lays them out as one long row. Leave out what another view already shows, such as
  callers, stores or one arrow per route, and say in the description where to find it. Group
  siblings with `group` so they pack into blocks, then try `autoLayout LeftRight` or a `rank`
  block. Don't save manual layouts: this model changes in most pull requests, so they drift.
- Data stores are containers. Tables are grouped by domain into `tables` elements inside their
  database, each listing its tables in `metadata { tables [...] }`. A Durable Object is titled with
  its Wrangler `class_name`, lists `sqliteTables` and `storageKeys`, links the file that declares
  its class as `'Source'`, and links every other file its code loads that creates one of its
  tables, such as a shared schema helper, as `'SQLite schema'`. Buckets list `keyPrefixes`, KV
  namespaces `keyFormats`, and Analytics Engine its production `datasets`. For stores outside
  the generated families, draw reads and writes from the component to the table group it touches.
  Tag retired tables `#legacy`.

## Update it

When you add, rename or remove an app, package, table, Worker binding or cross-service call, or
change behavior a scenario view states, change the model in the same pull request
([CONTRIBUTING](../../CONTRIBUTING.md#keep-the-architecture-map-current) lists what counts).
Regenerate after changing workspace dependencies, Tinybird pipes, Convex table access or Worker binding calls.

```bash
bun run --filter @trace-flow/architecture generate
bun run --filter @trace-flow/architecture format
bun run --filter @trace-flow/architecture lint   # likec4 validate and format check
bun run --filter @trace-flow/architecture test   # repository coverage rules
```

The tests fail when:

- `generated/` differs from the generator output, or a hand-written edge in a generated family
  is duplicated or no longer backed by code;
- a Convex database call has an unresolved table, a referenced table or installed component has
  no table group, or a file with Convex table access has no owner and no owning component reaches
  it through value imports;
- a Worker binding call cannot be resolved, its target is missing from the model, its source
  has no owning component or value import from one, or a shared-file choice has no hand-written
  edge from a claimant;
- an `apps/*` or `packages/*` directory with a `package.json` or `Cargo.toml` does not map to
  exactly one element of the expected kind (a container for an app; a library, or the backend for
  `packages/convex`). This map's own workspace, `docs/architecture`, and the
  `trace-flow-specs` Worker that serves it are not elements;
- a table defined in `packages/convex/schema.ts` or a file in `datasources/` is not listed in
  exactly one table group, or a group lists one that no longer exists;
- a Durable Object class that an app's Wrangler config binds does not map to exactly one element
  with its `class_name` as title. TypeScript resolves the class from the Worker's entry point and
  follows the class file's value imports through every file its code loads, stopping at other
  Durable Object classes. The element must link exactly the class file and the files on that path
  that create SQLite tables, and its `sqliteTables` must match the tables they create;
- a source file under an app's or package's `src/` creates a SQLite table outside any Durable
  Object's code. The scan reads whole `CREATE TABLE` statements in string and template literals,
  with SQL comments and string values removed, so an interpolated table name is not seen;
- a Worker, queue producer, queue consumer, dead-letter route, service entrypoint, R2 bucket,
  or KV binding in Wrangler differs from the logical relationships and deployment instances
  for development, preview, or production;
- a production rate-limit binding has no matching `rateLimiter`, or its limit or period differs,
  or a queue consumer edge in a Cloudflare limits view states batch size, wait or concurrency that
  differs from production Wrangler;
- a route that Hono, the Convex HTTP router or the Next.js App Router declares has no `route`
  element with that method and path in its container, a `route` element names one the source no
  longer declares, or a component with routes has no view of them;
- a spec, ADR or Web page has no link from the model, a Tinybird table group omits a datasource
  schema link, or a typed Convex document ID crosses groups without a matching schema relationship;
- a GitHub link on an element, deployment node or view, or in a view description's Markdown, points
  at a path that no longer exists;
- an ADR or spec has no row in **Architecture decision records** or **Specs**;
- a view cannot be reached from **System context** through descriptions, node and edge
  navigation, or scenario steps;
- a scenario step has no backing relationship and meets none of the exceptions above;
- a container, store, table group, Durable Object, rate limiter or package lacks a summary, or a technology
  from itself or its kind;
- a container or store has no production instance, or an element appears in no view.

The test is never cached, and CI runs it on every pull request because it reads directories
outside this package.
