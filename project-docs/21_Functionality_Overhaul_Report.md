# 21 — Functionality Overhaul Report

Date: 2026-11-26 · Branch `V1_KYC` · Commits `9846532`, `46ba64d`, `3fe35cd` and the final documentation commit (not pushed, not deployed).

Evidence labels as in the other documents: **Verified** (source + named test or recorded run), **Partially verified**, **Inference**, **Unverified**.

## 1. Baseline and functionality-gap checklist (before the overhaul)

Baseline at `2b09ebe` plus uncommitted stack-detection work: typecheck clean, 590 tests passing (core 144, server 377, client 69). Passing tests did not mean a working product. The audit (code reading, a client sweep, and imports of real repositories) found:

| # | Area | Finding | Class |
| --- | --- | --- | --- |
| G1 | Languages | Python, a locked product language, was not analysed at all; a Python repository failed with `UNSUPPORTED_LANGUAGE` | MISSING |
| G2 | Frameworks | Only Express routes fed request flows; Fastify, Flask, FastAPI and Django were absent | MISSING |
| G3 | Stack | Only `package.json` was read; Python manifests ignored | MISSING |
| G4 | Graph | Module→module, module/file→package, flow and "not followed" edges could not be selected (no target), so clicks did nothing | BROKEN |
| G5 | Graph | Outgoing-call evidence showed the callee's definition line as if it were in the caller's file | BROKEN |
| G6 | Graph↔code | After clicking a node, moving the cursor in the code no longer updated the graph | BROKEN |
| G7 | Graph | "Find" only filtered the visible graph; no repository-wide search | PARTIAL |
| G8 | AI | Providers: Anthropic, Groq, fake. No local/free provider; real-model behaviour never measured (P0.2) | PARTIAL / UNVERIFIED |
| G9 | AI | No way to ask about the repository without first explaining a selection | MISSING |
| G10 | AI | Selections in non-JS files were classified with the TypeScript parser | BROKEN (for Python) |
| G11 | Learning | Tour "Stops visited" was the current index, not history; tour fetch errors shown as "no stops" | MOCKED / BROKEN |
| G12 | Learning | Bookmark list did not refresh after saving; button never showed an existing bookmark; Bookmark offered to share-link readers (always 404) | BROKEN |
| G13 | UX | Analysis sub-tasks ticked whenever a stage finished (e.g. "API routes identified" with no routes) | MOCKED |
| G14 | UX | Silent failures: health, recent projects, cancel, explain-a-line, many fetches without Retry; navigation during render | BROKEN |
| G15 | UX | Graph view, drill level and flow lost on reload; `onUrl` dropped other query parameters | PARTIAL |

Not changed because they work (Verified by existing tests and the real-repository runs): GitHub and ZIP ingestion with its archive defences, transactional import pipeline, JS/TS analyser, stable symbol keys, persistence, annotations (persisted per owner), learning paths and assessments, ownership checks, budget reservations, desktop shell.

Note on the brief: it lists "Prisma ORM" in the architecture. The repository uses raw SQL through `pg` with forward-only migrations (CLAUDE.md, decision document). That was kept; no ORM was introduced.

## 2. What was fixed, replaced and added

### Analysis (Stage 2)

