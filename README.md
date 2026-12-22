# AI QA Assistant

Local-first QA workflows for requirement analysis, scenario and test-case generation, test-case review, bug preparation, and release reporting. The React dashboard uses a Node.js API and SQLite. QA output remains schema-validated and versioned by User Story.

## Requirements

- Node.js 22.5 or later
- npm 10 or later

## Install and run

```powershell
npm.cmd install
npm.cmd run dev --workspace=@ai-qa-assistant/api
npm.cmd run dev --workspace=@ai-qa-assistant/web
```

The API listens on `127.0.0.1:3001`; the dashboard runs on `http://localhost:5173`.

## AI provider configuration

Ollama (`qwen3:4b`, thinking disabled) is the initial default. Use **Settings → AI Model Settings** to configure Ollama, OpenAI, Anthropic, or an OpenAI-compatible HTTPS endpoint. Credentials are sent only to the API, stored encrypted in SQLite, and never returned to the browser. On local API startup, a cryptographically secure 32-byte key is generated in the ignored repository-root `.env` file if no key exists. A valid existing environment or `.env` key is preserved; an invalid configured key stops startup with a clear error rather than being replaced. Keep a protected backup: stored credentials cannot be recovered if this key is lost or changed. Production deployments should provide the key through a secret manager.

Cloud-provider testing and use require explicit company authorization in AI settings. No cloud API is called on startup. Models and URLs are editable; supported structured output is requested per provider and every result is validated before use.

## Azure DevOps

Azure DevOps remains **Not Connected** until a user saves configuration and explicitly tests it in **Settings → Azure DevOps Configuration**. A PAT is encrypted server-side. The connection test verifies project access and probes work-item and Test Plans permissions; only detected capabilities are enabled. Disconnect removes the stored PAT. Development sample stories and bugs remain labeled as mock data.

## Validation

```powershell
npm.cmd test
npm.cmd run build
```

## Project layout

- `apps/web`: React dashboard and Excel export.
- `apps/api`: Express API, provider adapters, Azure DevOps service, and SQLite persistence.
- `packages/shared`: Shared domain and configuration types.