- **Python adapter (new, Verified):** `packages/core/src/analysis/python/` — `syntax.ts` (the Tree-sitter node slice core reads), `modules.ts` (module index: relative imports exact, root imports verified, `src/`-style source roots and sibling scripts as patterns, standard library recognised), `symbols.ts` (functions, methods, classes, module/class variables, imports, parameters, lambdas; decorators as tags; ranges include decorators), `resolve.ts` (static evaluation through scopes, `self`/`cls`, instances of repository classes, `super()`, module attributes, star imports, members inherited from package base classes), `edges.ts` (imports, calls, references with `decorator`/`inherits` meta; unresolved calls keep a reason), `concepts.ts`, `frameworks.ts`, `analysePython.ts`. The host loads Tree-sitter (`server/src/analysis/python.ts`, `web-tree-sitter` + `tree-sitter-python`, MIT, WebAssembly, no native build); core stays runtime-free (boundary test passes). Files that do not parse (including Python 2) are reported as `parse_error`, never guessed. Tests: `packages/core/tests/python.test.ts`, `server/tests/python-import.test.ts`.
- **Framework adapters (new, Verified):** Flask (apps, blueprints with `url_prefix`, `register_blueprint`, `before_request`, `add_url_rule`, decorator middleware such as `login_required`), FastAPI (`APIRouter(prefix)`, `include_router`, `Depends` in parameters and `dependencies=`, `add_middleware`), Django (`urlpatterns`, `include`, class-based views split per method, `re_path` with simple regexes), Fastify (`packages/core/src/analysis/fastify.ts`: instances, `register(plugin, {prefix})` across files including `require`, `import`, `fastify-plugin` wrappers and chained calls, fastify-cli root plugins, `addHook`, route options, `route()`). All feed the existing route model, so flow discovery, learning paths and route summaries work unchanged and a React `fetch`/`axios` call matches a Python or Fastify route. A prefix known only at run time is kept as `/{settings.API_V1_STR}` rather than dropped. Tests: `python.test.ts`, `fastify.test.ts`.
- **Stack and orientation (Verified):** `stack.ts` reads `requirements*.txt`, `pyproject.toml` (PEP 621 and Poetry), `Pipfile`, `setup.py`/`setup.cfg`; Python import names map to distributions (`rest_framework` → djangorestframework) and are keyed apart from npm names. Entry points add the files that create a web app and Python `__main__` scripts (tests excluded); tool folders (`.github`, `.claude`) are no longer modules. `ANALYSER_VERSION` is `core-4`; older snapshots need re-import for Python and Fastify results.

### Graph (Stage 3)

- Every edge has a target (`withEdgeTargets` in `client/src/components/explore/graphModel.ts`); aggregated edges carry their first location (`evidence`) and open the code. Outgoing calls carry the call-site line (`RelationItem.callLine`). The cursor wins over a clicked node for code→graph sync. `GET /api/v1/snapshots/:id/symbols?q=` powers a repository-wide search in the graph header (`/` focuses it, Enter opens the first match in the function view). Tests: `graphModel.test.tsx` ("every edge is selectable…"), `file-graph.test.ts` ("symbol search").
- Python route registrations are stored as `route_handler` edges (pattern), so a handler's "called by / used by" shows its route.
- **Verified:** unit and API tests plus the browser walk-through in section 5.

### AI (Stage 4)

- **Provider-neutral client (new, Verified with fakes; Verified on a real local model):** `server/src/ai/openaiCompat.ts` serves Ollama, OpenRouter, Gemini (OpenAI-compatible endpoint), Groq (`groq.ts` is now a thin subclass) and any self-hosted server. JSON-schema structured output with a one-time fallback to JSON mode, SSE streaming, at most one retry and only for 429/5xx/network, a hard timeout per attempt, `<think>` blocks ignored, a missing model mapped to `AI_NOT_CONFIGURED`. Selection is configuration (`LLM_PROVIDER`, `OLLAMA_API_BASE`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `OPENAI_COMPAT_API_BASE`, `LLM_REASONING_EFFORT`); non-Anthropic providers require explicit model names. Model routing is the existing fast/strong tier per capability. Budget reservation, per-user daily limits and the usage ledger apply to every provider unchanged. Tests: `openai-compat-llm.test.ts`, `groq-llm.test.ts`, `config.test.ts`.
- **Repository questions (new, Verified):** capability `ask_repo`, `POST /api/v1/snapshots/:id/ask`, `packages/core/src/retrieval/repoQuestion.ts`. Targeted retrieval only: declarations whose names match the question (with everyday-word expansion such as saved → save/add/commit), their verified callers and callees, a few text matches, and stored facts (languages, stack, entry points, modules, routes with their middleware and handler). Citations outside what was sent are stripped. UI: "Ask about this repository" in the assistant pane (owners only). Tests: `ask-repo.test.ts`, eval case `ask-notes-api-login`.
- **Context improvements:** Python selections classified from stored declarations (`classifyByOutline`); context packs include the request flows a symbol takes part in (full URLs with mount prefixes) and Python import lines.
- **Evaluation:** the harness accepts `--provider ollama` without the paid-run gate (local, free); paid providers keep the approval and budget gates.

### Learning, validation and UX (Stages 5–6)

Tour position is "Stop N of M" with errors and Retry; bookmarks refresh, show "Bookmarked" and are hidden for share-link readers; Retry on architecture, concepts, flows, walkthrough, paths, notes and bookmarks; stage lists describe the work instead of ticking unverified findings; health, recent-projects, cancel and explain failures are shown; graph view, drill level and flow survive a reload (session storage, per tab); `onUrl` keeps the share token. Module lessons open a source file. Tests: `client/src/components/learning/learning.test.tsx`, `components.test.tsx` (StageProgress).

## 3. Real repositories tested (Verified: imported through the running API, 2026-11-26)

| Repository | Stack found | Result |
| --- | --- | --- |
| miguelgrinberg/microblog (Flask) | flask, sqlalchemy, flask-login, pyjwt, … | ready, 34 Python files, 594 symbols, 35 flows (`before_request` → `login_required` → handler → calls) |
| gothinkster/node-express-realworld-example-app (Express, TS, Prisma) | express, prisma, jsonwebtoken, … | ready, 20 flows, entry `src/main.ts` |
| fastapi/full-stack-fastapi-template (FastAPI + React TS) | fastapi, sqlmodel, react, tanstack query, … | ready, 232 files, 2754 symbols, 23 flows under `/{settings.API_V1_STR}` |
| mdn/django-locallibrary-tutorial (Django) | django | ready, 31 flows via `include` and class-based views; migrations skipped as generated |
| fastify/fastify-example-twitter (Fastify + React) | fastify, react, redux, mongodb, axios | ready, 15 flows with `/api/...` prefixes; React `axios` calls matched to routes |
| bradtraversy/proshop_mern (Express + React) | express, mongoose, react, redux, … | ready, 17 flows |

Fixtures added for automated tests: `flask-app` (Flask + React client + a Python 2 file), `fastapi-app`, `django-app`, `fastify-app`. Malformed and unsafe ZIPs were already covered by `upload.test.ts` and `zip.test.ts` (unchanged).

Known gaps seen in these runs (Unverified elsewhere): routers built by chaining (`Router().use(...)`), Fastify decorators (`fastify.authPreHandler`) and Django REST framework routers are shown as "Not sure"; generated API clients (OpenAPI) do not produce client steps.

## 4. AI providers actually tested

| Provider | How | Result |
| --- | --- | --- |
| Fake (deterministic) | full test suites, eval baseline `server/eval/baselines/fake.json` | Verified; says nothing about real-model quality |
| Ollama, `qwen3.5:9b`, local | live API runs (explain, ask) and `npm run eval -w server -- --provider ollama` | **12/12 cases passed**, schema-failure 0, invalid-citation 0, missing-citation 0; 12 calls, 11,438/4,633 tokens, latency p50 15 s, max 34 s. A small, JavaScript-only dataset on one local model: evidence that the pipeline works on a real model, not a quality guarantee for any provider |
| Anthropic, Groq, OpenRouter, Gemini | not called (no keys; paid or rate-limited) | Unverified on live endpoints; request/response handling covered by fakes |

## 5. End-to-end verification

**Automated (Verified):** `npm run typecheck`, `npx eslint .` and `npx prettier --check .` clean; `npm test` passes: core 158, server 388, client 76 (622 tests, up from 590). Playwright deterministic suite (`npm run test:e2e`): 37/37 passed on the final code (1.8 min). One run on a loaded machine (6.4 min) had 3 timing failures in `modes.spec.ts` and `phase3.spec.ts`; those files passed on the rerun (12/12), and the full suite passed again.

**Browser walk-through (Verified, 2026-11-26, built client on the API with the test AI provider):** imported `miguelgrinberg/microblog` from its GitHub URL in the UI; it landed on Project with the Python stack (flask, sqlalchemy, flask-login, …). In Explore:

- Python code is highlighted; "What this file does" lists the routes of `app/main/routes.py`.
- Selecting the module edge "top level → app: imports ×4" shows its details (Verified, first at `microblog.py:3`) and opens that line. Before the fix this click did nothing.
- Repository search "unfollow" lists `unfollow` (routes.py:135) and `User.unfollow` (models.py:148); choosing the first opens the code with the decorated function highlighted and centres the Functions graph on it.
- Placing the cursor inside `follow()` after the node click re-centres the graph on `follow()` (the G6 fix).
- Request flows: `GET /` draws route → `before_request` → `login_required` → `index`, with a Likely database edge and the static walkthrough.
- After a reload the graph is still on Request flows with the same flow selected, and the trail is restored.
- A route handler's connections show its route registration (`POST /unfollow/:username`, Likely), and the explanation uses it.
- "Ask about this repository" returns an answer with a clickable `app/models.py:226` citation.

Found and fixed during the walk-through: the repository-question button clashed with the follow-up "Ask" button (renamed "Get answer"), the box was missing in the connections-only state, and Python routes had no `route_handler` edges. Not fixed: the page document is taller than the viewport because of off-screen file-tree items in the closed drawer (the panes themselves scroll correctly). The `/` shortcut was confirmed with a real key event on the page; the browser tool's text input does not send key events.

**Real model (Verified, local):** see section 4. Live API runs on Ollama: a Flask route explanation (all 4 cited lines valid, 0 stripped, about 70 s on first load) and two repository questions answered correctly with valid citations after the retrieval fixes.

## 6. Works without AI, needs AI

- **Without any AI provider:** import (GitHub, ZIP), analysis for JS/TS/Python, stack and orientation, architecture/dependency/function/flow graphs with evidence, code navigation both ways, symbol search, notes, bookmarks, learning paths (lessons, missions, deterministic checks), tour, concept index, flow walkthrough, progress and positions. The health endpoint reports AI as `not_configured` and the UI says so.
- **Needs an AI provider:** the project summary, explanations of selections, symbols, flows and graph connections, follow-ups, repository questions, concept teaching, generated checks and free-text grading.

## 7. Remaining limitations

- P0.2 on the production provider (choice, prices, terms, live evaluation with approved budget).
- Python: dynamic dispatch, return-type inference beyond "a call to a repository class returns its instance", decorators that replace functions, `getattr`, and metaclasses are reported as "Not sure". Django REST framework routers are not read.
- Fastify decorators and Express routers built by chaining are not followed.
- Simulations remain static walkthroughs over flow steps; no repository code is executed (by design).
- Secret detection for private repositories stays deferred (P4.4); private repositories stay out of scope.

## 8. Commands

```bash
npm install
npm run dev                      # API :8080 + web :5173 (LLM_PROVIDER from .env; "fake" works offline)
npm run check                    # typecheck + lint + format + tests (PostgreSQL >= 15, createdb kyc_test)
npm run test:e2e                 # Playwright, deterministic
LLM_PROVIDER=ollama MODEL_FAST=qwen3.5:9b MODEL_STRONG=qwen3.5:9b npm run dev   # free local AI (ollama pull first)
EVAL_DATABASE_URL=postgres://localhost/kyc_eval MODEL_FAST=qwen3.5:9b MODEL_STRONG=qwen3.5:9b npm run eval -w server -- --provider ollama
```

## 9. Before deployment

Choose the production AI provider and run P0.2 with an approved budget; set the four `MODEL_*_USD_PER_MTOK` prices from that provider's current price list; confirm the deployment image installs `web-tree-sitter` and `tree-sitter-python` (they load from `node_modules` at run time; the build keeps third-party packages external); re-import existing snapshots so they get `core-4` results; follow the existing Render checklist in `13_Phase_4_2_Completion_Report.md`.
